//! 聊天后端（契约 `C-CHAT-PREFS@1` / `C-CHAT-WINDOW@1` / `C-CHAT-BUS@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! 1. `config.json` 顶层 `chat` 节的角色设定 / 气泡样式读写（**严格 RMW**）；
//! 2. 单例「聊天输入条」悬浮窗口（`chat-input`）的打开 / 关闭；
//! 3. 聊天事件转发：输入条 → 主窗口（`pet-chat-input`）、主窗口 → 输入条
//!    （`pet-chat-result`）、主窗口 → 设置窗口（`pet-chat-log`）。
//!
//! # 安全约束（R4.6 / R6.2 / R7.5）
//! * 本模块 **不持有、不读取、不返回** 任何 API Key；`chat` 节只含角色与气泡样式；
//! * 写入遵循严格 RMW：`config.json` 存在但 JSON 损坏 / 顶层非对象时**拒绝写入**，
//!   原文件字节保持不变（与 `lib.rs` 的主题写盘语义一致）；
//! * 读取永远成功（异常 → 默认值）且**不写盘**；
//! * 任何日志 / 错误文本都不包含 Key、`Authorization` 或聊天正文全文。
//!
//! # 归一化规则（与 Electron 壳逐字一致，见 `C-CHAT-PREFS@3` 表）
//! * `petName`：trim；空 → `Moe`；≤32 个 Unicode 字符；控制字符替换为空格；
//! * `systemPrompt`：保留换行，仅用 trim 判空；≤8000 个 Unicode 字符；空允许；
//!   **读取返回有效值（空 / 旧默认 → 按 `uiLanguage` 的新默认），写入保存原始值**；
//! * `bubbleTextColor`：仅接受 `^#[0-9a-fA-F]{6}$`，否则回退 `#ffffff`，统一小写；
//! * `bubbleStrokeColor`：同颜色规则，非法回退 `#000000`（描边 / 阴影外色）；
//! * `bubbleFontFamily`：trim；空 → `Microsoft YaHei`；≤64 字符；仅保留字母 / 数字 /
//!   空格 / 中文 / 逗号 / 连字符 / 引号（过滤 `;{}` 等）；
//! * `bubbleFontSize`：整数；缺失 / 非法 → `18`（旧默认 `16` 读取期迁移为 `18`）；
//!   `<12` → `12`；`>48` → `48`；
//! * `bubbleStrokeWidth`：非有限数 → `0.4`（旧默认 `1.5` 读取期迁移为 `0.4`）；先钳 `0..2`，
//!   再 `min(value, fontSize/8)`；保留 1 位小数；`0` 合法（无描边）。（`C-CHAT-PREFS@3`）

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as JsonValue};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

// ---------------------------------------------------------------------------
// 契约常量
// ---------------------------------------------------------------------------

/// 默认角色名（Petname 空值时回退）。
const DEFAULT_PET_NAME: &str = "Moe";
/// 默认气泡文字内色（白字）。
const DEFAULT_BUBBLE_TEXT_COLOR: &str = "#ffffff";
/// 默认气泡文字外色（描边 / 阴影，黑边）。
const DEFAULT_BUBBLE_STROKE_COLOR: &str = "#000000";
/// 默认气泡字体。
const DEFAULT_BUBBLE_FONT_FAMILY: &str = "Microsoft YaHei";
/// 默认气泡字号（逻辑像素）。
const DEFAULT_BUBBLE_FONT_SIZE: i64 = 18;
/// 气泡字号下限。
const MIN_BUBBLE_FONT_SIZE: i64 = 12;
/// 气泡字号上限。
const MAX_BUBBLE_FONT_SIZE: i64 = 48;
/// 旧版默认字号：读取视图遇到该值视为旧默认，迁移为新默认（不写盘）。
const LEGACY_DEFAULT_BUBBLE_FONT_SIZE: i64 = 16;

/// 默认气泡描边宽度（逻辑像素）。`0.4 > 0` 属「有描边 / 有阴影」；`0` 表示无描边。
const DEFAULT_BUBBLE_STROKE_WIDTH: f64 = 0.4;
/// 旧版默认描边宽度：读取视图遇到该值视为旧默认，迁移为新默认（不写盘）。
const LEGACY_DEFAULT_BUBBLE_STROKE_WIDTH: f64 = 1.5;
/// 描边宽度下限（`0` 表示无描边、无描边阴影）。
const MIN_BUBBLE_STROKE_WIDTH: f64 = 0.0;
/// 描边宽度上限（大于此值一律钳制到 `4`）。
const MAX_BUBBLE_STROKE_WIDTH: f64 = 2.0;

/// 中文默认系统提示词（`C-SYSTEM-PROMPT@1`，必须逐字使用）。
pub const DEFAULT_SYSTEM_PROMPT_ZH: &str =
    "回答中不要使用 emoji；可以用颜文字。不要用「1、2、3」这类编号式总结，直接自然地聊天。";
/// 英文默认系统提示词（`C-SYSTEM-PROMPT@1`，必须逐字使用）。
pub const DEFAULT_SYSTEM_PROMPT_EN: &str = "Do not use emoji in replies; kaomoji are okay. Do not use numbered summaries like 1, 2, 3; keep replies natural and conversational.";

/// 已知「旧默认」系统提示词清单（`C-SYSTEM-PROMPT@1`）。
///
/// 经代码与两壳 git 历史核查：两壳此前默认均为**空字符串 `''`**，未发现其它历史默认文本，
/// 因此迁移规则等价于「trim 后为空 → 新默认」。
const LEGACY_DEFAULT_SYSTEM_PROMPTS: [&str; 1] = [""];

/// `petName` 最大 Unicode 字符数。
const MAX_PET_NAME_CHARS: usize = 32;
/// `systemPrompt` 最大 Unicode 字符数。
const MAX_SYSTEM_PROMPT_CHARS: usize = 8000;
/// `bubbleFontFamily` 最大字符数。
const MAX_BUBBLE_FONT_FAMILY_CHARS: usize = 64;

/// 单条聊天输入最大 Unicode 字符数（`C-CHAT-BUS@1`：超过即拒绝）。
const MAX_CHAT_INPUT_CHARS: usize = 4000;
/// 聊天日志最多保留的消息条数。
const MAX_CHAT_LOG_MESSAGES: usize = 50;
/// 聊天日志单条内容最大 Unicode 字符数。
const MAX_CHAT_LOG_CONTENT_CHARS: usize = 8000;

/// 聊天输入条窗口 label（单例；`capabilities/default.json` 已授权）。
const CHAT_INPUT_WINDOW_LABEL: &str = "chat-input";
/// 输入条窗口宽度（逻辑像素，`C-CHAT-WINDOW@1`）。
const CHAT_INPUT_WINDOW_WIDTH: f64 = 560.0;
/// 输入条窗口高度（逻辑像素）。
const CHAT_INPUT_WINDOW_HEIGHT: f64 = 104.0;
/// 输入条底边距工作区底部（逻辑像素）。
const CHAT_INPUT_BOTTOM_MARGIN: f64 = 24.0;

/// 聊天输入事件：后端 → 主窗口（载荷 `{ requestId, text }`）。
const EVENT_CHAT_INPUT: &str = "pet-chat-input";
/// 聊天结果事件：后端 → 输入条窗口（载荷 `{ requestId, ok, content?, error? }`）。
const EVENT_CHAT_RESULT: &str = "pet-chat-result";
/// 聊天日志事件：后端 → 设置窗口（载荷 `{ messages }`）。
const EVENT_CHAT_LOG: &str = "pet-chat-log";

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

/// 前端可读的聊天偏好视图（`#[serde(rename_all="camelCase")]`）。
///
/// **永不包含 Key**：只有角色设定与气泡样式七个字段（`C-CHAT-PREFS@3`）。
///
/// 注意：`get_chat_prefs` 返回的 `system_prompt` 是**按 `uiLanguage` 解析后的有效值**；
/// 写盘时仍保存用户原始值（见 [`resolve_system_prompt`] 与 [`write_chat_prefs_at`]）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPrefsView {
    pub pet_name: String,
    pub system_prompt: String,
    pub bubble_text_color: String,
    pub bubble_stroke_color: String,
    pub bubble_font_family: String,
    pub bubble_font_size: i64,
    pub bubble_stroke_width: f64,
}

impl Default for ChatPrefsView {
    fn default() -> Self {
        Self {
            pet_name: DEFAULT_PET_NAME.to_string(),
            // 无语言上下文时的兜底：默认语言为 `zh`。
            system_prompt: DEFAULT_SYSTEM_PROMPT_ZH.to_string(),
            bubble_text_color: DEFAULT_BUBBLE_TEXT_COLOR.to_string(),
            bubble_stroke_color: DEFAULT_BUBBLE_STROKE_COLOR.to_string(),
            bubble_font_family: DEFAULT_BUBBLE_FONT_FAMILY.to_string(),
            bubble_font_size: DEFAULT_BUBBLE_FONT_SIZE,
            bubble_stroke_width: DEFAULT_BUBBLE_STROKE_WIDTH,
        }
    }
}

/// 聊天日志消息（主窗口上报给设置窗口的镜像；仅 `user` / `assistant`）。
#[derive(Debug, Clone, Deserialize)]
pub struct ChatLogMessage {
    pub role: String,
    pub content: String,
}

// ---------------------------------------------------------------------------
// 归一化纯函数（与 Electron 壳逐字一致）
// ---------------------------------------------------------------------------

/// 按 Unicode 字符数截断字符串（不按字节，避免截断多字节字符）。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// `petName` 归一化：控制字符 → 空格；trim；空 → `Moe`；≤32 字符。
fn normalize_pet_name(raw: &str) -> String {
    // 先把控制字符替换为空格（防止换行 / NUL 等污染显示）
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return DEFAULT_PET_NAME.to_string();
    }
    let truncated = truncate_chars(trimmed, MAX_PET_NAME_CHARS);
    let result = truncated.trim();
    if result.is_empty() {
        DEFAULT_PET_NAME.to_string()
    } else {
        result.to_string()
    }
}

/// `systemPrompt` 归一化：保留换行；trim 仅用于判空；≤8000 字符；空允许。
fn normalize_system_prompt(raw: &str) -> String {
    let truncated = truncate_chars(raw, MAX_SYSTEM_PROMPT_CHARS);
    if truncated.trim().is_empty() {
        String::new()
    } else {
        truncated
    }
}

/// 气泡颜色归一化：仅接受 `#RRGGBB`（六位十六进制），否则回退调用方给定的默认色；统一小写。
///
/// `bubbleTextColor`（内色）与 `bubbleStrokeColor`（外色）共用本规则，仅默认值不同。
fn normalize_bubble_color(raw: &str, default: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let is_valid = bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit());
    if is_valid {
        trimmed.to_ascii_lowercase()
    } else {
        default.to_string()
    }
}

/// `bubbleTextColor` 归一化：非法 / 缺失 → `#ffffff`（白字）。
fn normalize_bubble_text_color(raw: &str) -> String {
    normalize_bubble_color(raw, DEFAULT_BUBBLE_TEXT_COLOR)
}

/// `bubbleStrokeColor` 归一化：非法 / 缺失 → `#000000`（黑边）。
fn normalize_bubble_stroke_color(raw: &str) -> String {
    normalize_bubble_color(raw, DEFAULT_BUBBLE_STROKE_COLOR)
}

/// `bubbleFontSize` 归一化：缺失 / 非法 → `18`；`<12` → `12`；`>48` → `48`。
fn normalize_bubble_font_size(raw: Option<i64>) -> i64 {
    match raw {
        Some(v) => v.clamp(MIN_BUBBLE_FONT_SIZE, MAX_BUBBLE_FONT_SIZE),
        None => DEFAULT_BUBBLE_FONT_SIZE,
    }
}

/// `bubbleStrokeWidth` 归一化（`C-CHAT-PREFS@3` 纯函数，双壳 + 前端同式）：
///
/// ```text
/// if typeof raw !== number || !isFinite(raw): raw = 0.4
/// w = clamp(raw, 0, 2)
/// fs = validFontSize(fontSize)  // 12..48 整数，非法→18
/// w = min(w, fs / 8)
/// return Math.round(w * 100) / 100
/// ```
///
/// `raw = Some(0.0)` 合法（无描边）；`None` 与非有限数一律回退默认 `0.4`。
fn normalize_stroke_width(raw: Option<f64>, font_size: i64) -> f64 {
    let value = match raw {
        Some(v) if v.is_finite() => v,
        _ => DEFAULT_BUBBLE_STROKE_WIDTH,
    };
    let font_size = normalize_bubble_font_size(Some(font_size));
    let width = value
        .clamp(MIN_BUBBLE_STROKE_WIDTH, MAX_BUBBLE_STROKE_WIDTH)
        .min(font_size as f64 / 8.0);
    (width * 100.0).round() / 100.0
}

/// 读取期字号迁移：字段值等于旧默认 `16` → 新默认 `18`；缺失 / 非法 → 新默认；
/// 其它值（用户自定义）按范围归一化原样保留。**只影响读取视图，不写盘。**
fn migrate_legacy_font_size(raw: Option<i64>) -> i64 {
    match raw {
        Some(value) if value == LEGACY_DEFAULT_BUBBLE_FONT_SIZE => DEFAULT_BUBBLE_FONT_SIZE,
        _ => normalize_bubble_font_size(raw),
    }
}

/// 读取期描边迁移：字段值等于旧默认 `1.5` → 新默认 `0.4`；缺失 / 非有限数 → 新默认；
/// 其它值按最终字号重新钳制后保留。**只影响读取视图，不写盘。**
///
/// 注意：先由 [`migrate_legacy_font_size`] 定稿字号，再按该字号钳制描边
/// （依赖字段先定稿，被约束字段后钳制）。
fn migrate_legacy_stroke_width(raw: Option<f64>, font_size: i64) -> f64 {
    match raw {
        Some(value) if value.is_finite() && value == LEGACY_DEFAULT_BUBBLE_STROKE_WIDTH => {
            normalize_stroke_width(Some(DEFAULT_BUBBLE_STROKE_WIDTH), font_size)
        }
        _ => normalize_stroke_width(raw, font_size),
    }
}

/// 解析**读取期有效**的系统提示词（`C-SYSTEM-PROMPT@1`）：
///
/// * 存储值为空 / 旧默认（`""`）→ 按 `uiLanguage` 返回中文或英文新默认；
/// * 用户自定义（非空且非旧默认）→ 原样保留（仅做长度归一化）；
/// * **不写盘**：切换语言后未编辑的用户看到对应语言默认，`config.json` 不被读取操作改写。
fn resolve_system_prompt(stored: &str, ui_language: &str) -> String {
    let normalized = normalize_system_prompt(stored);
    let is_legacy = normalized.trim().is_empty()
        || LEGACY_DEFAULT_SYSTEM_PROMPTS
            .iter()
            .any(|legacy| *legacy == normalized);
    if is_legacy {
        if ui_language == "en" {
            DEFAULT_SYSTEM_PROMPT_EN.to_string()
        } else {
            DEFAULT_SYSTEM_PROMPT_ZH.to_string()
        }
    } else {
        normalized
    }
}

/// `bubbleFontFamily` 归一化：trim；空 → 默认；≤64 字符；仅允许字母 / 数字 / 空格 /
/// 中文 / 逗号 / 连字符 / 引号（`is_alphanumeric` 覆盖中文与数字），过滤 `;{}` 等注入字符。
///
/// 额外：注册表字体别名（`Microsoft YaHei & Microsoft YaHei UI`）中的 `&` 会被过滤掉，
/// 拼成不存在的族名导致「换字体没效果」；故先截断到首个 `&` 之前再过滤，并折叠连续空白。
fn normalize_bubble_font_family(raw: &str) -> String {
    let head = match raw.find(['&', '＆']) {
        Some(idx) => &raw[..idx],
        None => raw,
    };
    let filtered: String = head
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | ',' | '-' | '\'' | '"'))
        .collect();
    let collapsed = filtered.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return DEFAULT_BUBBLE_FONT_FAMILY.to_string();
    }
    let truncated = truncate_chars(trimmed, MAX_BUBBLE_FONT_FAMILY_CHARS);
    let result = truncated.trim();
    if result.is_empty() {
        DEFAULT_BUBBLE_FONT_FAMILY.to_string()
    } else {
        result.to_string()
    }
}

/// 从整份配置文档解析 `chat` 节并归一化（**不含默认提示词迁移**）。
///
/// 供写入路径的 RMW 使用：未传入的字段必须保留磁盘上的**原始值**，
/// 不能在写回时把「读取期默认提示词」落盘。
fn read_raw_chat_prefs_from_doc(doc: &JsonValue) -> ChatPrefsView {
    let section = doc.get("chat");
    let text = |key: &str| -> String {
        section
            .and_then(|s| s.get(key))
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_string()
    };
    let bubble_font_size = normalize_bubble_font_size(
        section
            .and_then(|s| s.get("bubbleFontSize"))
            .and_then(JsonValue::as_i64),
    );
    ChatPrefsView {
        pet_name: normalize_pet_name(&text("petName")),
        system_prompt: normalize_system_prompt(&text("systemPrompt")),
        bubble_text_color: normalize_bubble_text_color(&text("bubbleTextColor")),
        bubble_stroke_color: normalize_bubble_stroke_color(&text("bubbleStrokeColor")),
        bubble_font_family: normalize_bubble_font_family(&text("bubbleFontFamily")),
        bubble_font_size,
        bubble_stroke_width: normalize_stroke_width(
            section
                .and_then(|s| s.get("bubbleStrokeWidth"))
                .and_then(JsonValue::as_f64),
            bubble_font_size,
        ),
    }
}

/// 从整份配置文档解析 `chat` 节，并按同一文档的 `ui.uiLanguage` 解析有效系统提示词。
///
/// 用于 `get_chat_prefs` 的读取视图（**永不写盘**）：
/// * `bubbleFontSize` / `bubbleStrokeWidth` 做旧默认迁移（16 → 18、1.5 → 0.4），
///   缺失 / 非法 → 新默认，用户自定义原样保留；
/// * `systemPrompt` 按语言解析有效默认（空 / 旧默认 → 中英新默认，自定义保留）。
fn read_chat_prefs_from_doc(doc: &JsonValue) -> ChatPrefsView {
    let mut view = read_raw_chat_prefs_from_doc(doc);
    let section = doc.get("chat");
    // 先定稿字号（含旧默认迁移），再按最终字号迁移 / 钳制描边。
    let font_size = migrate_legacy_font_size(
        section
            .and_then(|s| s.get("bubbleFontSize"))
            .and_then(JsonValue::as_i64),
    );
    view.bubble_font_size = font_size;
    view.bubble_stroke_width = migrate_legacy_stroke_width(
        section
            .and_then(|s| s.get("bubbleStrokeWidth"))
            .and_then(JsonValue::as_f64),
        font_size,
    );

    let language = doc
        .get("ui")
        .and_then(|s| s.get("uiLanguage"))
        .and_then(JsonValue::as_str)
        .filter(|value| *value == "zh" || *value == "en")
        .unwrap_or("zh");
    view.system_prompt = resolve_system_prompt(&view.system_prompt, language);
    view
}

// ---------------------------------------------------------------------------
// 严格 RMW（损坏 JSON 不覆盖原文件）
// ---------------------------------------------------------------------------

/// 严格读取整份配置文档，供写入路径使用（**不静默降级**）：
///
/// * 文件缺失 → 空对象 `{}`（等价新建）；
/// * 存在但 JSON 损坏 / 顶层非对象 → `Err`（调用方必须放弃写入，不覆盖原文件）；
/// * 读取失败 → `Err`。
///
/// 与 [`crate::load_config_doc`] 的区别：后者损坏时返回 `{}`，直接写回会清空用户其它键。
fn read_config_doc_strict(path: &Path) -> Result<JsonValue, String> {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<JsonValue>(&raw) {
            Ok(v) if v.is_object() => Ok(v),
            Ok(_) => Err("配置文件顶层不是对象，已取消写入".to_string()),
            Err(_) => Err("配置文件无法解析，已取消写入".to_string()),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(JsonValue::Object(Map::new()))
        }
        Err(_) => Err("读取配置文件失败，已取消写入".to_string()),
    }
}

/// 将 `patch` 中的白名单字段（缺失保持原值）归一化后写入 `config.json.chat`。
///
/// 严格 RMW：解析失败 → `Err` 且**不覆盖**；成功 → `Ok(true)`。
/// 其它顶层键（`llm` / `theme` / `pomodoro` / `externalModels` / `importRoot` 与未知键）
/// 原样保留（仅 pretty 重排）；`chat` 节内的未知键同样保留，只覆盖 7 个已知字段。
fn write_chat_prefs_at(path: &Path, patch: &JsonValue) -> Result<bool, String> {
    let mut doc = read_config_doc_strict(path)?;
    // 注意：使用「原始值」读取，避免把读取期默认提示词写回磁盘。
    let current = read_raw_chat_prefs_from_doc(&doc);
    let pick = |key: &str| patch.get(key).and_then(JsonValue::as_str);

    let pet_name = match pick("petName") {
        Some(v) => normalize_pet_name(v),
        None => current.pet_name,
    };
    let system_prompt = match pick("systemPrompt") {
        Some(v) => normalize_system_prompt(v),
        None => current.system_prompt,
    };
    let bubble_text_color = match pick("bubbleTextColor") {
        Some(v) => normalize_bubble_text_color(v),
        None => current.bubble_text_color,
    };
    let bubble_stroke_color = match pick("bubbleStrokeColor") {
        Some(v) => normalize_bubble_stroke_color(v),
        None => current.bubble_stroke_color,
    };
    let bubble_font_family = match pick("bubbleFontFamily") {
        Some(v) => normalize_bubble_font_family(v),
        None => current.bubble_font_family,
    };
    // 缺失 → 保持原值；存在但非整数 / 非法 → 归一化（默认或夹取）。
    let bubble_font_size = match patch.get("bubbleFontSize") {
        Some(v) => normalize_bubble_font_size(v.as_i64()),
        None => current.bubble_font_size,
    };
    // 描边宽度依赖（归一化后的）字号：字号变化时按新字号重新钳制。
    let bubble_stroke_width = match patch.get("bubbleStrokeWidth") {
        Some(v) => normalize_stroke_width(v.as_f64(), bubble_font_size),
        None => normalize_stroke_width(Some(current.bubble_stroke_width), bubble_font_size),
    };

    // 合并既有 `chat` 对象（保留该节内未知键），再覆盖 7 个已知字段。
    let mut chat_section = doc
        .get("chat")
        .and_then(JsonValue::as_object)
        .cloned()
        .unwrap_or_default();
    chat_section.insert("petName".to_string(), JsonValue::String(pet_name));
    chat_section.insert(
        "systemPrompt".to_string(),
        JsonValue::String(system_prompt),
    );
    chat_section.insert(
        "bubbleTextColor".to_string(),
        JsonValue::String(bubble_text_color),
    );
    chat_section.insert(
        "bubbleStrokeColor".to_string(),
        JsonValue::String(bubble_stroke_color),
    );
    chat_section.insert(
        "bubbleFontFamily".to_string(),
        JsonValue::String(bubble_font_family),
    );
    chat_section.insert(
        "bubbleFontSize".to_string(),
        JsonValue::from(bubble_font_size),
    );
    chat_section.insert(
        "bubbleStrokeWidth".to_string(),
        JsonValue::from(bubble_stroke_width),
    );

    let Some(obj) = doc.as_object_mut() else {
        // 理论上 `read_config_doc_strict` 已保证对象；此处为防御。
        return Err("配置文件顶层不是对象，已取消写入".to_string());
    };
    obj.insert("chat".to_string(), JsonValue::Object(chat_section));

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|_| "创建配置目录失败".to_string())?;
        }
    }
    let text = serde_json::to_string_pretty(&doc).map_err(|_| "序列化配置失败".to_string())?;
    fs::write(path, text).map_err(|_| "写入配置文件失败".to_string())?;
    Ok(true)
}

/// `set_chat_prefs` 的落盘包装：`patch` 非对象或写入失败 → `false`（不向外抛错）。
fn apply_chat_prefs_at(path: &Path, patch: &JsonValue) -> bool {
    if !patch.is_object() {
        return false;
    }
    write_chat_prefs_at(path, patch).unwrap_or(false)
}

// ---------------------------------------------------------------------------
// IPC 命令：聊天偏好（C-CHAT-PREFS@1）
// ---------------------------------------------------------------------------

/// 读取聊天偏好（前端 `invoke('get_chat_prefs')`）。
///
/// 缺失 / 损坏 / 非法 → 默认值；`systemPrompt` 按同文档 `uiLanguage` 解析有效值
/// （空 / 旧默认 → 中英新默认，自定义原样保留）；**永不写盘**；永不包含 Key。
#[tauri::command]
pub fn get_chat_prefs(app: AppHandle) -> ChatPrefsView {
    read_chat_prefs_from_doc(&crate::load_config_doc(&app))
}

/// 更新聊天偏好（前端 `invoke('set_chat_prefs', patch)`）。
///
/// 参数为 `patch` 的七个白名单字段（camelCase，均 `Option`）：缺失字段保持原值，
/// 与既有 `set_llm_config` 的「扁平可选字段」调用惯例一致。
/// 返回是否成功写盘；损坏 JSON / 非对象 → `false` 且不覆盖原文件。
#[tauri::command]
pub fn set_chat_prefs(
    app: AppHandle,
    pet_name: Option<String>,
    system_prompt: Option<String>,
    bubble_text_color: Option<String>,
    bubble_stroke_color: Option<String>,
    bubble_font_family: Option<String>,
    bubble_font_size: Option<i64>,
    bubble_stroke_width: Option<f64>,
) -> bool {
    let mut patch = Map::new();
    if let Some(v) = pet_name {
        patch.insert("petName".to_string(), JsonValue::String(v));
    }
    if let Some(v) = system_prompt {
        patch.insert("systemPrompt".to_string(), JsonValue::String(v));
    }
    if let Some(v) = bubble_text_color {
        patch.insert("bubbleTextColor".to_string(), JsonValue::String(v));
    }
    if let Some(v) = bubble_stroke_color {
        patch.insert("bubbleStrokeColor".to_string(), JsonValue::String(v));
    }
    if let Some(v) = bubble_font_family {
        patch.insert("bubbleFontFamily".to_string(), JsonValue::String(v));
    }
    if let Some(v) = bubble_font_size {
        patch.insert("bubbleFontSize".to_string(), JsonValue::from(v));
    }
    if let Some(v) = bubble_stroke_width {
        // 非有限数（NaN / Infinity）由 `serde_json::Number::from_f64` 表示为 `Null`，
        // 写入路径会将其视为「非法值」归一化为默认 0.4，而不是「未提供」。
        patch.insert("bubbleStrokeWidth".to_string(), JsonValue::from(v));
    }
    let path = match crate::config_path(&app) {
        Ok(p) => p,
        Err(_) => return false,
    };
    apply_chat_prefs_at(&path, &JsonValue::Object(patch))
}

// ---------------------------------------------------------------------------
// IPC 命令：聊天总线（C-CHAT-BUS@1）
// ---------------------------------------------------------------------------

/// 生成缺省的 `requestId`（毫秒时间戳 + 进程内自增序号，避免引入新依赖）。
fn generate_request_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("chat-{millis}-{seq}")
}

/// 输入条 → 主窗口：校验并转发聊天输入（前端 `invoke('send_chat_input', { text, requestId? })`）。
///
/// * trim 后为空 / 超过 4000 字符 → `Err`（可读提示）；
/// * 主窗口不存在 → `Ok(false)`（桌宠未就绪）；
/// * 否则 `emit_to("main", "pet-chat-input", { requestId, text })`，返回 `Ok(true)`。
#[tauri::command]
pub fn send_chat_input(
    app: AppHandle,
    text: String,
    request_id: Option<String>,
) -> Result<bool, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("消息为空".to_string());
    }
    if trimmed.chars().count() > MAX_CHAT_INPUT_CHARS {
        return Err("消息过长".to_string());
    }
    if app.get_webview_window(crate::MAIN_WINDOW_LABEL).is_none() {
        return Ok(false);
    }
    let request_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_request_id);
    let payload = serde_json::json!({ "requestId": request_id, "text": trimmed });
    app.emit_to(crate::MAIN_WINDOW_LABEL, EVENT_CHAT_INPUT, payload)
        .map_err(|e| format!("转发聊天输入失败: {e}"))?;
    Ok(true)
}

/// 主窗口 → 输入条：转发聊天结果（前端 `invoke('report_chat_result', payload)`）。
///
/// 载荷 `{ requestId, ok, content?, error? }`；输入条窗口不存在时**静默成功**。
/// `error` 只应是主窗口已脱敏的文本。
#[tauri::command]
pub fn report_chat_result(
    app: AppHandle,
    request_id: String,
    ok: bool,
    content: Option<String>,
    error: Option<String>,
) -> Result<(), String> {
    if app.get_webview_window(CHAT_INPUT_WINDOW_LABEL).is_none() {
        return Ok(());
    }
    let mut payload = Map::new();
    payload.insert("requestId".to_string(), JsonValue::String(request_id));
    payload.insert("ok".to_string(), JsonValue::Bool(ok));
    if let Some(c) = content {
        payload.insert("content".to_string(), JsonValue::String(c));
    }
    if let Some(e) = error {
        payload.insert("error".to_string(), JsonValue::String(e));
    }
    let _ = app.emit_to(
        CHAT_INPUT_WINDOW_LABEL,
        EVENT_CHAT_RESULT,
        JsonValue::Object(payload),
    );
    Ok(())
}

/// 主窗口 → 设置窗口：转发聊天日志镜像（前端 `invoke('report_chat_log', { messages })`）。
///
/// 仅保留 `role ∈ {user, assistant}`，最多 50 条，每条内容 ≤8000 字符；
/// 设置窗口不存在时静默成功。
#[tauri::command]
pub fn report_chat_log(app: AppHandle, messages: Vec<ChatLogMessage>) -> Result<(), String> {
    if app.get_webview_window(crate::SETTINGS_WINDOW_LABEL).is_none() {
        return Ok(());
    }
    let filtered: Vec<JsonValue> = messages
        .into_iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .take(MAX_CHAT_LOG_MESSAGES)
        .map(|m| {
            let content = truncate_chars(&m.content, MAX_CHAT_LOG_CONTENT_CHARS);
            serde_json::json!({ "role": m.role, "content": content })
        })
        .collect();
    let payload = serde_json::json!({ "messages": filtered });
    let _ = app.emit_to(crate::SETTINGS_WINDOW_LABEL, EVENT_CHAT_LOG, payload);
    Ok(())
}

// ---------------------------------------------------------------------------
// 聊天输入条窗口（C-CHAT-WINDOW@1）
// ---------------------------------------------------------------------------

/// 计算输入条初始位置（逻辑像素）：主显示器工作区水平居中、底边距工作区底 24px。
///
/// 主显示器不可用 / 缩放异常 → `None`（调用方退化为 `center()`，不报错）。
fn chat_input_position(app: &AppHandle) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let scale = monitor.scale_factor();
    if scale <= 0.0 {
        return None;
    }
    let work_area = monitor.work_area();
    let wa_x = work_area.position.x as f64 / scale;
    let wa_y = work_area.position.y as f64 / scale;
    let wa_w = work_area.size.width as f64 / scale;
    let wa_h = work_area.size.height as f64 / scale;
    let x = wa_x + (wa_w - CHAT_INPUT_WINDOW_WIDTH) / 2.0;
    let y = wa_y + wa_h - CHAT_INPUT_WINDOW_HEIGHT - CHAT_INPUT_BOTTOM_MARGIN;
    Some((x, y))
}

/// 创建或聚焦聊天输入条窗口（单例）。
///
/// * 已存在 → `show()` + `unminimize()` + `set_focus()`；
/// * 不存在 → 按 `C-CHAT-WINDOW@1` 属性创建并聚焦。
///
/// 失败只返回可读错误（日志不含任何密钥）。
fn create_or_focus_chat_input_window(app: &AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(CHAT_INPUT_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(true);
    }

    let mut builder = WebviewWindowBuilder::new(
        app,
        CHAT_INPUT_WINDOW_LABEL,
        WebviewUrl::App("chat-input.html".into()),
    )
    .title("MoeDesktopPet · 聊天")
    .inner_size(CHAT_INPUT_WINDOW_WIDTH, CHAT_INPUT_WINDOW_HEIGHT)
    // 悬浮输入条：无边框 / 透明 / 置顶 / 不占任务栏 / 不可缩放 / 无系统阴影
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false);

    // 工作区底部居中；主显示器不可用则退化为居中（不报错）
    builder = match chat_input_position(app) {
        Some((x, y)) => builder.position(x, y),
        None => builder.center(),
    };

    builder
        .build()
        .map_err(|e| format!("创建聊天输入窗口失败: {e}"))?;

    if let Some(window) = app.get_webview_window(CHAT_INPUT_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(true)
}

/// 打开聊天输入条窗口（单例）。前端 `invoke('open_chat_input_window')`。
///
/// # 为什么必须异步 + `spawn_blocking`
///
/// 与 [`crate::open_settings_window`] 同理：`WebviewWindowBuilder::build()` 创建 WebView2
/// 时依赖主线程消息泵推进窗口初始化；若在同步 command 中于主线程直接 `build()`，主线程
/// 被本次 IPC 占用形成自锁。故整体调度到 blocking 线程池，并以
/// [`crate::WindowBusState::chat_create_lock`] 串行化创建（防并发重复建窗）。
#[tauri::command]
pub async fn open_chat_input_window(app: AppHandle) -> Result<bool, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bus = app_for_task.state::<crate::WindowBusState>();
        let _guard = bus
            .chat_create_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        create_or_focus_chat_input_window(&app_for_task)
    })
    .await
    .map_err(|e| format!("创建聊天输入窗口任务失败: {e}"))?
}

/// 关闭聊天输入条窗口（不存在时幂等成功）。前端 `invoke('close_chat_input_window')`。
///
/// 只关闭输入条，不影响主桌宠窗口、设置窗口与正在进行的聊天。
#[tauri::command]
pub fn close_chat_input_window(app: AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(CHAT_INPUT_WINDOW_LABEL) {
        window
            .close()
            .map_err(|e| format!("关闭聊天输入窗口失败: {e}"))?;
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// 单元测试：归一化纯函数 + 严格 RMW（不触碰 Tauri 运行时）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 每个测试独占一个临时目录；Drop 时递归清理。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let mut p = std::env::temp_dir();
            p.push(format!(
                "desktop-pet-chat-ut-{tag}-{}-{n}-{stamp}",
                std::process::id()
            ));
            fs::create_dir_all(&p).expect("创建临时测试目录失败");
            TempDir(p)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    // ---- petName 归一化 ----

    #[test]
    fn pet_name_empty_falls_back_to_default() {
        assert_eq!(normalize_pet_name(""), "Moe");
        assert_eq!(normalize_pet_name("   "), "Moe");
    }

    #[test]
    fn pet_name_trims_and_truncates() {
        assert_eq!(normalize_pet_name("  Moe  "), "Moe");
        let long: String = "字".repeat(40);
        assert_eq!(normalize_pet_name(&long).chars().count(), MAX_PET_NAME_CHARS);
    }

    #[test]
    fn pet_name_replaces_control_chars_with_space() {
        // NUL / 换行等控制字符 → 空格（不进入显示）
        assert_eq!(normalize_pet_name("Moe\u{0}X"), "Moe X");
        assert_eq!(normalize_pet_name("A\u{7}B"), "A B");
    }

    // ---- systemPrompt 归一化 ----

    #[test]
    fn system_prompt_keeps_newlines_and_truncates() {
        let raw = "line1\nline2";
        assert_eq!(normalize_system_prompt(raw), raw);
        // 空 / 纯空白 → 空串
        assert_eq!(normalize_system_prompt(""), "");
        assert_eq!(normalize_system_prompt("   \n  "), "");
        // 超长按字符截断到 8000
        let long: String = "x".repeat(MAX_SYSTEM_PROMPT_CHARS + 100);
        assert_eq!(
            normalize_system_prompt(&long).chars().count(),
            MAX_SYSTEM_PROMPT_CHARS
        );
    }

    // ---- bubbleTextColor 归一化 ----

    #[test]
    fn color_accepts_valid_hex_and_lowercases() {
        assert_eq!(normalize_bubble_text_color("#ABCDEF"), "#abcdef");
        assert_eq!(normalize_bubble_text_color("#ffffff"), "#ffffff");
        assert_eq!(normalize_bubble_text_color("  #00FF00  "), "#00ff00");
    }

    #[test]
    fn color_rejects_invalid_and_falls_back() {
        for bad in ["", "red", "#abc", "#12345", "#12345g", "ffffff", "#1234567"] {
            assert_eq!(
                normalize_bubble_text_color(bad),
                DEFAULT_BUBBLE_TEXT_COLOR,
                "非法颜色 `{bad}` 应回退默认"
            );
        }
    }

    #[test]
    fn stroke_color_accepts_valid_and_falls_back_to_black() {
        assert_eq!(normalize_bubble_stroke_color("#ABCDEF"), "#abcdef");
        assert_eq!(normalize_bubble_stroke_color("  #00FF00  "), "#00ff00");
        for bad in ["", "red", "#abc", "#12345g", "000000"] {
            assert_eq!(
                normalize_bubble_stroke_color(bad),
                DEFAULT_BUBBLE_STROKE_COLOR,
                "非法外色 `{bad}` 应回退 #000000"
            );
        }
    }

    // ---- bubbleFontSize 归一化 ----

    #[test]
    fn font_size_clamps_and_falls_back() {
        assert_eq!(normalize_bubble_font_size(None), DEFAULT_BUBBLE_FONT_SIZE);
        assert_eq!(normalize_bubble_font_size(Some(12)), 12);
        assert_eq!(normalize_bubble_font_size(Some(48)), 48);
        assert_eq!(normalize_bubble_font_size(Some(24)), 24);
        assert_eq!(normalize_bubble_font_size(Some(0)), MIN_BUBBLE_FONT_SIZE);
        assert_eq!(normalize_bubble_font_size(Some(11)), MIN_BUBBLE_FONT_SIZE);
        assert_eq!(normalize_bubble_font_size(Some(49)), MAX_BUBBLE_FONT_SIZE);
        assert_eq!(normalize_bubble_font_size(Some(999)), MAX_BUBBLE_FONT_SIZE);
    }

    // ---- bubbleFontFamily 归一化 ----

    #[test]
    fn font_empty_falls_back_to_default() {
        assert_eq!(normalize_bubble_font_family(""), "Microsoft YaHei");
        assert_eq!(normalize_bubble_font_family("   "), "Microsoft YaHei");
    }

    #[test]
    fn font_filters_injection_and_keeps_cjk() {
        // `;{}` / `/` 等注入字符被过滤
        assert_eq!(normalize_bubble_font_family("Arial;}{"), "Arial");
        assert_eq!(normalize_bubble_font_family("微软雅黑, sans-serif"), "微软雅黑, sans-serif");
        // 过滤后为空 → 默认
        assert_eq!(
            normalize_bubble_font_family(";{}"),
            DEFAULT_BUBBLE_FONT_FAMILY
        );
    }

    #[test]
    fn font_truncates_to_limit() {
        let long: String = "a".repeat(MAX_BUBBLE_FONT_FAMILY_CHARS + 10);
        assert_eq!(
            normalize_bubble_font_family(&long).chars().count(),
            MAX_BUBBLE_FONT_FAMILY_CHARS
        );
    }

    // ---- bubbleStrokeWidth 归一化（C-CHAT-PREFS@3 纯函数）----

    #[test]
    fn stroke_width_defaults_and_clamps() {
        // 缺失 / 非有限数 → 新默认 0.4
        assert_eq!(normalize_stroke_width(None, 16), 0.4);
        assert_eq!(normalize_stroke_width(Some(f64::NAN), 16), 0.4);
        assert_eq!(normalize_stroke_width(Some(f64::INFINITY), 16), 0.4);
        // 0..2 夹取
        assert_eq!(normalize_stroke_width(Some(-1.0), 16), 0.0);
        assert_eq!(normalize_stroke_width(Some(0.0), 16), 0.0);
        assert_eq!(normalize_stroke_width(Some(9.0), 16), 2.0);
    }

    #[test]
    fn stroke_width_is_limited_by_font_size_eighth() {
        // 契约示例：字号 16、输入 4 → 实际 16/8 = 2
        assert_eq!(normalize_stroke_width(Some(4.0), 16), 2.0);
        // 字号 40、输入 4 → 40/8 = 5，但先钳 4 → 4
        assert_eq!(normalize_stroke_width(Some(4.0), 40), 4.0);
        // 字号 16、输入 1.5 → 1.5
        assert_eq!(normalize_stroke_width(Some(1.5), 16), 1.5);
        // 越界字号先被钳制到 12..48（这里 0 → 12），再按 12/8 限幅
        assert_eq!(normalize_stroke_width(Some(4.0), 0), 1.5);
        // 保留 1 位小数
        assert_eq!(normalize_stroke_width(Some(1.44), 16), 1.4);
        assert_eq!(normalize_stroke_width(Some(1.46), 16), 1.5);
    }

    // ---- 旧默认迁移（读取期；不写盘）----

#[test]
fn migrate_legacy_font_size_maps_16_to_18_and_keeps_custom() {
    // 旧默认 16 → 新默认 18
    assert_eq!(migrate_legacy_font_size(Some(16)), 18);
    // 缺失 / 非法 → 新默认 18
    assert_eq!(migrate_legacy_font_size(None), 18);
    // 用户自定义原样保留（含范围钳制）
    assert_eq!(migrate_legacy_font_size(Some(20)), 20);
    assert_eq!(migrate_legacy_font_size(Some(12)), 12);
    assert_eq!(migrate_legacy_font_size(Some(30)), 30);
    assert_eq!(migrate_legacy_font_size(Some(999)), 48);
}

#[test]
fn migrate_legacy_stroke_width_maps_15_to_04_and_keeps_custom() {
    // 旧默认 1.5 → 新默认 0.4（按最终字号钳制）
    assert_eq!(migrate_legacy_stroke_width(Some(1.5), 18), 0.4);
    // 缺失 / 非有限 → 新默认 0.4
    assert_eq!(migrate_legacy_stroke_width(None, 18), 0.4);
    assert_eq!(migrate_legacy_stroke_width(Some(f64::NAN), 18), 0.4);
    // 用户自定义原样保留（按字号钳制）
    assert_eq!(migrate_legacy_stroke_width(Some(2.5), 20), 2.5);
    assert_eq!(migrate_legacy_stroke_width(Some(0.0), 18), 0.0);
    assert_eq!(migrate_legacy_stroke_width(Some(4.0), 18), 2.3);
}

#[test]
fn read_view_migrates_legacy_defaults_without_touching_disk() {
    let tmp = TempDir::new("migrate-read");
    let path = tmp.path().join("config.json");
    // 旧默认：字号 16、描边 1.5
    let original = r#"{"chat":{"petName":"Moe","bubbleFontSize":16,"bubbleStrokeWidth":1.5}}"#;
    fs::write(&path, original).expect("写入失败");

    let doc: JsonValue =
        serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析失败");
    let view = read_chat_prefs_from_doc(&doc);
    assert_eq!(view.bubble_font_size, 18, "旧字号 16 应迁移为 18");
    assert_eq!(view.bubble_stroke_width, 0.4, "旧描边 1.5 应迁移为 0.4");
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        original,
        "读取迁移不得改写 config.json"
    );
}

#[test]
fn read_view_keeps_custom_font_and_stroke() {
    let doc = json!({ "chat": { "bubbleFontSize": 20, "bubbleStrokeWidth": 2.5 } });
    let view = read_chat_prefs_from_doc(&doc);
    assert_eq!(view.bubble_font_size, 20);
    assert_eq!(view.bubble_stroke_width, 2.5);
}

// ---- systemPrompt 读取期解析（C-SYSTEM-PROMPT@1）----

    #[test]
    fn resolve_system_prompt_uses_language_default_for_empty_and_legacy() {
        assert_eq!(resolve_system_prompt("", "zh"), DEFAULT_SYSTEM_PROMPT_ZH);
        assert_eq!(resolve_system_prompt("", "en"), DEFAULT_SYSTEM_PROMPT_EN);
        assert_eq!(resolve_system_prompt("   \n ", "zh"), DEFAULT_SYSTEM_PROMPT_ZH);
        // 旧默认清单只有空字符串
        assert_eq!(resolve_system_prompt("", "en"), DEFAULT_SYSTEM_PROMPT_EN);
    }

    #[test]
    fn resolve_system_prompt_keeps_user_custom_text() {
        let custom = "你是我的桌宠";
        assert_eq!(resolve_system_prompt(custom, "zh"), custom);
        assert_eq!(resolve_system_prompt(custom, "en"), custom);
        // 自定义文本不会被截断为空
        let long: String = "x".repeat(MAX_SYSTEM_PROMPT_CHARS + 5);
        assert_eq!(
            resolve_system_prompt(&long, "zh").chars().count(),
            MAX_SYSTEM_PROMPT_CHARS
        );
    }

    #[test]
    fn read_chat_prefs_resolves_prompt_by_same_doc_language() {
        // 无 systemPrompt + uiLanguage=en → 英文默认
        let view = read_chat_prefs_from_doc(&json!({
            "ui": { "uiLanguage": "en" }
        }));
        assert_eq!(view.system_prompt, DEFAULT_SYSTEM_PROMPT_EN);

        // 自定义值在 en 下保留；非法语言回退 zh
        let view = read_chat_prefs_from_doc(&json!({
            "ui": { "uiLanguage": "fr" },
            "chat": { "systemPrompt": "自定义" }
        }));
        assert_eq!(view.system_prompt, "自定义");

        // 空字符串在 zh 下 → 中文默认
        let view = read_chat_prefs_from_doc(&json!({
            "ui": { "uiLanguage": "zh" },
            "chat": { "systemPrompt": "" }
        }));
        assert_eq!(view.system_prompt, DEFAULT_SYSTEM_PROMPT_ZH);
    }

    #[test]
    fn read_chat_prefs_never_writes_default_prompt_to_disk() {
        let tmp = TempDir::new("read-no-write");
        let path = tmp.path().join("config.json");
        let original = r#"{"chat":{"petName":"Moe"}}"#;
        fs::write(&path, original).expect("写入配置失败");

        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        let view = read_chat_prefs_from_doc(&doc);
        assert_eq!(view.system_prompt, DEFAULT_SYSTEM_PROMPT_ZH);
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            original,
            "读取解析默认提示词不得改写 config.json"
        );
    }

    #[test]
    fn write_keeps_original_empty_prompt_instead_of_default() {
        let tmp = TempDir::new("write-raw-prompt");
        let path = tmp.path().join("config.json");
        fs::write(&path, r#"{"ui":{"uiLanguage":"en"},"chat":{"petName":"Moe"}}"#)
            .expect("写入配置失败");

        // 只改 petName：磁盘上的 systemPrompt 必须保持原始空串，而不是英文默认
        assert!(apply_chat_prefs_at(&path, &json!({ "petName": "Moe" })));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["systemPrompt"], "");
    }

    // ---- 读取：缺失 / 损坏 → 默认且不写盘 ----

    #[test]
    fn read_defaults_from_empty_or_missing_section() {
        assert_eq!(
            read_chat_prefs_from_doc(&json!({})),
            ChatPrefsView::default()
        );
        // 非法字段 → 归一化回退
        let view = read_chat_prefs_from_doc(&json!({
            "chat": {
                "petName": "",
                "bubbleTextColor": "red",
                "bubbleStrokeColor": "red",
                "bubbleFontFamily": "  ",
                "bubbleFontSize": "abc"
            }
        }));
        assert_eq!(view.pet_name, "Moe");
        assert_eq!(view.bubble_text_color, "#ffffff");
        assert_eq!(view.bubble_stroke_color, "#000000");
        assert_eq!(view.bubble_font_family, "Microsoft YaHei");
        assert_eq!(view.bubble_font_size, 18);
        assert_eq!(view.bubble_stroke_width, DEFAULT_BUBBLE_STROKE_WIDTH);
    }

    #[test]
    fn read_normalizes_bubble_font_size_range() {
        for (raw, expected) in [(-1_i64, 12), (11, 12), (12, 12), (24, 24), (48, 48), (49, 48)] {
            let view = read_chat_prefs_from_doc(&json!({ "chat": { "bubbleFontSize": raw } }));
            assert_eq!(view.bubble_font_size, expected, "字号 `{raw}` 归一化错误");
        }
    }

    #[test]
    fn read_normalizes_bubble_stroke_width_with_font_size() {
        // 字号 16 属旧默认 → 迁移为 18；描边 4 → min(4, 18/8=2.25) = 2.3
        let view = read_chat_prefs_from_doc(&json!({
            "chat": { "bubbleFontSize": 16, "bubbleStrokeWidth": 4.0 }
        }));
        assert_eq!(view.bubble_font_size, 18);
        assert_eq!(view.bubble_stroke_width, 2.3);

        let view = read_chat_prefs_from_doc(&json!({
            "chat": { "bubbleFontSize": 40, "bubbleStrokeWidth": 4.0 }
        }));
        assert_eq!(view.bubble_stroke_width, 4.0);

        // 非数值 → 新默认 0.4
        let view = read_chat_prefs_from_doc(&json!({
            "chat": { "bubbleStrokeWidth": "oops" }
        }));
        assert_eq!(view.bubble_stroke_width, DEFAULT_BUBBLE_STROKE_WIDTH);
    }

    // ---- 严格 RMW ----

    #[test]
    fn rmw_writes_chat_and_preserves_sibling_keys() {
        let tmp = TempDir::new("rmw-preserve");
        let path = tmp.path().join("config.json");
        let original = json!({
            "theme": "beige",
            "llm": { "baseUrl": "https://api.deepseek.com", "apiKey": "sk-test-only" },
            "pomodoro": { "workMinutes": 30, "breakMinutes": 6 },
            "externalModels": [{ "id": "r1", "path": "D:/models/肥牛" }],
            "importRoot": "D:/models",
            "unknownKey": { "nested": [1, 2, 3] },
        });
        fs::write(&path, serde_json::to_string_pretty(&original).unwrap()).expect("写入配置失败");

        let patch = json!({
            "petName": "  Moe  ",
            "bubbleTextColor": "#ABCDEF",
            "bubbleStrokeColor": "#FEDCBA",
            "bubbleFontSize": 24_i64,
        });
        assert!(apply_chat_prefs_at(&path, &patch), "合法 patch 应写入成功");

        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["petName"], "Moe");
        assert_eq!(doc["chat"]["bubbleTextColor"], "#abcdef");
        assert_eq!(doc["chat"]["bubbleStrokeColor"], "#fedcba");
        assert_eq!(doc["chat"]["systemPrompt"], "");
        assert_eq!(doc["chat"]["bubbleFontFamily"], "Microsoft YaHei");
        assert_eq!(doc["chat"]["bubbleFontSize"], 24);
        // 未传入描边 → 新默认 0.4（字号 24 时 24/8=3 不影响 0.4）
        assert_eq!(doc["chat"]["bubbleStrokeWidth"], 0.4);
        for key in [
            "theme",
            "llm",
            "pomodoro",
            "externalModels",
            "importRoot",
            "unknownKey",
        ] {
            assert_eq!(doc.get(key), original.get(key), "键 `{key}` 必须原样保留");
        }
    }

    #[test]
    fn rmw_preserves_unknown_keys_inside_chat_section() {
        let tmp = TempDir::new("rmw-chat-unknown");
        let path = tmp.path().join("config.json");
        fs::write(
            &path,
            r#"{"chat":{"petName":"Moe","futureKey":{"a":1},"bubbleFontSize":20},"keep":true}"#,
        )
        .expect("写入配置失败");

        assert!(apply_chat_prefs_at(&path, &json!({ "petName": "新名" })));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["petName"], "新名");
        assert_eq!(
            doc["chat"]["futureKey"],
            json!({ "a": 1 }),
            "chat 节内未知键必须保留"
        );
        assert_eq!(doc["chat"]["bubbleFontSize"], 20);
        assert_eq!(doc.get("keep"), Some(&json!(true)));
    }

    #[test]
    fn rmw_partial_patch_keeps_existing_fields() {
        let tmp = TempDir::new("rmw-partial");
        let path = tmp.path().join("config.json");
        fs::write(
            &path,
            serde_json::to_string_pretty(&json!({
                "chat": {
                    "petName": "旧名",
                    "systemPrompt": "你是桌宠",
                    "bubbleTextColor": "#123456",
                    "bubbleStrokeColor": "#654321",
                    "bubbleFontFamily": "SimSun",
                    "bubbleFontSize": 30
                }
            }))
            .unwrap(),
        )
        .expect("写入配置失败");

        // 只改 petName，其它字段保持原值
        assert!(apply_chat_prefs_at(&path, &json!({ "petName": "新名" })));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["petName"], "新名");
        assert_eq!(doc["chat"]["systemPrompt"], "你是桌宠");
        assert_eq!(doc["chat"]["bubbleTextColor"], "#123456");
        assert_eq!(doc["chat"]["bubbleStrokeColor"], "#654321");
        assert_eq!(doc["chat"]["bubbleFontFamily"], "SimSun");
        assert_eq!(doc["chat"]["bubbleFontSize"], 30);
        // 原文件无描边字段 → 写入时补新默认 0.4（字号 30 时 30/8=3.75 不影响 0.4）
        assert_eq!(doc["chat"]["bubbleStrokeWidth"], 0.4);
    }

    #[test]
    fn rmw_normalizes_new_bubble_fields() {
        let tmp = TempDir::new("rmw-new-fields");
        let path = tmp.path().join("config.json");
        fs::write(&path, r#"{"chat":{"petName":"Moe"},"keep":true}"#).expect("写入配置失败");

        // 非法外色 → 黑；越界字号 → 夹取
        assert!(apply_chat_prefs_at(
            &path,
            &json!({ "bubbleStrokeColor": "red", "bubbleFontSize": 100_i64 })
        ));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["bubbleStrokeColor"], "#000000");
        assert_eq!(doc["chat"]["bubbleFontSize"], 48);
        assert_eq!(doc.get("keep"), Some(&json!(true)), "其它顶层键必须保留");

        // 非整数字号 → 新默认 18（写入路径按非法值处理）
        assert!(apply_chat_prefs_at(
            &path,
            &json!({ "bubbleFontSize": "oops" })
        ));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["bubbleFontSize"], 18);

        // 描边写入：字号 18 时输入 4 → 存钳制后的 2.3（min(4, 18/8=2.25)）；0 合法
        assert!(apply_chat_prefs_at(
            &path,
            &json!({ "bubbleStrokeWidth": 4.0 })
        ));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["bubbleStrokeWidth"], 2.3);

        assert!(apply_chat_prefs_at(
            &path,
            &json!({ "bubbleStrokeWidth": 0.0 })
        ));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["bubbleStrokeWidth"], 0.0);

        // 非数值描边 → 新默认 0.4
        assert!(apply_chat_prefs_at(
            &path,
            &json!({ "bubbleStrokeWidth": "oops" })
        ));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["bubbleStrokeWidth"], 0.4);
    }

    #[test]
    fn rmw_creates_file_and_dirs_when_missing() {
        let tmp = TempDir::new("rmw-create");
        let path = tmp.path().join("nested").join("config.json");

        assert!(apply_chat_prefs_at(&path, &json!({ "petName": "Moe" })));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["chat"]["petName"], "Moe");
        assert_eq!(doc["chat"]["bubbleTextColor"], "#ffffff");
    }

    #[test]
    fn rmw_refuses_corrupted_json_and_keeps_bytes() {
        let tmp = TempDir::new("rmw-broken");
        let path = tmp.path().join("config.json");
        // 损坏 JSON（缺少闭合括号）：写入必须失败且字节不变
        let broken = "{\"llm\":{\"apiKey\":\"sk-test-only\"},";
        fs::write(&path, broken).expect("写入配置失败");

        assert!(
            !apply_chat_prefs_at(&path, &json!({ "petName": "Moe" })),
            "损坏 JSON 下应返回 false"
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            broken,
            "损坏配置不得被覆盖"
        );
    }

    #[test]
    fn rmw_refuses_non_object_patch_and_non_object_config() {
        let tmp = TempDir::new("rmw-non-object");
        let path = tmp.path().join("config.json");
        fs::write(&path, "{\"chat\":{}}").expect("写入配置失败");

        // patch 非对象 → false，文件不变
        assert!(!apply_chat_prefs_at(&path, &json!([1, 2, 3])));
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"chat\":{}}");

        // 顶层非对象 → false，文件不变
        let array = "[1,2,3]";
        fs::write(&path, array).expect("写入配置失败");
        assert!(!apply_chat_prefs_at(&path, &json!({ "petName": "Moe" })));
        assert_eq!(fs::read_to_string(&path).unwrap(), array);
    }

    // ---- requestId 生成 ----

    #[test]
    fn request_id_is_non_empty_and_unique() {
        let a = generate_request_id();
        let b = generate_request_id();
        assert!(!a.is_empty());
        assert_ne!(a, b, "连续两次生成的 requestId 不应相同");
    }
}