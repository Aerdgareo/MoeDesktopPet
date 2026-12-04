//! 聊天记录导出（契约 `C-CHAT-EXPORT@1` 的 Tauri 侧实现）。
//!
//! # 分层职责
//! * 前端主窗负责从内存历史构建 txt / json / md 文本并脱敏；
//! * 本模块**只负责**：校验参数 → 弹系统保存对话框 → 写 UTF-8 文件 → 返回结果。
//!
//! # 安全约束
//! * 本模块不读取 `config.json.chat` / `llm`，不接触 API Key；
//! * 所有错误文本都是固定的脱敏文案，**不包含聊天正文、路径以外的敏感信息或 Key**；
//! * 用户取消保存对话框时**不创建任何文件**。

use std::fs;

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// 导出内容最大字节数（2MB）。
const MAX_EXPORT_BYTES: usize = 2 * 1024 * 1024;
/// 默认文件名（basename）最大 Unicode 字符数。
const MAX_FILE_NAME_CHARS: usize = 120;
/// 写文件失败的统一脱敏错误（契约要求：不含正文 / Key）。
const SAVE_FAILED_MESSAGE: &str = "保存聊天记录失败";

/// 导出结果（前端 `ChatExportResult`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    /// 是否完成（用户取消也算 `true`，只是 `canceled = true`）。
    pub ok: bool,
    /// 用户是否在保存对话框中取消。
    pub canceled: bool,
    /// 成功写盘时的绝对路径。
    pub path: Option<String>,
}

/// 校验并归一化导出格式（大小写不敏感，仅 `txt` / `json` / `md`）。
fn normalize_export_format(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "txt" => Ok("txt"),
        "json" => Ok("json"),
        "md" => Ok("md"),
        _ => Err("不支持的导出格式".to_string()),
    }
}

/// 校验导出内容：非空且不超过 2MB（按 UTF-8 字节计）。
fn validate_export_content(content: &str) -> Result<(), String> {
    if content.trim().is_empty() {
        return Err("导出内容为空".to_string());
    }
    if content.len() > MAX_EXPORT_BYTES {
        return Err("导出内容过大".to_string());
    }
    Ok(())
}

/// 按 Unicode 字符数截断字符串（不按字节，避免截断多字节字符）。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// 取路径最后一段（同时兼容 `\` 与 `/` 分隔符，不依赖当前平台）。
fn basename(raw: &str) -> &str {
    raw.rsplit(|c| c == '\\' || c == '/').next().unwrap_or(raw)
}

/// 清理文件名片段：移除 Windows 非法字符与控制字符，去除首尾空白 / 点。
fn sanitize_file_stem(raw: &str) -> String {
    let filtered: String = raw
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .filter(|c| !c.is_control())
        .collect();
    filtered
        .trim()
        .trim_matches('.')
        .trim()
        .to_string()
}

/// 构建导出文件名：
/// * 只取 `default_file_name` 的 basename；
/// * 清洗非法字符；空 → `MoeDesktopPet-chat`；
/// * 扩展名不匹配 `format` 时追加 `.format`；
/// * 总长度（含扩展名）≤120 Unicode 字符。
fn build_export_file_name(default_file_name: &str, format: &str) -> String {
    let mut name = sanitize_file_stem(basename(default_file_name));
    if name.is_empty() {
        name = "MoeDesktopPet-chat".to_string();
    }

    let ext = format!(".{format}");
    if !name.to_lowercase().ends_with(&ext) {
        name.push_str(&ext);
    }

    if name.chars().count() > MAX_FILE_NAME_CHARS {
        // 保留扩展名，截断其前的文件名部分。
        let stem_len = name.len().saturating_sub(ext.len());
        let stem = truncate_chars(&name[..stem_len], MAX_FILE_NAME_CHARS - ext.len());
        name = format!("{stem}{ext}");
    }
    name
}

/// 保存对话框的过滤器（显示名 + 扩展名）。
fn export_filter(format: &str) -> (&'static str, &'static [&'static str]) {
    match format {
        "json" => ("JSON 文件", &["json"][..]),
        "md" => ("Markdown 文件", &["md"][..]),
        _ => ("文本文件", &["txt"][..]),
    }
}

/// 导出聊天记录（前端 `invoke('save_chat_export', { content, format, defaultFileName })`）。
///
/// # 语义
/// * 参数非法 → `Err(具体可读错误)`，不弹对话框；
/// * 用户取消 → `Ok({ ok: true, canceled: true, path: null })`，不创建文件；
/// * 写入成功 → `Ok({ ok: true, canceled: false, path })`；
/// * 写入失败 → `Err("保存聊天记录失败")`（不含正文 / Key）。
#[tauri::command]
pub async fn save_chat_export(
    app: AppHandle,
    content: String,
    format: String,
    default_file_name: String,
) -> Result<ExportResult, String> {
    let format = normalize_export_format(&format)?;
    validate_export_content(&content)?;
    let file_name = build_export_file_name(&default_file_name, format);
    let (filter_name, extensions) = export_filter(format);

    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<ExportResult, String> {
        let picked = app_for_task
            .dialog()
            .file()
            .set_title("导出聊天记录")
            .add_filter(filter_name, extensions)
            .set_file_name(&file_name)
            // 阻塞式保存对话框：必须在 blocking 线程执行（插件文档明确禁止主线程调用）。
            .blocking_save_file();

        let Some(file_path) = picked else {
            return Ok(ExportResult {
                ok: true,
                canceled: true,
                path: None,
            });
        };

        let path = file_path.to_string();
        if let Some(parent) = std::path::Path::new(&path).parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                fs::create_dir_all(parent).map_err(|_| SAVE_FAILED_MESSAGE.to_string())?;
            }
        }
        fs::write(&path, content.as_bytes()).map_err(|_| SAVE_FAILED_MESSAGE.to_string())?;
        Ok(ExportResult {
            ok: true,
            canceled: false,
            path: Some(path),
        })
    })
    .await
    .map_err(|_| SAVE_FAILED_MESSAGE.to_string())?
}

// ---------------------------------------------------------------------------
// 单元测试：仅覆盖纯函数（不弹对话框、不写用户文件）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_only_accepts_whitelist_case_insensitively() {
        assert_eq!(normalize_export_format("txt").unwrap(), "txt");
        assert_eq!(normalize_export_format(" JSON ").unwrap(), "json");
        assert_eq!(normalize_export_format("Md").unwrap(), "md");
        for bad in ["", "html", "markdown", "docx"] {
            assert!(
                normalize_export_format(bad).is_err(),
                "非法格式 `{bad}` 必须报错"
            );
        }
    }

    #[test]
    fn content_must_be_non_empty_and_within_limit() {
        assert!(validate_export_content("hello").is_ok());
        assert!(validate_export_content("   ").is_err());

        let max = "a".repeat(MAX_EXPORT_BYTES);
        assert!(validate_export_content(&max).is_ok(), "正好 2MB 应允许");
        let over = "a".repeat(MAX_EXPORT_BYTES + 1);
        assert!(validate_export_content(&over).is_err(), "超过 2MB 应拒绝");
    }

    #[test]
    fn file_name_takes_basename_and_appends_extension() {
        assert_eq!(build_export_file_name("chat", "txt"), "chat.txt");
        assert_eq!(
            build_export_file_name("C:\\logs\\chat.json", "json"),
            "chat.json"
        );
        assert_eq!(
            build_export_file_name("D:/logs/chat.md", "md"),
            "chat.md"
        );
        // 扩展名不匹配 → 追加（不删除原文件名部分）
        assert_eq!(build_export_file_name("chat.json", "txt"), "chat.json.txt");
    }

    #[test]
    fn file_name_sanitizes_invalid_chars_and_falls_back() {
        assert_eq!(build_export_file_name("a<b>c:d?e|f", "txt"), "abcdef.txt");
        assert_eq!(build_export_file_name("", "json"), "MoeDesktopPet-chat.json");
        assert_eq!(
            build_export_file_name("   ", "md"),
            "MoeDesktopPet-chat.md"
        );
        assert_eq!(
            build_export_file_name("folder/", "txt"),
            "MoeDesktopPet-chat.txt",
            "仅目录分隔符时回退默认名"
        );
    }

    #[test]
    fn file_name_is_capped_at_120_chars_keeping_extension() {
        let long = "a".repeat(300);
        let name = build_export_file_name(&long, "json");
        assert_eq!(name.chars().count(), MAX_FILE_NAME_CHARS);
        assert!(name.ends_with(".json"), "截断后仍须保留扩展名");
        assert!(name.starts_with('a'));
    }

    #[test]
    fn result_serializes_to_camel_case_fields() {
        let value = serde_json::to_value(ExportResult {
            ok: true,
            canceled: false,
            path: Some("D:/tmp/chat.txt".to_string()),
        })
        .expect("序列化 ExportResult 失败");
        assert_eq!(value["ok"], serde_json::json!(true));
        assert_eq!(value["canceled"], serde_json::json!(false));
        assert_eq!(value["path"], serde_json::json!("D:/tmp/chat.txt"));
    }
}