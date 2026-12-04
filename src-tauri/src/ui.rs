//! UI 偏好、应用版本与独立「文字样式」窗口（契约 `C-UI-PREFS@2` /
//! `C-APP-INFO@1` / `C-TEXT-STYLE-WINDOW@2` 的 Tauri 侧实现）。
//!
//! # 职责
//! 1. `config.json` 顶层 `ui` 节的读取 / 写入（**严格 RMW**）：
//!    `uiLanguage ∈ {zh, en}`、`chatStartupHintDismissed: boolean`、
//!    `chatOpenOnDoubleClick: boolean`（默认 `true`）、
//!    `showSettingsFab: boolean`（主窗设置齿轮 FAB 是否显示，默认 `false`，T7A）；
//! 2. 返回真实应用版本（`app.package_info().version`）；
//! 3. 单例「文字样式」窗口（label `text-style`，加载 `text-style.html`）的打开 / 关闭。
//!
//! # 安全约束
//! * 本模块不读取 / 不返回任何 API Key；
//! * 写入遵循严格 RMW：`config.json` 损坏 / 顶层非对象时 -> `false`，原文件字节不变；
//! * 读取永远成功（异常 -> 默认值）且不写盘。

use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::{Map, Value as JsonValue};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 默认界面语言（`zh`）。
const DEFAULT_UI_LANGUAGE: &str = "zh";
/// 英文界面语言。
const UI_LANGUAGE_EN: &str = "en";
/// 中文界面语言。
const UI_LANGUAGE_ZH: &str = "zh";

/// 文字样式窗口 label（单例；`capabilities/default.json` 已授权）。
const TEXT_STYLE_WINDOW_LABEL: &str = "text-style";
/// 文字样式窗口宽度（逻辑像素，`C-TEXT-STYLE-WINDOW@2`：720×600，左导航 + 右内容）。
const TEXT_STYLE_WINDOW_WIDTH: f64 = 720.0;
/// 文字样式窗口高度（逻辑像素）。
const TEXT_STYLE_WINDOW_HEIGHT: f64 = 600.0;

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

/// 前端可读的 UI 偏好视图（`#[serde(rename_all="camelCase")]`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPrefsView {
    /// `"zh"` | `"en"`；非法 / 缺失读取时回退 `"zh"`。
    pub ui_language: String,
    /// 是否「不再显示」启动聊天提示；缺失读取时 `false`。
    pub chat_startup_hint_dismissed: bool,
    /// 双击角色是否打开聊天输入框；缺失读取时 `true`（`C-UI-PREFS@2`）。
    pub chat_open_on_double_click: bool,
    /// 主窗「设置」齿轮 FAB 是否显示；缺失 / 非布尔读取时 `false`（T7A）。
    pub show_settings_fab: bool,
}

impl Default for UiPrefsView {
    fn default() -> Self {
        Self {
            ui_language: DEFAULT_UI_LANGUAGE.to_string(),
            chat_startup_hint_dismissed: false,
            chat_open_on_double_click: true,
            show_settings_fab: false,
        }
    }
}

// ---------------------------------------------------------------------------
// 归一化与读取
// ---------------------------------------------------------------------------

/// 语言白名单校验（区分大小写，仅 `"zh"` / `"en"`）。
fn is_valid_ui_language(language: &str) -> bool {
    language == UI_LANGUAGE_ZH || language == UI_LANGUAGE_EN
}

/// 从整份配置文档解析 `ui` 节并归一化；缺失 / 非白名单 -> `zh`，非布尔 -> 默认。
fn read_ui_prefs_from_doc(doc: &JsonValue) -> UiPrefsView {
    let section = doc.get("ui");
    let language = section
        .and_then(|s| s.get("uiLanguage"))
        .and_then(JsonValue::as_str)
        .filter(|value| is_valid_ui_language(value))
        .unwrap_or(DEFAULT_UI_LANGUAGE);
    let dismissed = section
        .and_then(|s| s.get("chatStartupHintDismissed"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    // 双击开聊天：缺失 / 非布尔 → `true`（契约 C-UI-PREFS@2）。
    let open_on_double_click = section
        .and_then(|s| s.get("chatOpenOnDoubleClick"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(true);
    // 设置齿轮 FAB 显示：缺失 / 非布尔 → `false`（T7A）。
    let show_settings_fab = section
        .and_then(|s| s.get("showSettingsFab"))
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    UiPrefsView {
        ui_language: language.to_string(),
        chat_startup_hint_dismissed: dismissed,
        chat_open_on_double_click: open_on_double_click,
        show_settings_fab,
    }
}

// ---------------------------------------------------------------------------
// 严格 RMW（损坏 JSON 不覆盖原文件）
// ---------------------------------------------------------------------------

/// 严格读取整份配置文档，供写入路径使用（**不静默降级**）：
///
/// * 文件缺失 -> 空对象 `{}`（等价新建）；
/// * 存在但 JSON 损坏 / 顶层非对象 / 读取失败 -> `Err`（调用方必须放弃写入）。
///
/// 与 `crate::load_config_doc` 的区别：后者损坏时返回 `{}`，直接写回会清空用户其它键。
fn read_config_doc_strict(path: &Path) -> Result<JsonValue, String> {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<JsonValue>(&raw) {
            Ok(value) if value.is_object() => Ok(value),
            Ok(_) => Err("配置文件顶层不是对象，已取消写入".to_string()),
            Err(_) => Err("配置文件无法解析，已取消写入".to_string()),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(JsonValue::Object(Map::new()))
        }
        Err(_) => Err("读取配置文件失败，已取消写入".to_string()),
    }
}

/// 将 `ui` 节的可选字段写入 `config.json`（严格 RMW）。
///
/// * `None` 表示保持原值；
/// * 非法 `uiLanguage` -> `Ok(false)`，不读不写；
/// * 仅替换 / 合并顶层 `ui` 节，`llm` / `theme` / `pomodoro` / `chat` /
///   `externalModels` / `importRoot` 与未知键原样保留（`ui` 节内未知键也保留）；
/// * 解析失败 / 写盘失败 -> `Err`，且**不覆盖**原文件。
fn write_ui_prefs_at(
    path: &Path,
    ui_language: Option<&str>,
    chat_startup_hint_dismissed: Option<bool>,
    chat_open_on_double_click: Option<bool>,
    show_settings_fab: Option<bool>,
) -> Result<bool, String> {
    if let Some(language) = ui_language {
        if !is_valid_ui_language(language) {
            return Ok(false);
        }
    }

    let mut doc = read_config_doc_strict(path)?;
    let current = read_ui_prefs_from_doc(&doc);

    // 合并既有 `ui` 对象（保留 UI 节内未知键），再覆盖已知字段。
    let mut ui_section = doc
        .get("ui")
        .and_then(JsonValue::as_object)
        .cloned()
        .unwrap_or_default();
    let next_language = ui_language
        .map(str::to_string)
        .unwrap_or(current.ui_language);
    let next_dismissed = chat_startup_hint_dismissed.unwrap_or(current.chat_startup_hint_dismissed);
    let next_double_click =
        chat_open_on_double_click.unwrap_or(current.chat_open_on_double_click);
    let next_show_fab = show_settings_fab.unwrap_or(current.show_settings_fab);
    ui_section.insert(
        "uiLanguage".to_string(),
        JsonValue::String(next_language),
    );
    ui_section.insert(
        "chatStartupHintDismissed".to_string(),
        JsonValue::Bool(next_dismissed),
    );
    ui_section.insert(
        "chatOpenOnDoubleClick".to_string(),
        JsonValue::Bool(next_double_click),
    );
    ui_section.insert(
        "showSettingsFab".to_string(),
        JsonValue::Bool(next_show_fab),
    );

    let Some(obj) = doc.as_object_mut() else {
        // 理论上 `read_config_doc_strict` 已保证对象；此处为防御。
        return Err("配置文件顶层不是对象，已取消写入".to_string());
    };
    obj.insert("ui".to_string(), JsonValue::Object(ui_section));

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|_| "创建配置目录失败".to_string())?;
        }
    }
    let text = serde_json::to_string_pretty(&doc).map_err(|_| "序列化配置失败".to_string())?;
    fs::write(path, text).map_err(|_| "写入配置文件失败".to_string())?;
    Ok(true)
}

/// `set_ui_prefs` 的落盘包装：写入失败 -> `false`（不向外抛错）。
fn apply_ui_prefs_at(
    path: &Path,
    ui_language: Option<&str>,
    chat_startup_hint_dismissed: Option<bool>,
    chat_open_on_double_click: Option<bool>,
    show_settings_fab: Option<bool>,
) -> bool {
    write_ui_prefs_at(
        path,
        ui_language,
        chat_startup_hint_dismissed,
        chat_open_on_double_click,
        show_settings_fab,
    )
    .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// IPC 命令：UI 偏好（C-UI-PREFS@2）
// ---------------------------------------------------------------------------

/// 读取 UI 偏好（前端 `invoke('get_ui_prefs')`）。
///
/// 缺失 / 损坏 / 非法 -> 默认值；**永不写盘**。
#[tauri::command]
pub fn get_ui_prefs(app: AppHandle) -> UiPrefsView {
    read_ui_prefs_from_doc(&crate::load_config_doc(&app))
}

/// 更新 UI 偏好（前端 `invoke('set_ui_prefs', { uiLanguage?, chatStartupHintDismissed?,
/// chatOpenOnDoubleClick?, showSettingsFab? })`）。
///
/// * 仅传入的 `Some` 字段参与更新；
/// * 非法语言 / 损坏 JSON -> `false` 且不覆盖原文件；
/// * 返回是否成功写盘。
#[tauri::command]
pub fn set_ui_prefs(
    app: AppHandle,
    ui_language: Option<String>,
    chat_startup_hint_dismissed: Option<bool>,
    chat_open_on_double_click: Option<bool>,
    show_settings_fab: Option<bool>,
) -> bool {
    let path = match crate::config_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    apply_ui_prefs_at(
        &path,
        ui_language.as_deref(),
        chat_startup_hint_dismissed,
        chat_open_on_double_click,
        show_settings_fab,
    )
}

// ---------------------------------------------------------------------------
// IPC 命令：真实应用版本（C-APP-INFO@1）
// ---------------------------------------------------------------------------

/// 返回真实应用版本（当前 `1.1.0`）；前端 `invoke('get_app_version')`。
#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

// ---------------------------------------------------------------------------
// 独立「文字样式」窗口（C-TEXT-STYLE-WINDOW@2）
// ---------------------------------------------------------------------------

/// 创建或聚焦文字样式窗口（单例）。
///
/// * 已存在 -> `show()` + `unminimize()` + `set_focus()`；
/// * 不存在 -> 按契约属性创建：720×600、不可缩放、有系统标题栏、
///   非透明、非置顶、屏幕居中。
///
/// 失败只返回可读错误（日志不含任何密钥）。
fn create_or_focus_text_style_window(app: &AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(TEXT_STYLE_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(true);
    }

    WebviewWindowBuilder::new(
        app,
        TEXT_STYLE_WINDOW_LABEL,
        WebviewUrl::App("text-style.html".into()),
    )
    .title("MoeDesktopPet - 文字样式")
    .inner_size(TEXT_STYLE_WINDOW_WIDTH, TEXT_STYLE_WINDOW_HEIGHT)
    // 普通应用窗口：非透明、含系统标题栏、不可缩放、默认非置顶、屏幕居中。
    .transparent(false)
    .decorations(true)
    .resizable(false)
    .always_on_top(false)
    .skip_taskbar(false)
    .center()
    .build()
    .map_err(|e| format!("创建文字样式窗口失败: {e}"))?;

    if let Some(window) = app.get_webview_window(TEXT_STYLE_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(true)
}

/// 打开独立「文字样式」窗口；已存在则聚焦（单例）。
/// 前端 `invoke('open_text_style_window')`。
///
/// # 为什么必须异步 + `spawn_blocking`
///
/// 与 [`crate::open_settings_window`] / `chat::open_chat_input_window` 同理：
/// `WebviewWindowBuilder::build()` 依赖主线程消息泵推进 WebView2 初始化，
/// 若在同步 command 中于主线程直接 `build()` 会自锁。故整体调度到 blocking 线程池，
/// 并以 `WindowBusState::text_style_create_lock` 串行化创建（防并发重复建窗）。
#[tauri::command]
pub async fn open_text_style_window(app: AppHandle) -> Result<bool, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bus = app_for_task.state::<crate::WindowBusState>();
        let _guard = bus
            .text_style_create_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        create_or_focus_text_style_window(&app_for_task)
    })
    .await
    .map_err(|e| format!("创建文字样式窗口任务失败: {e}"))?
}

/// 关闭「文字样式」窗口（不存在时幂等成功）。
/// 前端 `invoke('close_text_style_window')`；不影响其它窗口。
#[tauri::command]
pub fn close_text_style_window(app: AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(TEXT_STYLE_WINDOW_LABEL) {
        window
            .close()
            .map_err(|e| format!("关闭文字样式窗口失败: {e}"))?;
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// 单元测试：UI 偏好归一化 + 严格 RMW（不触碰 Tauri 运行时）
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
                "desktop-pet-ui-ut-{tag}-{}-{n}-{stamp}",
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

    #[test]
    fn text_style_window_size_matches_contract() {
        // C-TEXT-STYLE-WINDOW@2：720 × 600
        assert_eq!(TEXT_STYLE_WINDOW_WIDTH, 720.0);
        assert_eq!(TEXT_STYLE_WINDOW_HEIGHT, 600.0);
    }

    #[test]
    fn read_defaults_when_section_missing_or_invalid() {
        assert_eq!(read_ui_prefs_from_doc(&json!({})), UiPrefsView::default());

        let view = read_ui_prefs_from_doc(&json!({
            "ui": {
                "uiLanguage": "fr",
                "chatStartupHintDismissed": "yes",
                "chatOpenOnDoubleClick": "yes",
                "showSettingsFab": "yes"
            }
        }));
        assert_eq!(view.ui_language, "zh");
        assert!(!view.chat_startup_hint_dismissed);
        // 缺失 / 非布尔 → true（C-UI-PREFS@2）
        assert!(view.chat_open_on_double_click);
        // 缺失 / 非布尔 → false（T7A）
        assert!(!view.show_settings_fab);
    }

    #[test]
    fn read_accepts_whitelist_language_and_boolean() {
        let view = read_ui_prefs_from_doc(&json!({
            "ui": {
                "uiLanguage": "en",
                "chatStartupHintDismissed": true,
                "chatOpenOnDoubleClick": false,
                "showSettingsFab": true
            }
        }));
        assert_eq!(view.ui_language, "en");
        assert!(view.chat_startup_hint_dismissed);
        assert!(!view.chat_open_on_double_click);
        assert!(view.show_settings_fab);
    }

    #[test]
    fn read_double_click_defaults_to_true_when_missing() {
        let view = read_ui_prefs_from_doc(&json!({ "ui": { "uiLanguage": "zh" } }));
        assert!(view.chat_open_on_double_click);
    }

    #[test]
    fn read_show_settings_fab_defaults_false_when_missing_or_non_bool() {
        // 缺失 → false
        let view = read_ui_prefs_from_doc(&json!({ "ui": { "uiLanguage": "zh" } }));
        assert!(!view.show_settings_fab, "缺失 showSettingsFab 默认 false");
        // 非布尔 → false
        let view2 = read_ui_prefs_from_doc(&json!({ "ui": { "showSettingsFab": 1 } }));
        assert!(!view2.show_settings_fab, "非布尔 showSettingsFab 默认 false");
        // 显式 true → true
        let view3 = read_ui_prefs_from_doc(&json!({ "ui": { "showSettingsFab": true } }));
        assert!(view3.show_settings_fab);
    }

    #[test]
    fn write_preserves_all_sibling_keys_and_ui_unknown_keys() {
        let tmp = TempDir::new("rmw-preserve");
        let path = tmp.path().join("config.json");
        let original = json!({
            "theme": "beige",
            "chat": { "petName": "Moe", "bubbleFontSize": 20 },
            "llm": { "baseUrl": "https://api.deepseek.com", "apiKey": "sk-test-only" },
            "pomodoro": { "workMinutes": 30, "breakMinutes": 6 },
            "externalModels": [{ "id": "r1", "path": "D:/models/肥牛" }],
            "importRoot": "D:/models",
            "ui": { "uiLanguage": "zh", "chatStartupHintDismissed": false, "futureKey": 42 },
            "unknownKey": { "nested": [1, 2, 3] },
        });
        fs::write(&path, serde_json::to_string_pretty(&original).unwrap()).expect("写入配置失败");

        assert!(
            apply_ui_prefs_at(&path, Some("en"), Some(true), Some(false), Some(true)),
            "合法 patch 应写入成功"
        );

        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["ui"]["uiLanguage"], "en");
        assert_eq!(doc["ui"]["chatStartupHintDismissed"], true);
        assert_eq!(doc["ui"]["chatOpenOnDoubleClick"], false);
        assert_eq!(doc["ui"]["showSettingsFab"], true);
        assert_eq!(doc["ui"]["futureKey"], 42, "ui 节内未知键必须保留");
        for key in [
            "theme",
            "chat",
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
    fn write_show_settings_fab_preserves_unknown_keys() {
        let tmp = TempDir::new("rmw-showfab");
        let path = tmp.path().join("config.json");
        let original = json!({
            "theme": "dark",
            "ui": { "uiLanguage": "zh", "showSettingsFab": false, "futureKey": 7 },
            "unknownTop": [1, 2, 3],
        });
        fs::write(&path, serde_json::to_string_pretty(&original).unwrap()).expect("写入配置失败");

        // 仅切换 showSettingsFab，其余（含 ui 内未知键 / 顶层未知键）保持不变
        assert!(apply_ui_prefs_at(&path, None, None, None, Some(true)));

        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["ui"]["showSettingsFab"], true);
        assert_eq!(doc["ui"]["uiLanguage"], "zh", "未传入字段保持原值");
        assert_eq!(doc["ui"]["futureKey"], 7, "ui 内未知键保留");
        assert_eq!(doc.get("theme"), original.get("theme"), "顶层键保留");
        assert_eq!(doc.get("unknownTop"), original.get("unknownTop"), "顶层未知键保留");
        // 落盘后 read 回应为 true（set_ui_prefs → apply_ui_prefs_at → read_ui_prefs_from_doc）
        assert!(
            read_ui_prefs_from_doc(&doc).show_settings_fab,
            "落盘 showSettingsFab=true 应读回 true"
        );
    }

    #[test]
    fn ui_prefs_view_serializes_show_settings_fab_camel_case() {
        // 关键回归：序列化字段名必须为复数 showSettingsFab（不是单数 showSettingFab）。
        // 该断言防止 T12R4 发现的「后端 showSettingFab / 前端 showSettingsFab」命名不一致缺陷复发。
        let on = read_ui_prefs_from_doc(&json!({ "ui": { "showSettingsFab": true } }));
        let v = serde_json::to_value(&on).expect("序列化失败");
        assert_eq!(
            v["showSettingsFab"], true,
            "序列化键必须为 showSettingsFab（复数）"
        );
        assert!(
            v.get("showSettingFab").is_none(),
            "不得出现单数 showSettingFab"
        );
        assert!(
            v.get("show_settings_fab").is_none(),
            "不得出现 snake_case 键"
        );
        assert!(on.show_settings_fab);

        // 默认 false 也要以复数键出现
        let off = UiPrefsView::default();
        let v2 = serde_json::to_value(&off).expect("序列化失败");
        assert_eq!(
            v2["showSettingsFab"], false,
            "默认序列化为 showSettingsFab=false"
        );
        assert!(!off.show_settings_fab);
    }

    #[test]
    fn write_partial_patch_keeps_other_field() {
        let tmp = TempDir::new("rmw-partial");
        let path = tmp.path().join("config.json");
        fs::write(&path, r#"{"ui":{"uiLanguage":"en","chatStartupHintDismissed":false}}"#)
            .expect("写入配置失败");

        assert!(apply_ui_prefs_at(&path, None, Some(true), None, None));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["ui"]["uiLanguage"], "en", "未传入语言必须保持原值");
        assert_eq!(doc["ui"]["chatStartupHintDismissed"], true);
        // 原文件缺失该键 → 写入时补默认 true
        assert_eq!(doc["ui"]["chatOpenOnDoubleClick"], true);
        // 原文件缺失 showSettingsFab → 写入时补默认 false（T7A）
        assert_eq!(doc["ui"]["showSettingsFab"], false);

        assert!(apply_ui_prefs_at(&path, Some("zh"), None, Some(false), None));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(doc["ui"]["uiLanguage"], "zh");
        assert_eq!(doc["ui"]["chatStartupHintDismissed"], true);
        assert_eq!(doc["ui"]["chatOpenOnDoubleClick"], false);
        assert_eq!(doc["ui"]["showSettingsFab"], false);
    }

    #[test]
    fn write_creates_file_and_dirs_when_missing() {
        let tmp = TempDir::new("rmw-create");
        let path = tmp.path().join("nested").join("config.json");

        assert!(apply_ui_prefs_at(&path, Some("en"), Some(true), None, None));
        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析配置失败");
        assert_eq!(
            doc,
            json!({
                "ui": {
                    "uiLanguage": "en",
                    "chatStartupHintDismissed": true,
                    "chatOpenOnDoubleClick": true,
                    "showSettingsFab": false
                }
            })
        );
    }

    #[test]
    fn write_rejects_invalid_language_without_touching_file() {
        let tmp = TempDir::new("rmw-invalid");
        let path = tmp.path().join("config.json");
        let original = r#"{"ui":{"uiLanguage":"zh"},"keep":1}"#;
        fs::write(&path, original).expect("写入配置失败");

        for invalid in ["", "fr", "EN", "zh ", " en"] {
            assert!(
                !apply_ui_prefs_at(&path, Some(invalid), Some(true), Some(false), Some(true)),
                "非法语言 `{invalid}` 应返回 false"
            );
            assert_eq!(
                fs::read_to_string(&path).unwrap(),
                original,
                "非法语言 `{invalid}` 不得改写文件"
            );
        }
    }

    #[test]
    fn write_refuses_corrupted_or_non_object_config() {
        let tmp = TempDir::new("rmw-broken");
        let path = tmp.path().join("config.json");

        // 损坏 JSON：返回 false 且字节不变
        let broken = "{\"llm\":{\"apiKey\":\"sk-test-only\"},";
        fs::write(&path, broken).expect("写入配置失败");
        assert!(!apply_ui_prefs_at(&path, Some("en"), None, Some(true), None));
        assert_eq!(fs::read_to_string(&path).unwrap(), broken);

        // 顶层非对象：同样拒绝写入
        let array = "[1,2,3]";
        fs::write(&path, array).expect("写入配置失败");
        assert!(!apply_ui_prefs_at(&path, Some("zh"), Some(true), None, Some(true)));
        assert_eq!(fs::read_to_string(&path).unwrap(), array);
    }
}