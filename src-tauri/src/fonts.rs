//! 系统字体枚举（契约 `C-FONT-LIST@1` 的 Tauri 侧实现）。
//!
//! # 职责
//! * `list_system_fonts()` 返回 `{ fonts, fallback }`：优先读取 Windows 注册表
//!   `HKLM/HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts` 的字体显示名；
//! * 进程内缓存枚举结果（首次调用执行 PowerShell，后续调用直接返回缓存）；
//! * 任何失败（进程不存在 / 超时 / 输出为空）都降级为内置默认列表，
//!   `fallback = true`，**永不返回 Err、不阻塞界面**。
//!
//! # 为什么调用 PowerShell 而不是新增依赖
//! 计划约定「字体枚举零新依赖」：用 `std::process::Command` 调 `powershell.exe`
//! 读取注册表，并通过 `CREATE_NO_WINDOW` 避免弹出黑框。
//!
//! # 清洗规则（与 Electron 壳一致）
//! * 去掉 `(TrueType)` / `(OpenType)` 后缀；
//! * 去掉 `&` 之后的别名段（注册表值名常为 `Microsoft YaHei & Microsoft YaHei UI`，
//!   `&` 会让 CSS `font-family` 整条声明失效，导致「换了字体但没效果」）；
//! * trim；丢弃空串与长度 >128 的项；
//! * 大小写不敏感去重（保留首次出现的大小写形式）；
//! * 按大小写不敏感的字典序（近似 `localeCompare('en')`）排序；
//! * 截断到 500 项。

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use serde::Serialize;

/// 内置默认字体列表（顺序固定；枚举失败 / 为空时原样返回）。
const DEFAULT_FONTS: [&str; 8] = [
    "Microsoft YaHei",
    "SimSun",
    "SimHei",
    "KaiTi",
    "Arial",
    "Segoe UI",
    "Consolas",
    "Times New Roman",
];

/// 返回列表最多 500 项。
const MAX_FONT_COUNT: usize = 500;
/// 单个字体显示名最大 Unicode 字符数（超出视为异常数据丢弃）。
const MAX_FONT_NAME_CHARS: usize = 128;
/// 枚举子进程最长等待时间（契约要求 ≤15s）。
#[cfg(windows)]
const ENUM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// `CREATE_NO_WINDOW`：不创建控制台窗口（避免 PowerShell 黑框闪烁）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// PowerShell 读取两处字体注册表的脚本。
///
/// * `[Console]::OutputEncoding` 固定 UTF-8，避免中文 / 特殊字符乱码；
/// * `PSObject.Properties` 中 `PS*` 是 PowerShell 元数据（PSPath/PSParentPath…），需过滤；
/// * 只输出属性名（即字体显示名），不输出文件路径。
#[cfg(windows)]
const FONT_ENUM_SCRIPT: &str = r#"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$keys = @(
  'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts',
  'HKCU:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts'
)
$names = New-Object 'System.Collections.Generic.List[string]'
foreach ($key in $keys) {
  if (Test-Path $key) {
    $props = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).PSObject.Properties
    foreach ($prop in $props) {
      if ($prop.Name -notlike 'PS*') { $names.Add([string]$prop.Name) }
    }
  }
}
# 强制以 UTF-8 字节写入标准输出，绕开 PowerShell 5.1 重定向管道的 GBK 默认编码，避免中文字体名乱码
$enc = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $enc)
$writer.AutoFlush = $true
foreach ($n in $names) { $writer.WriteLine($n) }
$writer.Flush()
"#;

/// 系统字体列表（前端 `SystemFontList`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontList {
    /// 已清洗、排序、去重、非空的字体名；最多 500 项。
    pub fonts: Vec<String>,
    /// `true` 表示使用了内置默认列表（枚举失败 / 为空）。
    pub fallback: bool,
}

/// 进程内缓存：首次枚举后固定返回同一结果（含降级结果）。
static FONT_CACHE: OnceLock<Mutex<Option<SystemFontList>>> = OnceLock::new();

/// 内置默认列表（`fallback = true`）。
fn fallback_font_list() -> SystemFontList {
    SystemFontList {
        fonts: DEFAULT_FONTS.iter().map(|s| s.to_string()).collect(),
        fallback: true,
    }
}

/// 去掉注册表字体名末尾的 `(TrueType)` / `(OpenType)`（大小写不敏感）。
fn strip_font_type_suffix(raw: &str) -> &str {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    for suffix in ["(truetype)", "(opentype)"] {
        if lower.ends_with(suffix) {
            let cut = trimmed.len() - suffix.len();
            return trimmed[..cut].trim_end();
        }
    }
    trimmed
}

/// 去掉字体族别名段：注册表值名形如 `Microsoft YaHei & Microsoft YaHei UI`，
/// `&` 不是合法的 CSS `font-family` 族名字符，保留它会让整条声明失效（字体设置看似无效），
/// 故只保留首个 `&` 之前的族名。
fn strip_font_alias(raw: &str) -> &str {
    match raw.find(['&', '＆']) {
        Some(idx) => raw[..idx].trim_end(),
        None => raw,
    }
}

/// 清洗字体名：去类型后缀 / 去别名段 / trim / 丢弃空与超长项 / 大小写不敏感去重 / 排序 / 截断。
fn clean_font_names(raw: Vec<String>) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();

    for line in raw {
        // 首行可能带 UTF-8 BOM，逐行清除以防名字被污染。
        let base = strip_font_type_suffix(line.trim_start_matches('\u{feff}'));
        let name = strip_font_alias(base).trim();
        if name.is_empty() || name.chars().count() > MAX_FONT_NAME_CHARS {
            continue;
        }
        let key = name.to_lowercase();
        if seen.insert(key) {
            out.push(name.to_string());
        }
    }

    // 近似 JS `localeCompare('en')`：按小写字典序排序。
    out.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    out.truncate(MAX_FONT_COUNT);
    out
}

/// 执行 PowerShell 枚举注册表字体名；失败 / 超时 / 空输出 → `None`。
#[cfg(windows)]
fn enumerate_font_names() -> Option<Vec<String>> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", FONT_ENUM_SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .ok()?;

    // 独立线程读取 stdout：避免管道缓冲写满导致子进程阻塞、进而超时误判。
    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = String::new();
        let mut stdout = stdout;
        let _ = stdout.read_to_string(&mut buf);
        buf
    });

    let deadline = Instant::now() + ENUM_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    // 超时：终止子进程并返回失败（读取线程随管道关闭自然退出）。
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }

    let text = reader.join().unwrap_or_default();
    let names: Vec<String> = text.lines().map(str::to_string).collect();
    if names.is_empty() {
        None
    } else {
        Some(names)
    }
}

/// 非 Windows 平台不支持注册表枚举：直接降级为内置列表。
#[cfg(not(windows))]
fn enumerate_font_names() -> Option<Vec<String>> {
    None
}

/// 枚举系统字体（永不超过 15s；失败降级）。
fn load_system_fonts() -> SystemFontList {
    match enumerate_font_names() {
        Some(raw) => {
            let fonts = clean_font_names(raw);
            if fonts.is_empty() {
                fallback_font_list()
            } else {
                SystemFontList {
                    fonts,
                    fallback: false,
                }
            }
        }
        None => fallback_font_list(),
    }
}

/// 读取系统字体列表（前端 `invoke('list_system_fonts')`）。
///
/// **永不 Err**：任何异常都返回内置默认列表（`fallback = true`）。
/// 进程内缓存：首次枚举后（含降级结果）后续调用直接返回缓存。
#[tauri::command]
pub fn list_system_fonts() -> SystemFontList {
    let cache = FONT_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = guard.as_ref() {
        return cached.clone();
    }
    let result = load_system_fonts();
    *guard = Some(result.clone());
    result
}

// ---------------------------------------------------------------------------
// 单元测试：仅覆盖纯函数（不启动 PowerShell、不触碰 Tauri 运行时）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_type_suffix_and_trims() {
        assert_eq!(strip_font_type_suffix("Arial (TrueType)"), "Arial");
        assert_eq!(strip_font_type_suffix("微软雅黑 (OpenType)"), "微软雅黑");
        assert_eq!(strip_font_type_suffix("  Consolas   (truetype)  "), "Consolas");
        assert_eq!(strip_font_type_suffix("SimSun"), "SimSun");
        // 仅后缀无名字 → 空串（随后被丢弃）
        assert_eq!(strip_font_type_suffix("(TrueType)"), "");
    }

    #[test]
    fn cleans_sorts_dedups_and_drops_invalid() {
        let raw = vec![
            "SimSun (TrueType)".to_string(),
            "  Arial (TrueType)  ".to_string(),
            "".to_string(),
            "   ".to_string(),
            "arial (OpenType)".to_string(), // 大小写不敏感去重（保留 Arial）
            "Consolas".to_string(),
            "x".repeat(MAX_FONT_NAME_CHARS + 1), // 超长丢弃
        ];
        let cleaned = clean_font_names(raw);
        assert_eq!(cleaned, vec!["Arial", "Consolas", "SimSun"]);
    }

    #[test]
    fn clean_is_capped_at_max_count() {
        let raw: Vec<String> = (0..MAX_FONT_COUNT + 20)
            .map(|i| format!("Font{i:04}"))
            .collect();
        let cleaned = clean_font_names(raw);
        assert_eq!(cleaned.len(), MAX_FONT_COUNT);
    }

    #[test]
    fn fallback_list_is_stable_and_ordered() {
        let list = fallback_font_list();
        assert!(list.fallback);
        assert_eq!(list.fonts.len(), DEFAULT_FONTS.len());
        assert_eq!(list.fonts.first().map(String::as_str), Some("Microsoft YaHei"));
        assert_eq!(list.fonts.last().map(String::as_str), Some("Times New Roman"));
    }
}