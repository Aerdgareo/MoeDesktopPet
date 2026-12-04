//! 系统浏览器打开白名单链接（契约 `C-EXTERNAL-LINK@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! 仅允许打开 `https://github.com/Aerdgareo/MoeDesktopPet` 前缀下的 URL
//! （作者主页、`/releases/latest` 等子路径），用系统默认浏览器打开。
//!
//! # 约束
//! * 白名单之外的 URL 一律拒绝；
//! * 不打开应用内窗口、不修改任何配置；
//! * Windows 使用 `cmd /C start`（参数数组、不拼接 shell）并带 `CREATE_NO_WINDOW`，
//!   避免弹出黑色控制台窗口；失败返回 `false`。

/// 允许打开的 URL 前缀（含子路径）。
const ALLOWED_URL_PREFIX: &str = "https://github.com/Aerdgareo/MoeDesktopPet";
/// URL 最大字符数。
const MAX_URL_CHARS: usize = 2048;

/// 白名单校验（`C-EXTERNAL-LINK@1`）：
///
/// * 非空字符串、长度 ≤2048；
/// * 必须严格以 [`ALLOWED_URL_PREFIX`] 开头，且前缀之后为空或紧跟路径 / 查询 / 锚点分隔符，
///   防止 `.../DesktopPetWeb-evil` 这类前缀伪装；
/// * 拒绝控制字符与 Windows `cmd` 元字符（避免 `start` 参数被命令解释器二次解析）。
fn is_allowed_external_url(url: &str) -> bool {
    if url.is_empty() || url.chars().count() > MAX_URL_CHARS {
        return false;
    }
    if url.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '&' | '|' | '^' | '<' | '>' | '"' | '\'' | '%' | '!')
    }) {
        return false;
    }
    match url.strip_prefix(ALLOWED_URL_PREFIX) {
        Some(rest) => {
            rest.is_empty()
                || rest.starts_with('/')
                || rest.starts_with('?')
                || rest.starts_with('#')
        }
        None => false,
    }
}

/// Windows：`cmd /C start "" <url>`，使用参数数组 + `CREATE_NO_WINDOW`。
#[cfg(windows)]
fn launch_with_system(url: &str) -> bool {
    use std::os::windows::process::CommandExt;

    /// `CREATE_NO_WINDOW`：不创建控制台窗口。
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .is_ok()
}

/// macOS：`open <url>`。
#[cfg(target_os = "macos")]
fn launch_with_system(url: &str) -> bool {
    std::process::Command::new("open").arg(url).spawn().is_ok()
}

/// 其它平台（Linux 等）：`xdg-open <url>`。
#[cfg(all(not(windows), not(target_os = "macos")))]
fn launch_with_system(url: &str) -> bool {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .is_ok()
}

// ---------------------------------------------------------------------------
// IPC 命令（C-EXTERNAL-LINK@1）
// ---------------------------------------------------------------------------

/// 用系统默认浏览器打开白名单 URL（前端 `invoke('open_external_url', { url })`）。
///
/// 白名单校验失败 / 启动进程失败 -> `false`。
#[tauri::command]
pub fn open_external_url(url: String) -> bool {
    if !is_allowed_external_url(&url) {
        return false;
    }
    launch_with_system(&url)
}

// ---------------------------------------------------------------------------
// 单元测试：白名单纯函数
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_repository_root_and_known_subpaths() {
        assert!(is_allowed_external_url(
            "https://github.com/Aerdgareo/MoeDesktopPet"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/Aerdgareo/MoeDesktopPet/releases/latest"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/Aerdgareo/MoeDesktopPet/issues?q=bug"
        ));
        assert!(is_allowed_external_url(
            "https://github.com/Aerdgareo/MoeDesktopPet#readme"
        ));
    }

    #[test]
    fn rejects_other_hosts_protocols_and_prefix_disguises() {
        for bad in [
            "",
            "http://github.com/Aerdgareo/MoeDesktopPet",
            "https://evil.com/https://github.com/Aerdgareo/MoeDesktopPet",
            "https://github.com/Aerdgareo/MoeDesktopPet-evil",
            "https://github.com/Aerdgareo/MoeDesktopPet.evil.com",
            "https://github.com/Aerdgareo/other-repo",

            "HTTPS://github.com/Aerdgareo/MoeDesktopPet",
            " https://github.com/Aerdgareo/MoeDesktopPet",
        ] {
            assert!(!is_allowed_external_url(bad), "非法 URL `{bad}` 应被拒绝");
        }
    }

    #[test]
    fn rejects_control_chars_and_cmd_metacharacters() {
        for bad in [
            "https://github.com/Aerdgareo/MoeDesktopPet\n",
            "https://github.com/Aerdgareo/MoeDesktopPet?x=1&calc",
            "https://github.com/Aerdgareo/MoeDesktopPet?x=1|calc",
            "https://github.com/Aerdgareo/MoeDesktopPet?x=%PATH%",
            "https://github.com/Aerdgareo/MoeDesktopPet?a=1>b",
        ] {
            assert!(!is_allowed_external_url(bad), "危险 URL `{bad}` 应被拒绝");
        }
    }

    #[test]
    fn rejects_overlong_urls() {
        let long = format!(
            "https://github.com/Aerdgareo/MoeDesktopPet/{}",
            "a".repeat(MAX_URL_CHARS)
        );
        assert!(long.chars().count() > MAX_URL_CHARS);
        assert!(!is_allowed_external_url(&long));
    }
}