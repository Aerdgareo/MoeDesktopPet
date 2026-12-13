//! GitHub 最新 release 检查（契约 `C-UPDATE-CHECK@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! 请求 `Aerdgareo/MoeDesktopPet` 的最新 release，与当前运行版本做 semver 比较，
//! 返回三态结果（`update` / `latest` / `error`），供「关于」页展示。
//!
//! # 版本发现通道
//! `https://api.github.com/.../releases/latest` 在部分网络环境下不可达，
//! 因此改为请求 `https://github.com/{owner}/{repo}/releases/latest`（可达），
//! **禁用自动重定向**，从 302 响应的 `Location` 头
//! （形如 `https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0`）
//! 中解析出 tag，去 `v` 前缀即最新版本号。
//!
//! # 约束
//! * 只读公开 GitHub 页面；**不发送**任何用户 Key / 配置 / 遥测；
//! * 超时 8s；超时 / 网络错误 / 非 3xx / 缺少 Location / 无法解析 -> `status = "error"`；
//! * **不下载、不安装、不写配置**；
//! * 错误文本一律脱敏为通用文案（不含响应体 / 内部错误细节）；
//! * 发布页 URL 固定为 `https://github.com/Aerdgareo/MoeDesktopPet/releases/latest`。

use std::cmp::Ordering;
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

/// 最新 release 发现入口：github.com 会 302 到 `/releases/tag/{tag}`。
const RELEASE_LATEST_URL: &str = "https://github.com/Aerdgareo/MoeDesktopPet/releases/latest";
/// 固定发布页 URL（不做任何跳转参数拼接）。
pub const RELEASE_PAGE_URL: &str = "https://github.com/Aerdgareo/MoeDesktopPet/releases/latest";
/// 请求超时（8 秒）。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
/// `User-Agent`：GitHub 要求带 UA 的客户端才稳定返回重定向。
const USER_AGENT: &str = "MoeDesktopPet";
/// 脱敏后的网络失败文案。
const ERROR_NETWORK: &str = "网络失败";
/// release tag 在 URL 路径中的固定片段。
const TAG_PATH_MARKER: &str = "/releases/tag/";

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
// 纯函数：重定向解析、版本解析与三态决策
// ---------------------------------------------------------------------------

/// 从重定向 `Location` 中解析 release tag（纯函数）。
///
/// 只认包含 `/releases/tag/` 的 URL（绝对或相对均可），
/// 取该片段之后、查询串 `?` / 片段 `#` 之前的部分，并去掉尾部 `/`。
/// 形如 `https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0`
/// -> `Some("v2.0.0")`；`.../releases/latest`（无 tag）-> `None`。
fn parse_tag_from_location(location: &str) -> Option<String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return None;
    }
    let after_marker = trimmed.split_once(TAG_PATH_MARKER)?.1;
    let tag = after_marker
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches('/');
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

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

// ---------------------------------------------------------------------------
// 网络请求
// ---------------------------------------------------------------------------

/// 请求 `releases/latest` 并从 302 `Location` 解析最新 tag；任何失败均返回 `Err`。
///
/// 不使用 `api.github.com`：该域在部分网络不可达；`github.com` 的
/// `/releases/latest` 会 302 到 `/releases/tag/{tag}`，其 `Location` 即最新 tag。
async fn fetch_latest_tag() -> Result<String, ()> {
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        // 关键：禁用自动重定向，保留 302 以便读取 Location 头。
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ())?;
    let response = client
        .get(RELEASE_LATEST_URL)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await
        .map_err(|_| ())?;
    // 只接受 3xx；200（无跳转，例如无 release）等一律视为失败。
    if !response.status().is_redirection() {
        return Err(());
    }
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .ok_or(())?;
    parse_tag_from_location(location).ok_or(())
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
    fn parse_tag_from_location_reads_redirect_target() {
        // GitHub 实际返回的 Location 形态（绝对 URL）。
        assert_eq!(
            parse_tag_from_location(
                "https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0"
            )
            .as_deref(),
            Some("v2.0.0")
        );
        // 尾部斜杠 / 查询串 / 片段均不影响提取。
        assert_eq!(
            parse_tag_from_location("https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0/")
                .as_deref(),
            Some("v2.0.0")
        );
        assert_eq!(
            parse_tag_from_location(
                "https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0?expanded=true"
            )
            .as_deref(),
            Some("v2.0.0")
        );
        // 相对 Location 亦可解析。
        assert_eq!(
            parse_tag_from_location("/Aerdgareo/MoeDesktopPet/releases/tag/1.1.0").as_deref(),
            Some("1.1.0")
        );
        // 前后空白被忽略。
        assert_eq!(
            parse_tag_from_location("  https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v1.2.3  ")
                .as_deref(),
            Some("v1.2.3")
        );
    }

    #[test]
    fn parse_tag_from_location_rejects_non_tag_locations() {
        // 未跳转到具体 tag（例如落到 /releases/latest 页面本身）。
        for bad in [
            "",
            "   ",
            "https://github.com/Aerdgareo/MoeDesktopPet/releases/latest",
            "https://github.com/Aerdgareo/MoeDesktopPet",
            "https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/",
            "https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/?x=1",
            "not a url",
        ] {
            assert_eq!(parse_tag_from_location(bad), None, "`{bad}` 应无法解析出 tag");
        }
    }

    #[test]
    fn build_result_uses_tag_parsed_from_redirect_location() {
        let location =
            "https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v1.2.0";
        let tag = parse_tag_from_location(location);
        let result = build_result("1.1.0", tag.as_deref());
        assert_eq!(result.status, "update");
        assert_eq!(result.latest_version.as_deref(), Some("1.2.0"));
        assert_eq!(result.release_url, RELEASE_PAGE_URL);
        assert!(result.error.is_none());
        // 仍未依赖 api.github.com。
        assert!(!RELEASE_PAGE_URL.contains("api.github.com"));
    }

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
}