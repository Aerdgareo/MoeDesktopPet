//! GitHub 最新 release 检查（契约 `C-UPDATE-CHECK@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! 请求 `Aerdgareo/MoeDesktopPet` 的最新 release，与当前运行版本做 semver 比较，
//! 返回三态结果（`update` / `latest` / `error`），供「关于」页展示。
//!
//! # 约束
//! * 只读公开 GitHub API；**不发送**任何用户 Key / 配置 / 遥测；
//! * 超时 8s；超时 / 网络错误 / 非 2xx / JSON 无法解析 -> `status = "error"`；
//! * **不下载、不安装、不写配置**；
//! * 错误文本一律脱敏为通用文案（不含响应体 / 内部错误细节）；
//! * 发布页 URL 固定为 `https://github.com/Aerdgareo/MoeDesktopPet/releases/latest`。

use std::cmp::Ordering;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value as JsonValue;
use tauri::AppHandle;

/// GitHub 最新 release API。
const RELEASE_API_URL: &str = "https://api.github.com/repos/Aerdgareo/MoeDesktopPet/releases/latest";
/// 固定发布页 URL（不做任何跳转参数拼接）。
pub const RELEASE_PAGE_URL: &str = "https://github.com/Aerdgareo/MoeDesktopPet/releases/latest";
/// 请求超时（8 秒）。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
/// `Accept` 头：GitHub 推荐的 JSON 媒体类型。
const ACCEPT_HEADER: &str = "application/vnd.github+json";
/// `User-Agent`：GitHub API 强制要求。
const USER_AGENT: &str = "MoeDesktopPet";
/// 脱敏后的网络失败文案。
const ERROR_NETWORK: &str = "网络失败";

/// 更新检查结果（双壳 / 桥一致；可选字段为 `None` 时不序列化）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    /// `update` | `latest` | `error`。
    pub status: String,
    /// 当前运行版本（如 `1.1.0`）。
    pub current_version: String,
    /// 解析出的最新版本号（去 `v`）；仅 `update` / `latest` 时存在。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// 固定发布页 URL。
    pub release_url: String,
    /// `status = "error"` 时的脱敏文本（非空）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// 纯函数：版本解析与三态决策
// ---------------------------------------------------------------------------

/// 解析版本号：去一个前导 `v`，要求 `major.minor.patch` 三段均为十进制数字。
fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let trimmed = text.trim();
    let body = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let mut parts = body.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    // 严格三段：多余段（如 `1.2.3.4`）视为无法解析。
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// semver 数字比较（仅 major.minor.patch）。
fn compare_versions(latest: (u64, u64, u64), current: (u64, u64, u64)) -> Ordering {
    latest.cmp(&current)
}

/// 去掉版本号前导 `v`（仅第一个，大小写敏感）。
fn strip_version_prefix(tag: &str) -> String {
    tag.trim()
        .strip_prefix('v')
        .unwrap_or_else(|| tag.trim())
        .to_string()
}

/// 构造错误结果（错误文本脱敏）。
fn error_result(current_version: &str) -> UpdateResult {
    UpdateResult {
        status: "error".to_string(),
        current_version: current_version.to_string(),
        latest_version: None,
        release_url: RELEASE_PAGE_URL.to_string(),
        error: Some(ERROR_NETWORK.to_string()),
    }
}

/// 根据当前版本与（可选的）最新 tag 构造三态结果。
///
/// * 当前版本或最新 tag 无法解析 -> `error`；
/// * 最新 > 当前 -> `update`（带 `latestVersion`）；
/// * 最新 <= 当前 -> `latest`（带 `latestVersion`）。
fn build_result(current_version: &str, latest_tag: Option<&str>) -> UpdateResult {
    let Some(current) = parse_version(current_version) else {
        return error_result(current_version);
    };
    let Some(tag) = latest_tag else {
        return error_result(current_version);
    };
    let Some(latest) = parse_version(tag) else {
        return error_result(current_version);
    };

    let latest_version = strip_version_prefix(tag);
    let status = if compare_versions(latest, current) == Ordering::Greater {
        "update"
    } else {
        "latest"
    };
    UpdateResult {
        status: status.to_string(),
        current_version: current_version.to_string(),
        latest_version: Some(latest_version),
        release_url: RELEASE_PAGE_URL.to_string(),
        error: None,
    }
}

/// 从 GitHub release JSON 中提取 `tag_name`（非空字符串）。
fn extract_tag_name(body: &str) -> Option<String> {
    let value: JsonValue = serde_json::from_str(body).ok()?;
    let tag = value.get("tag_name")?.as_str()?.trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

// ---------------------------------------------------------------------------
// 网络请求
// ---------------------------------------------------------------------------

/// 请求 GitHub 最新 release 的 `tag_name`；任何失败均返回通用错误。
async fn fetch_latest_tag() -> Result<String, ()> {
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|_| ())?;
    let response = client
        .get(RELEASE_API_URL)
        .header("Accept", ACCEPT_HEADER)
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    let body = response.text().await.map_err(|_| ())?;
    extract_tag_name(&body).ok_or(())
}

// ---------------------------------------------------------------------------
// IPC 命令（C-UPDATE-CHECK@1）
// ---------------------------------------------------------------------------

/// 检查最新 release（前端 `invoke('check_latest_release')`）。
///
/// 永不抛错：网络失败 / 超时 / 解析失败均返回 `status = "error"` 的脱敏结果。
#[tauri::command]
pub async fn check_latest_release(app: AppHandle) -> UpdateResult {
    let current_version = app.package_info().version.to_string();
    match fetch_latest_tag().await {
        Ok(tag) => build_result(&current_version, Some(&tag)),
        Err(()) => error_result(&current_version),
    }
}

// ---------------------------------------------------------------------------
// 单元测试：纯函数（不发起真实网络请求）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_version_accepts_semver_with_optional_v_prefix() {
        assert_eq!(parse_version("1.1.0"), Some((1, 1, 0)));
        assert_eq!(parse_version("v1.1.0"), Some((1, 1, 0)));
        assert_eq!(parse_version(" v2.10.3 "), Some((2, 10, 3)));
        assert_eq!(parse_version("v0.0.1"), Some((0, 0, 1)));
    }

    #[test]
    fn parse_version_rejects_invalid_or_incomplete() {
        for bad in ["", "v", "1", "1.2", "1.2.3.4", "v1.2.x", "vv1.2.3", "1.2.3-beta", "-1.2.3"] {
            assert_eq!(parse_version(bad), None, "非法版本 `{bad}` 应无法解析");
        }
    }

    #[test]
    fn compare_versions_orders_semver_numberically() {
        assert_eq!(compare_versions((1, 2, 0), (1, 1, 0)), Ordering::Greater);
        assert_eq!(compare_versions((1, 1, 0), (1, 1, 0)), Ordering::Equal);
        assert_eq!(compare_versions((1, 0, 9), (1, 1, 0)), Ordering::Less);
        // 数字比较而非字符串比较：10 > 9
        assert_eq!(compare_versions((1, 10, 0), (1, 9, 0)), Ordering::Greater);
    }

    #[test]
    fn build_result_reports_update_for_newer_version() {
        let result = build_result("1.1.0", Some("v1.2.0"));
        assert_eq!(result.status, "update");
        assert_eq!(result.current_version, "1.1.0");
        assert_eq!(result.latest_version.as_deref(), Some("1.2.0"));
        assert_eq!(result.release_url, RELEASE_PAGE_URL);
        assert!(result.error.is_none());
    }

    #[test]
    fn build_result_reports_latest_for_equal_or_older_version() {
        for tag in ["v1.1.0", "1.1.0", "v1.0.9", "v0.0.1"] {
            let result = build_result("1.1.0", Some(tag));
            assert_eq!(result.status, "latest", "tag `{tag}` 应判定为已是最新");
            assert_eq!(result.error, None);
        }
    }

    #[test]
    fn build_result_reports_sanitized_error_for_missing_or_invalid() {
        for tag in [None, Some("garbage"), Some(""), Some("v1.2")] {
            let result = build_result("1.1.0", tag);
            assert_eq!(result.status, "error", "tag `{tag:?}` 应判定为网络/解析失败");
            assert_eq!(result.latest_version, None);
            assert_eq!(result.error.as_deref(), Some(ERROR_NETWORK));
            assert_eq!(result.release_url, RELEASE_PAGE_URL);
        }

        // 当前版本非法同样 error
        let result = build_result("not-a-version", Some("v1.2.0"));
        assert_eq!(result.status, "error");
        assert_eq!(result.error.as_deref(), Some(ERROR_NETWORK));
    }

    #[test]
    fn extract_tag_name_reads_github_release_payload() {
        let body = r#"{"tag_name":"v1.2.3","name":"release"}"#;
        assert_eq!(extract_tag_name(body).as_deref(), Some("v1.2.3"));
        assert_eq!(extract_tag_name(r#"{"tag_name":"  "}"#), None);
        assert_eq!(extract_tag_name(r#"{"other":"v1.2.3"}"#), None);
        assert_eq!(extract_tag_name("not json"), None);
    }
}