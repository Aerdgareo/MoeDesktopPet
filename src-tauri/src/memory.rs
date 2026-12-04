//! AI 记忆本地存储（契约 `C-MEMORY@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! 1. 在应用配置目录维护独立文件 `memory.json`（与 `config.json` 同目录，互不影响）；
//! 2. 提供七个命令：读取状态、设置开关/条数、追加消息、删除单条、清空历史、
//!    设置长期摘要、清空全部；
//! 3. 追加历史时按 `200` 条上限从最旧淘汰（FIFO）。
//!
//! # 安全与可靠性约束
//! * **原子写**：先写同目录临时文件，再用 `rename` 替换目标文件；
//! * **严格损坏拒绝**：`memory.json` 存在但无法解析 / 顶层非对象时，读取回退默认视图，
//!   所有写命令返回 `false` 且**不覆盖**损坏文件；
//! * 读取永远不出错（缺失 -> 默认：`enabled=true / historyLimit=20 / 空历史 / 空摘要`）；
//! * 日志 / 错误文本**不包含**记忆正文与摘要，仅包含通用状态文本；
//! * 不写入 `config.json`、不写 `localStorage`（浏览器侧由 bridge 负责不落盘）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tauri::{AppHandle, Manager};

// ---------------------------------------------------------------------------
// 契约常量
// ---------------------------------------------------------------------------

/// 记忆文件版本（固定 `1`）。
const MEMORY_VERSION: i64 = 1;
/// 默认上下文历史条数上限。
const DEFAULT_HISTORY_LIMIT: i64 = 20;
/// 历史条数下限。
const MIN_HISTORY_LIMIT: i64 = 0;
/// 历史条数上限。
const MAX_HISTORY_LIMIT: i64 = 50;
/// 持久化历史最多保留条数（超出从最旧淘汰）。
const MAX_HISTORY_ITEMS: usize = 200;
/// 长期摘要最大 Unicode 字符数。
const MAX_SUMMARY_CHARS: usize = 8000;
/// 单条记忆内容最大 Unicode 字符数。
const MAX_ITEM_CONTENT_CHARS: usize = 4000;
/// 记忆文件名（与 `config.json` 同目录）。
const MEMORY_FILE_NAME: &str = "memory.json";

// ---------------------------------------------------------------------------
// 数据结构（与 `C-MEMORY@1` 类型定义逐字一致）
// ---------------------------------------------------------------------------

/// 单条记忆（前端视图，camelCase）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryItemView {
    pub id: String,
    pub role: String,
    pub content: String,
    pub created_at_ms: i64,
}

/// 记忆整体状态（前端视图，camelCase）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStateView {
    pub enabled: bool,
    pub history_limit: i64,
    pub history: Vec<MemoryItemView>,
    pub summary: String,
}

impl Default for MemoryStateView {
    fn default() -> Self {
        Self {
            enabled: true,
            history_limit: DEFAULT_HISTORY_LIMIT,
            history: Vec::new(),
            summary: String::new(),
        }
    }
}

/// 追加记忆的输入项（前端只传 role / content）。
#[derive(Debug, Clone, Deserialize)]
pub struct MemoryItemInput {
    pub role: String,
    pub content: String,
}

// ---------------------------------------------------------------------------
// 归一化纯函数
// ---------------------------------------------------------------------------

/// 按 Unicode 字符数截断字符串（不按字节，避免截断多字节字符）。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// `historyLimit` 归一化：缺失 / 非法 -> `20`；钳制 `0..50`。
fn normalize_history_limit(raw: Option<i64>) -> i64 {
    raw.unwrap_or(DEFAULT_HISTORY_LIMIT)
        .clamp(MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT)
}

/// `summary` 归一化：保留换行；≤8000 字符；空允许（不做 trim）。
fn normalize_summary(raw: &str) -> String {
    truncate_chars(raw, MAX_SUMMARY_CHARS)
}

/// 角色白名单：仅 `user` / `assistant`（trim 后精确匹配）；其它返回 `None`。
fn normalize_role(role: &str) -> Option<&'static str> {
    match role.trim() {
        "user" => Some("user"),
        "assistant" => Some("assistant"),
        _ => None,
    }
}

/// 单条内容归一化：≤4000 字符（保留换行）。
fn normalize_item_content(content: &str) -> String {
    truncate_chars(content, MAX_ITEM_CONTENT_CHARS)
}

/// 历史条目 FIFO 裁剪：最多 200 条，超出从最旧（头部）淘汰。
fn trim_history(history: &mut Vec<MemoryItemView>) {
    if history.len() > MAX_HISTORY_ITEMS {
        let drop_count = history.len() - MAX_HISTORY_ITEMS;
        history.drain(0..drop_count);
    }
}

/// 当前 epoch 毫秒（`i64`；系统时间异常时回退 0）。
fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 读取：缺失 -> 默认；损坏 -> Corrupt（写命令据此拒绝覆盖）
// ---------------------------------------------------------------------------

/// 记忆文件读取结果。
enum MemoryLoad {
    /// 文件缺失或合法：返回归一化后的状态。
    Ok(MemoryStateView),
    /// 文件存在但损坏 / 顶层非对象 / 读取失败：调用方必须放弃写入。
    Corrupt,
}

/// 从单条 JSON 解析记忆项；角色非法 / 内容为空 -> `None`。
fn item_from_json(value: &JsonValue, index: usize) -> Option<MemoryItemView> {
    let role = normalize_role(
        value
            .get("role")
            .and_then(JsonValue::as_str)
            .unwrap_or_default(),
    )?;
    let content = normalize_item_content(
        value
            .get("content")
            .and_then(JsonValue::as_str)
            .unwrap_or_default(),
    );
    if content.trim().is_empty() {
        return None;
    }
    let created_at_ms = value
        .get("createdAtMs")
        .and_then(JsonValue::as_i64)
        .unwrap_or(0);
    let id = value
        .get("id")
        .and_then(JsonValue::as_str)
        .unwrap_or_default()
        .trim();
    let id = if id.is_empty() {
        // 兜底 id：毫秒 + 原数组下标，保证稳定且不重复。
        format!("{created_at_ms}-{index}")
    } else {
        id.to_string()
    };
    Some(MemoryItemView {
        id,
        role: role.to_string(),
        content,
        created_at_ms,
    })
}

/// 从整份 JSON 文档解析并归一化记忆状态。
fn state_from_doc(doc: &JsonValue) -> MemoryStateView {
    let enabled = doc
        .get("enabled")
        .and_then(JsonValue::as_bool)
        .unwrap_or(true);
    let history_limit = normalize_history_limit(
        doc.get("historyLimit")
            .and_then(JsonValue::as_i64),
    );
    let summary = normalize_summary(
        doc.get("summary")
            .and_then(JsonValue::as_str)
            .unwrap_or_default(),
    );
    let mut history: Vec<MemoryItemView> = doc
        .get("history")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .enumerate()
                .filter_map(|(index, value)| item_from_json(value, index))
                .collect()
        })
        .unwrap_or_default();
    trim_history(&mut history);
    MemoryStateView {
        enabled,
        history_limit,
        history,
        summary,
    }
}

/// 读取 `memory.json`：
///
/// * 文件缺失 -> 默认状态；
/// * 文件存在且为对象 -> 归一化状态；
/// * 损坏 / 顶层非对象 / 读取失败 -> [`MemoryLoad::Corrupt`]。
fn read_memory_file(path: &Path) -> MemoryLoad {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<JsonValue>(&raw) {
            Ok(value) if value.is_object() => MemoryLoad::Ok(state_from_doc(&value)),
            _ => MemoryLoad::Corrupt,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            MemoryLoad::Ok(MemoryStateView::default())
        }
        Err(_) => MemoryLoad::Corrupt,
    }
}

// ---------------------------------------------------------------------------
// 写入：临时文件 + rename 原子替换
// ---------------------------------------------------------------------------

/// 状态 -> 持久化 JSON 文档（固定写入 `version: 1`，字段 camelCase）。
fn state_to_doc(state: &MemoryStateView) -> JsonValue {
    serde_json::json!({
        "version": MEMORY_VERSION,
        "enabled": state.enabled,
        "historyLimit": state.history_limit,
        "summary": state.summary,
        "history": state.history,
    })
}

/// 原子写 `memory.json`：同目录临时文件 + `rename` 替换目标文件。
///
/// `rename` 在 Windows 使用 `MoveFileEx(MOVEFILE_REPLACE_EXISTING)`，可覆盖已存在文件；
/// 任何失败都会清理临时文件并返回通用错误（不含正文 / 摘要）。
fn write_memory_atomic(path: &Path, state: &MemoryStateView) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|_| "创建记忆目录失败".to_string())?;
        }
    }
    let text = serde_json::to_string_pretty(&state_to_doc(state))
        .map_err(|_| "序列化记忆文件失败".to_string())?;

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::SeqCst);
    let tmp = path.with_file_name(format!(
        ".{MEMORY_FILE_NAME}.tmp-{}-{seq}",
        std::process::id()
    ));

    fs::write(&tmp, text).map_err(|_| "写入记忆临时文件失败".to_string())?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(_) => {
            // 替换失败：清理临时文件，保持原文件不变。
            let _ = fs::remove_file(&tmp);
            Err("替换记忆文件失败".to_string())
        }
    }
}

/// 严格 RMW 包装：先读（损坏 -> 拒绝），再修改，最后原子写。
///
/// 返回 `true` 仅当「读取合法 + 修改器接受 + 写盘成功」。
fn apply_memory_update_at<F>(path: &Path, mutate: F) -> bool
where
    F: FnOnce(&mut MemoryStateView) -> bool,
{
    let mut state = match read_memory_file(path) {
        MemoryLoad::Ok(state) => state,
        MemoryLoad::Corrupt => return false,
    };
    if !mutate(&mut state) {
        return false;
    }
    write_memory_atomic(path, &state).is_ok()
}

/// 记忆 id 的进程内序号基数（进程 id + 纳秒混合，降低重启后撞号概率）。
fn id_sequence_seed() -> u64 {
    static SEED: OnceLock<u64> = OnceLock::new();
    *SEED.get_or_init(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        ((std::process::id() as u64) << 32) ^ nanos
    })
}

/// 生成唯一记忆 id：`${createdAtMs}-${seq}`；与既有 id 冲突时递增 `seq` 兜底。
fn generate_memory_id(existing: &HashSet<String>, now_ms: i64) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut seq = id_sequence_seed().wrapping_add(COUNTER.fetch_add(1, Ordering::SeqCst));
    loop {
        let candidate = format!("{now_ms}-{seq}");
        if !existing.contains(&candidate) {
            return candidate;
        }
        seq = seq.wrapping_add(1);
    }
}

// ---------------------------------------------------------------------------
// 文件级操作（命令与单测共用）
// ---------------------------------------------------------------------------

/// 追加若干条记忆；过滤非法角色 / 空内容，追加后 FIFO 裁剪到 200 条。
///
/// 至少 1 条有效且写盘成功 -> `true`；空数组 / 全部非法 -> `false`（不写）。
fn append_items_at(path: &Path, items: Vec<MemoryItemInput>) -> bool {
    let normalized: Vec<(String, String)> = items
        .into_iter()
        .filter_map(|item| {
            let role = normalize_role(&item.role)?;
            let content = normalize_item_content(&item.content);
            if content.trim().is_empty() {
                return None;
            }
            Some((role.to_string(), content))
        })
        .collect();
    if normalized.is_empty() {
        return false;
    }

    apply_memory_update_at(path, |state| {
        let now_ms = now_millis();
        let mut existing: HashSet<String> =
            state.history.iter().map(|item| item.id.clone()).collect();
        for (role, content) in normalized {
            let id = generate_memory_id(&existing, now_ms);
            existing.insert(id.clone());
            state.history.push(MemoryItemView {
                id,
                role,
                content,
                created_at_ms: now_ms,
            });
        }
        trim_history(&mut state.history);
        true
    })
}

/// 删除指定 id 的单条记忆：找不到 -> `false` 且不写。
fn delete_item_at(path: &Path, id: &str) -> bool {
    let target = id.trim();
    if target.is_empty() {
        return false;
    }
    apply_memory_update_at(path, |state| {
        let Some(index) = state.history.iter().position(|item| item.id == target) else {
            return false;
        };
        state.history.remove(index);
        true
    })
}

/// 清空历史（保留 enabled / historyLimit / summary）。
fn clear_history_at(path: &Path) -> bool {
    apply_memory_update_at(path, |state| {
        state.history.clear();
        true
    })
}

/// 设置长期摘要（归一化后写入；空字符串 = 清空摘要）。
fn set_summary_at(path: &Path, summary: &str) -> bool {
    let next = normalize_summary(summary);
    apply_memory_update_at(path, |state| {
        state.summary = next;
        true
    })
}

/// 设置开关 / 历史条数上限（仅 `Some` 字段参与；无有效字段 -> `false`）。
fn set_settings_at(path: &Path, enabled: Option<bool>, history_limit: Option<i64>) -> bool {
    if enabled.is_none() && history_limit.is_none() {
        return false;
    }
    apply_memory_update_at(path, |state| {
        if let Some(value) = enabled {
            state.enabled = value;
        }
        if let Some(value) = history_limit {
            state.history_limit = normalize_history_limit(Some(value));
        }
        true
    })
}

/// 清空全部记忆（历史 + 摘要，保留 enabled / historyLimit）。
fn clear_all_at(path: &Path) -> bool {
    apply_memory_update_at(path, |state| {
        state.history.clear();
        state.summary.clear();
        true
    })
}

// ---------------------------------------------------------------------------
// IPC 命令（C-MEMORY@1）
// ---------------------------------------------------------------------------

/// `memory.json` 的绝对路径（应用配置目录，与 `config.json` 同目录）。
fn memory_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("解析记忆目录失败: {e}"))?;
    Ok(dir.join(MEMORY_FILE_NAME))
}

/// 读取记忆状态（前端 `invoke('get_memory_state')`）。
///
/// 缺失 / 损坏 -> 默认视图；**永不写盘**。
#[tauri::command]
pub fn get_memory_state(app: AppHandle) -> MemoryStateView {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return MemoryStateView::default(),
    };
    match read_memory_file(&path) {
        MemoryLoad::Ok(state) => state,
        MemoryLoad::Corrupt => MemoryStateView::default(),
    }
}

/// 更新记忆开关 / 历史条数（前端 `invoke('set_memory_settings', { enabled?, historyLimit? })`）。
#[tauri::command]
pub fn set_memory_settings(
    app: AppHandle,
    enabled: Option<bool>,
    history_limit: Option<i64>,
) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    set_settings_at(&path, enabled, history_limit)
}

/// 追加记忆条目（前端 `invoke('append_memory_items', { items })`）。
#[tauri::command]
pub fn append_memory_items(app: AppHandle, items: Vec<MemoryItemInput>) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    append_items_at(&path, items)
}

/// 删除单条记忆（前端 `invoke('delete_memory_item', { id })`）。
#[tauri::command]
pub fn delete_memory_item(app: AppHandle, id: String) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    delete_item_at(&path, &id)
}

/// 清空对话历史（前端 `invoke('clear_memory_history')`）。
#[tauri::command]
pub fn clear_memory_history(app: AppHandle) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    clear_history_at(&path)
}

/// 设置长期摘要（前端 `invoke('set_memory_summary', { summary })`）。
#[tauri::command]
pub fn set_memory_summary(app: AppHandle, summary: String) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    set_summary_at(&path, &summary)
}

/// 清空全部记忆（历史 + 摘要；前端 `invoke('clear_all_memory')`）。
#[tauri::command]
pub fn clear_all_memory(app: AppHandle) -> bool {
    let path = match memory_path(&app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    clear_all_at(&path)
}

// ---------------------------------------------------------------------------
// 单元测试：纯函数 + 文件级操作（不触碰 Tauri 运行时）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;

    /// 每个测试独占一个临时目录；Drop 时递归清理。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let mut path = std::env::temp_dir();
            path.push(format!(
                "desktop-pet-memory-ut-{tag}-{}-{n}-{stamp}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("创建临时测试目录失败");
            TempDir(path)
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

    fn item_input(role: &str, content: &str) -> MemoryItemInput {
        MemoryItemInput {
            role: role.to_string(),
            content: content.to_string(),
        }
    }

    fn read_state(path: &Path) -> MemoryStateView {
        match read_memory_file(path) {
            MemoryLoad::Ok(state) => state,
            MemoryLoad::Corrupt => panic!("期望合法记忆文件"),
        }
    }

    // ---- 归一化 ----

    #[test]
    fn history_limit_normalizes_and_clamps() {
        assert_eq!(normalize_history_limit(None), DEFAULT_HISTORY_LIMIT);
        assert_eq!(normalize_history_limit(Some(-5)), MIN_HISTORY_LIMIT);
        assert_eq!(normalize_history_limit(Some(0)), 0);
        assert_eq!(normalize_history_limit(Some(20)), 20);
        assert_eq!(normalize_history_limit(Some(51)), MAX_HISTORY_LIMIT);
        assert_eq!(normalize_history_limit(Some(9999)), MAX_HISTORY_LIMIT);
    }

    #[test]
    fn summary_truncates_but_keeps_newlines() {
        let raw = "第一行\n第二行";
        assert_eq!(normalize_summary(raw), raw);
        let long: String = "x".repeat(MAX_SUMMARY_CHARS + 20);
        assert_eq!(normalize_summary(&long).chars().count(), MAX_SUMMARY_CHARS);
    }

    #[test]
    fn role_whitelist_and_content_truncation() {
        assert_eq!(normalize_role("user"), Some("user"));
        assert_eq!(normalize_role(" assistant "), Some("assistant"));
        assert_eq!(normalize_role("system"), None);
        assert_eq!(normalize_role(""), None);

        let long: String = "字".repeat(MAX_ITEM_CONTENT_CHARS + 10);
        assert_eq!(
            normalize_item_content(&long).chars().count(),
            MAX_ITEM_CONTENT_CHARS
        );
    }

    // ---- 读取 ----

    #[test]
    fn read_missing_returns_default() {
        let tmp = TempDir::new("missing");
        let state = read_state(&tmp.path().join("memory.json"));
        assert_eq!(state, MemoryStateView::default());
    }

    #[test]
    fn read_corrupt_or_non_object_is_corrupt() {
        let tmp = TempDir::new("corrupt-read");
        let path = tmp.path().join("memory.json");

        fs::write(&path, "{\"enabled\": true,").expect("写入失败");
        assert!(matches!(read_memory_file(&path), MemoryLoad::Corrupt));

        fs::write(&path, "[1,2,3]").expect("写入失败");
        assert!(matches!(read_memory_file(&path), MemoryLoad::Corrupt));
    }

    #[test]
    fn state_from_doc_filters_and_normalizes() {
        let doc = json!({
            "version": 1,
            "enabled": "yes",
            "historyLimit": 999,
            "summary": "摘要\n第二行",
            "history": [
                { "id": "", "role": "user", "content": "你好", "createdAtMs": 1000 },
                { "id": "keep", "role": "system", "content": "非法角色", "createdAtMs": 1001 },
                { "id": "empty", "role": "assistant", "content": "   ", "createdAtMs": 1002 },
                { "id": "a2", "role": "assistant", "content": "在的", "createdAtMs": 1003 }
            ]
        });
        let state = state_from_doc(&doc);
        assert!(state.enabled, "非布尔 enabled 应回退 true");
        assert_eq!(state.history_limit, MAX_HISTORY_LIMIT);
        assert_eq!(state.summary, "摘要\n第二行");
        assert_eq!(state.history.len(), 2);
        // 空 id 用 createdAtMs + 原下标兜底
        assert_eq!(state.history[0].id, "1000-0");
        assert_eq!(state.history[0].role, "user");
        assert_eq!(state.history[1].id, "a2");
    }

    #[test]
    fn history_is_trimmed_to_max_from_oldest() {
        let items: Vec<JsonValue> = (0..(MAX_HISTORY_ITEMS + 5))
            .map(|index| {
                json!({
                    "id": format!("id-{index}"),
                    "role": "user",
                    "content": format!("内容 {index}"),
                    "createdAtMs": index as i64
                })
            })
            .collect();
        let state = state_from_doc(&json!({ "history": items }));
        assert_eq!(state.history.len(), MAX_HISTORY_ITEMS);
        assert_eq!(state.history.first().unwrap().id, "id-5");
        assert_eq!(
            state.history.last().unwrap().id,
            format!("id-{}", MAX_HISTORY_ITEMS + 4)
        );
    }

    // ---- 原子写 ----

    #[test]
    fn atomic_write_creates_file_with_version_and_no_temp_leftover() {
        let tmp = TempDir::new("atomic-write");
        let path = tmp.path().join("nested").join("memory.json");
        assert!(write_memory_atomic(&path, &MemoryStateView::default()).is_ok());

        let doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).expect("解析失败");
        assert_eq!(doc["version"], MEMORY_VERSION);
        assert_eq!(doc["enabled"], true);
        assert_eq!(doc["historyLimit"], DEFAULT_HISTORY_LIMIT);
        assert_eq!(doc["summary"], "");
        assert_eq!(doc["history"], json!([]));

        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains("tmp"))
            .collect();
        assert!(leftovers.is_empty(), "原子写后不应残留临时文件");
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let tmp = TempDir::new("atomic-replace");
        let path = tmp.path().join("memory.json");
        fs::write(&path, "{\"version\":1,\"summary\":\"旧摘要\"}").expect("写入失败");

        let mut state = MemoryStateView::default();
        state.summary = "新摘要".to_string();
        assert!(write_memory_atomic(&path, &state).is_ok());

        assert_eq!(read_state(&path).summary, "新摘要");
    }

    // ---- 追加 / 删除 / 清空 ----

    #[test]
    fn append_filters_invalid_items_and_returns_false_when_none_valid() {
        let tmp = TempDir::new("append-filter");
        let path = tmp.path().join("memory.json");

        assert!(!append_items_at(&path, Vec::new()));
        assert!(!append_items_at(
            &path,
            vec![item_input("system", "非法"), item_input("user", "   ")]
        ));
        assert!(!path.exists(), "全部非法时不应写文件");

        assert!(append_items_at(
            &path,
            vec![item_input("user", "你好"), item_input("assistant", "在的")]
        ));
        let state = read_state(&path);
        assert_eq!(state.history.len(), 2);
        assert_eq!(state.history[0].content, "你好");
        assert_eq!(state.history[1].role, "assistant");
        // id 唯一
        assert_ne!(state.history[0].id, state.history[1].id);
    }

    #[test]
    fn append_trims_to_200_keeping_newest() {
        let tmp = TempDir::new("append-trim");
        let path = tmp.path().join("memory.json");
        let items: Vec<MemoryItemInput> = (0..(MAX_HISTORY_ITEMS + 3))
            .map(|index| item_input("user", &format!("内容 {index}")))
            .collect();
        assert!(append_items_at(&path, items));

        let state = read_state(&path);
        assert_eq!(state.history.len(), MAX_HISTORY_ITEMS);
        // 最旧的 3 条被淘汰
        assert_eq!(state.history.first().unwrap().content, "内容 3");
        assert_eq!(
            state.history.last().unwrap().content,
            format!("内容 {}", MAX_HISTORY_ITEMS + 2)
        );
    }

    #[test]
    fn delete_item_removes_match_and_reports_missing() {
        let tmp = TempDir::new("delete-item");
        let path = tmp.path().join("memory.json");
        assert!(append_items_at(&path, vec![item_input("user", "留下")]));
        let state = read_state(&path);
        let id = state.history[0].id.clone();

        assert!(!delete_item_at(&path, "不存在的 id"));
        assert!(!delete_item_at(&path, "   "));
        assert_eq!(read_state(&path).history.len(), 1, "未命中不得改写");

        assert!(delete_item_at(&path, &id));
        assert!(read_state(&path).history.is_empty());
    }

    #[test]
    fn clear_history_keeps_settings_and_summary() {
        let tmp = TempDir::new("clear-history");
        let path = tmp.path().join("memory.json");
        assert!(set_settings_at(&path, Some(false), Some(7)));
        assert!(set_summary_at(&path, "长期摘要"));
        assert!(append_items_at(&path, vec![item_input("user", "聊天")]));

        assert!(clear_history_at(&path));
        let state = read_state(&path);
        assert!(state.history.is_empty());
        assert!(!state.enabled);
        assert_eq!(state.history_limit, 7);
        assert_eq!(state.summary, "长期摘要");
    }

    #[test]
    fn clear_all_keeps_settings_but_removes_summary_and_history() {
        let tmp = TempDir::new("clear-all");
        let path = tmp.path().join("memory.json");
        assert!(set_settings_at(&path, None, Some(30)));
        assert!(set_summary_at(&path, "摘要"));
        assert!(append_items_at(&path, vec![item_input("assistant", "回复")]));

        assert!(clear_all_at(&path));
        let state = read_state(&path);
        assert!(state.history.is_empty());
        assert_eq!(state.summary, "");
        assert_eq!(state.history_limit, 30);
    }

    // ---- 设置 ----

    #[test]
    fn settings_without_any_field_returns_false() {
        let tmp = TempDir::new("settings-empty");
        let path = tmp.path().join("memory.json");
        assert!(!set_settings_at(&path, None, None));
        assert!(!path.exists());
    }

    #[test]
    fn settings_clamps_history_limit() {
        let tmp = TempDir::new("settings-clamp");
        let path = tmp.path().join("memory.json");
        assert!(set_settings_at(&path, Some(true), Some(999)));
        let state = read_state(&path);
        assert!(state.enabled);
        assert_eq!(state.history_limit, MAX_HISTORY_LIMIT);

        assert!(set_settings_at(&path, Some(false), Some(-1)));
        let state = read_state(&path);
        assert!(!state.enabled);
        assert_eq!(state.history_limit, MIN_HISTORY_LIMIT);
    }

    #[test]
    fn summary_can_be_cleared_with_empty_string() {
        let tmp = TempDir::new("summary-clear");
        let path = tmp.path().join("memory.json");
        assert!(set_summary_at(&path, "有内容"));
        assert_eq!(read_state(&path).summary, "有内容");

        assert!(set_summary_at(&path, ""));
        assert_eq!(read_state(&path).summary, "");
    }

    // ---- 损坏拒绝写 ----

    #[test]
    fn corrupt_file_rejects_all_writes_and_keeps_bytes() {
        let tmp = TempDir::new("corrupt-write");
        let path = tmp.path().join("memory.json");
        let broken = "{\"version\":1,\"history\":[{\"role\":\"user\"}]";
        fs::write(&path, broken).expect("写入失败");

        assert!(!append_items_at(&path, vec![item_input("user", "新内容")]));
        assert!(!delete_item_at(&path, "any-id"));
        assert!(!clear_history_at(&path));
        assert!(!set_summary_at(&path, "摘要"));
        assert!(!set_settings_at(&path, Some(false), None));
        assert!(!clear_all_at(&path));

        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            broken,
            "损坏文件必须保持字节不变"
        );
    }
}