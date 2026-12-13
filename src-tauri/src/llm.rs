//! 大模型（OpenAI 兼容）配置与聊天代理（契约 `C-LLM@1`）。
//!
//! # 安全约束（R3.2 / R3.3 / R3.5 / R3.6 / R3.7）
//! * `apiKey` 仅持久化在 `config.json.llm`，前端只能拿到掩码（`apiKeyMasked`）；
//! * 对外返回结构 [`LlmConfigView`] **不含** `apiKey` 字段，杜绝明文外泄；
//! * 仅后端通过 `reqwest` 发起请求（渲染层不直连，规避 CORS 且密钥不进渲染网络层）；
//! * 任何日志 / 错误文本都不拼接密钥或 `Authorization`；错误正文截断并脱敏。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

/// 聊天请求超时上限（非功能性验收：60s）。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// 列模型请求超时上限（`C-LLM@2.4`：30 000 ms，与聊天 60 s 分离）。
#[allow(dead_code)] // 由 `list_llm_models` 使用；命令注册在 T9（lib.rs）
const LIST_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 错误正文的最大展示长度（字符）。
const ERROR_DETAIL_MAX_CHARS: usize = 200;

/// 后端持有的 LLM 配置（`C-CONFIG@2.llm` 的强大模型视图）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LlmConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

/// 前端可读的配置视图：**永不包含明文 key**。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfigView {
    pub base_url: String,
    pub model: String,
    pub has_key: bool,
    pub api_key_masked: String,
}

/// 聊天消息（与前端 `llmChat(messages)` 一致）。
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// 聊天结果：成功 `{ok:true, content}`，失败 `{ok:false, error}`。
#[derive(Debug, Clone, Serialize)]
pub struct LlmChatResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 模型列表结果（`C-LLM@2.1`）：成功 `{ok:true, models}`，失败 `{ok:false, error}`。
///
/// `models` 与 `error` 互斥，且只序列化存在的那个字段。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmModelsResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 构造模型列表成功结果。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn models_ok(models: Vec<String>) -> LlmModelsResult {
    LlmModelsResult {
        ok: true,
        models: Some(models),
        error: None,
    }
}

/// 构造模型列表失败结果。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn models_fail(message: impl Into<String>) -> LlmModelsResult {
    LlmModelsResult {
        ok: false,
        models: None,
        error: Some(message.into()),
    }
}

/// 构造成功结果。
fn ok_result(content: String) -> LlmChatResult {
    LlmChatResult {
        ok: true,
        content: Some(content),
        error: None,
    }
}

/// 构造失败结果。
fn fail_result(message: impl Into<String>) -> LlmChatResult {
    LlmChatResult {
        ok: false,
        content: None,
        error: Some(message.into()),
    }
}

/// 从整份配置文档中解析 `llm` 节；缺失 / 非字符串字段统一回退空串。
fn read_llm_section(doc: &Value) -> LlmConfig {
    let section = doc.get("llm");
    let text = |key: &str| -> String {
        section
            .and_then(|s| s.get(key))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    LlmConfig {
        base_url: text("baseUrl"),
        api_key: text("apiKey"),
        model: text("model"),
    }
}

/// 读取当前 LLM 配置（`config.json` 为真源）。
fn read_llm_config(app: &AppHandle) -> LlmConfig {
    read_llm_section(&crate::load_config_doc(app))
}

/// 掩码规则（`C-LLM@1`）：长度 > 8 → `前4 + "****" + 后4`；非空但 ≤8 → `"****"`；空 → `""`。
pub(crate) fn mask_api_key(api_key: &str) -> String {
    let chars: Vec<char> = api_key.chars().collect();
    match chars.len() {
        0 => String::new(),
        // 短 key 不泄露长度：统一 8 个星号
        1..=8 => "********".to_string(),
        len => {
            let prefix: String = chars[..4].iter().collect();
            let suffix: String = chars[len - 4..].iter().collect();
            // 中段用 8 个星号（原先 4 个过短，几乎看不出被掩码）
            format!("{prefix}********{suffix}")
        }
    }
}

/// 是否为合法的 `http(s)://` 绝对 URL（非空且带主机部分）。
pub(crate) fn is_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    (lower.starts_with("http://") && trimmed.len() > "http://".len())
        || (lower.starts_with("https://") && trimmed.len() > "https://".len())
}

/// 拼接 OpenAI 兼容的聊天端点：`{baseUrl}/chat/completions`（去掉 baseUrl 尾部斜杠）。
fn chat_endpoint(base_url: &str) -> String {
    format!(
        "{}/chat/completions",
        base_url.trim().trim_end_matches('/')
    )
}

/// 拼接 OpenAI 兼容的模型列表端点：`{baseUrl}/models`（去掉 baseUrl 尾部斜杠）。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn models_endpoint(base_url: &str) -> String {
    format!("{}/models", base_url.trim().trim_end_matches('/'))
}

/// 解析列模型请求实际使用的 Base URL（`C-LLM@2.4`）。
///
/// * 入参 `base_url` 去空白后非空 → 使用它（即使非法也不回退，交由校验报错）；
/// * 否则回退已保存的 `config.llm.baseUrl`；
/// * 两者皆空 → `未配置 Base URL`；非 `http(s)://` → 明确的格式错误。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn resolve_models_base_url(input: Option<&str>, configured: &str) -> Result<String, &'static str> {
    let candidate = match input {
        Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
        _ => configured.trim().to_string(),
    };
    if candidate.is_empty() {
        return Err("未配置 Base URL");
    }
    if !is_http_url(&candidate) {
        return Err("Base URL 需以 http:// 或 https:// 开头");
    }
    Ok(candidate)
}

/// Key 前置校验：为空（含纯空白）时不发起任何请求。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn missing_api_key_error(api_key: &str) -> Option<&'static str> {
    if api_key.trim().is_empty() {
        Some("未配置 API Key，请先填写并保存")
    } else {
        None
    }
}

/// 从模型列表响应的单个元素中提取模型 id。
///
/// 支持两种元素形态：字符串直接取；对象取字符串字段 `id`。其余忽略。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn model_id_from_item(item: &Value) -> Option<String> {
    let raw = match item {
        Value::String(text) => text.as_str(),
        Value::Object(map) => map.get("id").and_then(Value::as_str)?,
        _ => return None,
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析模型列表响应：优先 `data[]`，缺失/非数组时回退 `models[]`。
///
/// 返回 `None` 表示“响应缺少模型列表”（JSON 非对象或两个字段都不是数组）；
/// 返回 `Some(空 Vec)` 表示“列表字段存在但无有效模型”（`ok:true, models:[]`）。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
fn parse_models_response(value: &Value) -> Option<Vec<String>> {
    let object = value.as_object()?;
    for field in ["data", "models"] {
        if let Some(items) = object.get(field).and_then(Value::as_array) {
            return Some(items.iter().filter_map(model_id_from_item).collect());
        }
    }
    None
}

/// 截断错误正文并按字符数限制长度（避免超长响应撑爆 UI）。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// 剔除形如 `sk-xxxxxxxx` 的疑似密钥片段（`sk-` 后至少 8 位密钥字符）。
///
/// 供应商若在错误正文回显上游 key，这里做兜底清洗（与 [`sanitize_detail`] 配合），
/// 因此错误信息里不会出现完整密钥。
fn strip_sk_tokens(text: &str) -> String {
    const MIN_SECRET_LEN: usize = 8;
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < chars.len() {
        let is_sk_prefix = index + 3 <= chars.len()
            && chars[index] == 's'
            && chars[index + 1] == 'k'
            && chars[index + 2] == '-';
        if is_sk_prefix {
            let mut end = index + 3;
            while end < chars.len()
                && (chars[end].is_ascii_alphanumeric() || chars[end] == '_' || chars[end] == '-')
            {
                end += 1;
            }
            if end - (index + 3) >= MIN_SECRET_LEN {
                out.push_str("***");
                index = end;
                continue;
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

/// 错误正文脱敏：剔除可能出现的密钥与授权头字样，压缩空白并截断。
fn sanitize_detail(raw: &str, api_key: &str) -> String {
    let mut text = raw.to_string();
    if !api_key.is_empty() {
        text = text.replace(api_key, "***");
    }
    // 防御：剔除任何 `sk-` 形状的密钥回显（可能来自上游且与当前 key 不同）
    text = strip_sk_tokens(&text);
    // 防御性屏蔽授权头字面量（正常响应体不含，但不把可能命中的内容带到前端）
    text = text.replace("Authorization", "***");
    text = text.replace("Bearer", "***");
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&compact, ERROR_DETAIL_MAX_CHARS)
}

/// 读取 LLM 配置视图（掩码）；前端调用 `invoke('get_llm_config')`。
#[tauri::command]
pub fn get_llm_config(app: AppHandle) -> LlmConfigView {
    let config = read_llm_config(&app);
    LlmConfigView {
        base_url: config.base_url,
        model: config.model,
        has_key: !config.api_key.is_empty(),
        api_key_masked: mask_api_key(&config.api_key),
    }
}

/// 显式读取明文 API Key（仅供设置页「小眼睛」回显，前端调用 `invoke('get_llm_api_key')`）。
///
/// 与 `get_llm_config`（永远只给掩码）不同：本命令是前端**显式**动作才返回明文；
/// 日志 / 错误信息绝不打印返回值，调用方也不得持久化或展示在非输入框位置。
#[tauri::command]
pub fn get_llm_api_key(app: AppHandle) -> String {
    read_llm_config(&app).api_key
}

/// 局部更新并持久化 LLM 配置（RMW：仅替换 `llm` 节，其它键原样保留）。
///
/// 语义（`C-LLM@1`）：`apiKey` 省略 = 保持原值；`apiKey == ""` = 清除；非空 = 更新。
/// `baseUrl` 非空时须为 `http(s)://`，否则返回 `false` 且不落盘。
/// 前端调用：`invoke('set_llm_config', { baseUrl?, apiKey?, model? })`。
#[tauri::command]
pub fn set_llm_config(
    app: AppHandle,
    base_url: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
) -> bool {
    let mut doc = crate::load_config_doc(&app);
    if !doc.is_object() {
        doc = json!({});
    }
    let mut config = read_llm_section(&doc);

    if let Some(raw_base_url) = base_url {
        let trimmed = raw_base_url.trim().to_string();
        if !trimmed.is_empty() && !is_http_url(&trimmed) {
            // 非法 Base URL：拒绝保存（前端保留原值）
            return false;
        }
        config.base_url = trimmed;
    }
    // key 原样保存（不做 trim，避免篡改用户输入）；Some("") 表示清除
    if let Some(raw_key) = api_key {
        config.api_key = raw_key;
    }
    if let Some(raw_model) = model {
        config.model = raw_model.trim().to_string();
    }

    let Some(obj) = doc.as_object_mut() else {
        return false;
    };
    obj.insert(
        "llm".to_string(),
        json!({
            "baseUrl": config.base_url,
            "apiKey": config.api_key,
            "model": config.model,
        }),
    );
    crate::save_config_doc(&app, &doc).is_ok()
}

/// 发起 OpenAI 兼容对话（仅后端外发，`stream=false`）。
///
/// 返回 `{ok:true, content}` 或 `{ok:false, error}`；未配置时**不发起请求**（R3.7）。
/// 日志不打印 messages / key；错误信息已脱敏截断（R3.6）。
/// 前端调用：`invoke('llm_chat', { messages })`。
#[tauri::command]
pub async fn llm_chat(app: AppHandle, messages: Vec<ChatMessage>) -> LlmChatResult {
    let config = read_llm_config(&app);

    // R3.7：任一必需项缺失 → 直接返回，不发起网络请求
    if config.base_url.trim().is_empty() || config.model.trim().is_empty() || config.api_key.is_empty()
    {
        return fail_result("未配置大模型");
    }
    if messages.is_empty() {
        return fail_result("消息为空");
    }

    let endpoint = chat_endpoint(&config.base_url);
    let body = json!({
        "model": config.model,
        "messages": messages,
        "stream": false,
    });

    let client = match reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(_) => return fail_result("请求失败：HTTP 客户端初始化失败"),
    };

    let response = match client
        .post(&endpoint)
        .bearer_auth(&config.api_key)
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            // 只暴露通用原因；sanitize 再兜底剔除密钥
            return fail_result(format!(
                "请求失败：{}",
                sanitize_detail(&err.to_string(), &config.api_key)
            ));
        }
    };

    let status = response.status();
    let text = match response.text().await {
        Ok(text) => text,
        Err(_) => return fail_result("请求失败：读取响应失败"),
    };

    if !status.is_success() {
        let detail = sanitize_detail(&text, &config.api_key);
        let message = if detail.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            format!("HTTP {}：{}", status.as_u16(), detail)
        };
        return fail_result(message);
    }

    let parsed: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return fail_result("响应解析失败：非 JSON"),
    };
    let content = parsed
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if content.is_empty() {
        return fail_result("模型返回空内容");
    }
    ok_result(content)
}

// ---------------------------------------------------------------------------
// 流式聊天（C-LLM-STREAM@1）：SSE 分片经事件推送到主窗口，前端边收边渲染
// ---------------------------------------------------------------------------

/// 流式分片事件名（与前端 `bridge.js` 的 `CHAT_STREAM_EVENT` 一致）。
pub(crate) const EVENT_CHAT_STREAM: &str = "pet-chat-stream";
/// 流式累计内容上限（字节）：防止模型异常输出撑爆前端气泡。
const STREAM_MAX_BYTES: usize = 60_000;
/// 流式请求整体超时：分片持续到达时也不无限挂起。
const STREAM_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
/// 连接超时：仅覆盖建连阶段。
const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// 流式事件载荷：`delta` 分片与 `done` 终态互斥（终态带 `ok`/`content`/`error`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatStreamPayload {
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    done: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// 向主窗口推送一个流式分片；窗口不存在时静默。
fn emit_stream_delta(app: &AppHandle, request_id: &str, delta: &str) {
    let _ = app.emit_to(
        crate::MAIN_WINDOW_LABEL,
        EVENT_CHAT_STREAM,
        ChatStreamPayload {
            request_id: request_id.to_string(),
            delta: Some(delta.to_string()),
            done: None,
            ok: None,
            content: None,
            error: None,
        },
    );
}

/// 向主窗口推送流式终态（成功带 `content`，失败带 `error`）。
fn emit_stream_done(
    app: &AppHandle,
    request_id: &str,
    ok: bool,
    content: Option<String>,
    error: Option<String>,
) {
    let _ = app.emit_to(
        crate::MAIN_WINDOW_LABEL,
        EVENT_CHAT_STREAM,
        ChatStreamPayload {
            request_id: request_id.to_string(),
            delta: None,
            done: Some(true),
            ok: Some(ok),
            content,
            error,
        },
    );
}

/// 流式发起 OpenAI 兼容对话（`stream=true`）。
///
/// * 未配置 / 消息为空 / requestId 为空 → 直接推送失败终态（不发网络请求）；
/// * 分片以 `pet-chat-stream` 事件推送到主窗口：`{requestId, delta}`；
/// * 结束推送终态：`{requestId, done:true, ok:true, content}` 或 `{..., ok:false, error}`；
/// * 错误文本经脱敏截断，日志不含 messages / key。
///
/// 前端调用：`invoke('llm_chat_stream', { messages, requestId })`。
#[tauri::command]
pub async fn llm_chat_stream(
    app: AppHandle,
    messages: Vec<ChatMessage>,
    request_id: Option<String>,
) {
    let request_id = request_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "stream-unknown".to_string());

    let config = read_llm_config(&app);
    if config.base_url.trim().is_empty() || config.model.trim().is_empty() || config.api_key.is_empty()
    {
        emit_stream_done(&app, &request_id, false, None, Some("未配置大模型".to_string()));
        return;
    }
    if messages.is_empty() {
        emit_stream_done(&app, &request_id, false, None, Some("消息为空".to_string()));
        return;
    }

    let endpoint = chat_endpoint(&config.base_url);
    let body = json!({
        "model": config.model,
        "messages": messages,
        "stream": true,
    });

    let client = match reqwest::Client::builder()
        .connect_timeout(STREAM_CONNECT_TIMEOUT)
        .timeout(STREAM_REQUEST_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            emit_stream_done(
                &app,
                &request_id,
                false,
                None,
                Some("请求失败：HTTP 客户端初始化失败".to_string()),
            );
            return;
        }
    };

    let response = match client
        .post(&endpoint)
        .bearer_auth(&config.api_key)
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            let detail = sanitize_detail(&err.to_string(), &config.api_key);
            emit_stream_done(
                &app,
                &request_id,
                false,
                None,
                Some(format!("请求失败：{}", if detail.is_empty() { "网络异常".to_string() } else { detail })),
            );
            return;
        }
    };

    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let detail = sanitize_detail(&text, &config.api_key);
        let message = if detail.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            format!("HTTP {}：{}", status.as_u16(), detail)
        };
        emit_stream_done(&app, &request_id, false, None, Some(message));
        return;
    }

    // 逐块读取：字节缓冲按行切分（避免多字节字符被分片截断后解码出错）
    let mut response = response;
    let mut buf: Vec<u8> = Vec::new();
    let mut full = String::new();
    let mut finished = false;

    while !finished {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(err) => {
                let detail = sanitize_detail(&err.to_string(), &config.api_key);
                let prefix = if full.is_empty() { "请求失败：" } else { "响应中断：" };
                let message = if detail.is_empty() {
                    format!("{prefix}网络异常")
                } else {
                    format!("{prefix}{detail}")
                };
                emit_stream_done(&app, &request_id, false, None, Some(message));
                return;
            }
        };
        buf.extend_from_slice(&chunk);

        loop {
            let Some(pos) = buf.iter().position(|b| *b == b'\n') else {
                break;
            };
            let line_bytes: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            let line = line.trim_end_matches(|c| c == '\r' || c == '\n');
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                finished = true;
                break;
            }
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let Some(delta) = value
                .pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
            else {
                continue;
            };
            if delta.is_empty() || full.len() >= STREAM_MAX_BYTES {
                continue;
            }
            full.push_str(delta);
            emit_stream_delta(&app, &request_id, delta);
        }
    }

    if full.trim().is_empty() {
        emit_stream_done(&app, &request_id, false, None, Some("模型返回空内容".to_string()));
    } else {
        emit_stream_done(&app, &request_id, true, Some(full), None);
    }
}

/// 读取 OpenAI 兼容端点提供的模型列表（`C-LLM@2.1` / `C-LLM@2.4`）。
///
/// 语义：
/// * `base_url` 入参去空白后非空时优先，否则回退 `config.llm.baseUrl`；
/// * `baseUrl` 缺失 → `未配置 Base URL`；非 `http(s)://` → 明确的格式错误；
/// * `apiKey` 为空 → **不发起请求**，返回 `未配置 API Key，请先填写并保存`；
/// * `GET {baseUrl 去尾斜杠}/models`，头 `Authorization: Bearer <key>` 与
///   `Accept: application/json`，超时 30s；
/// * 成功解析 `data[]`（对象取 `id` / 字符串直接）或回退 `models[]`，空列表为 `ok:true`；
/// * HTTP / 网络 / 解析错误均脱敏后返回；日志只记录状态码，不含 Key / Authorization。
///
/// 前端调用：`invoke('list_llm_models', { baseUrl? })`。
#[allow(dead_code)] // 命令注册在 T9（lib.rs）前，crate 内暂无引用
#[tauri::command]
pub async fn list_llm_models(app: AppHandle, base_url: Option<String>) -> LlmModelsResult {
    let config = read_llm_config(&app);

    let resolved_base_url = match resolve_models_base_url(base_url.as_deref(), &config.base_url) {
        Ok(value) => value,
        Err(message) => return models_fail(message),
    };

    // 前置校验：Key 缺失时绝不发起网络请求
    if let Some(message) = missing_api_key_error(&config.api_key) {
        return models_fail(message);
    }

    let endpoint = models_endpoint(&resolved_base_url);
    let client = match reqwest::Client::builder()
        .timeout(LIST_REQUEST_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(_) => return models_fail("请求失败：HTTP 客户端初始化失败"),
    };

    let response = match client
        .get(&endpoint)
        .bearer_auth(&config.api_key)
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => {
            // 只暴露通用原因；sanitize 再兜底剔除密钥
            return models_fail(format!(
                "请求失败：{}",
                sanitize_detail(&err.to_string(), &config.api_key)
            ));
        }
    };

    let status = response.status();
    // 日志刻意只保留状态码：不含 Key / Authorization / 请求头原值
    eprintln!("list_llm_models: HTTP {}", status.as_u16());

    let text = match response.text().await {
        Ok(text) => text,
        Err(_) => return models_fail("请求失败：读取响应失败"),
    };

    if !status.is_success() {
        let detail = sanitize_detail(&text, &config.api_key);
        let message = if detail.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            format!("HTTP {}：{}", status.as_u16(), detail)
        };
        return models_fail(message);
    }

    let parsed: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return models_fail("响应解析失败：非 JSON"),
    };

    match parse_models_response(&parsed) {
        Some(models) => models_ok(models),
        None => models_fail("响应缺少模型列表"),
    }
}

// ---------------------------------------------------------------------------
// 单元测试：掩码 / URL 规范化 / 配置解析（纯函数）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_key_matches_contract() {
        assert_eq!(mask_api_key(""), "");
        assert_eq!(mask_api_key("abc"), "****");
        assert_eq!(mask_api_key("12345678"), "****");
        assert_eq!(mask_api_key("123456789"), "1234****6789");
        assert_eq!(mask_api_key("sk-abcdefghijkl"), "sk-a****ijkl");
        // 多字节字符按字符（而非字节）处理，不 panic
        assert_eq!(mask_api_key("密钥密钥密钥密钥密"), "密钥密钥****钥密钥密");
    }

    #[test]
    fn http_url_validation() {
        assert!(is_http_url("https://api.openai.com/v1"));
        assert!(is_http_url("http://localhost:8080/v1"));
        assert!(is_http_url("  HTTPS://example.com  "));
        assert!(!is_http_url(""));
        assert!(!is_http_url("ftp://example.com"));
        assert!(!is_http_url("https://"));
        assert!(!is_http_url("api.openai.com/v1"));
    }

    #[test]
    fn chat_endpoint_trims_trailing_slashes() {
        assert_eq!(
            chat_endpoint("https://api.openai.com/v1"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_endpoint("https://api.openai.com/v1///"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            chat_endpoint("http://localhost:1234/v1/"),
            "http://localhost:1234/v1/chat/completions"
        );
    }

    #[test]
    fn read_llm_section_defaults_and_missing_fields() {
        let empty = read_llm_section(&json!({}));
        assert_eq!(empty, LlmConfig::default());

        let partial = read_llm_section(&json!({ "llm": { "baseUrl": "https://x/v1" } }));
        assert_eq!(partial.base_url, "https://x/v1");
        assert_eq!(partial.api_key, "");
        assert_eq!(partial.model, "");

        let invalid = read_llm_section(&json!({ "llm": { "baseUrl": 1, "apiKey": null } }));
        assert_eq!(invalid, LlmConfig::default());
    }

    #[test]
    fn sanitize_detail_strips_secret_and_truncates() {
        let key = "sk-super-secret-key";
        let raw = format!("error with {key} and Authorization: Bearer abc");
        let out = sanitize_detail(&raw, key);
        assert!(!out.contains(key));
        assert!(!out.contains("Bearer"));
        assert!(!out.contains("Authorization"));

        let long: String = "x".repeat(300);
        let truncated = sanitize_detail(&long, "");
        assert_eq!(truncated.chars().count(), ERROR_DETAIL_MAX_CHARS + 1);
    }

    #[test]
    fn models_endpoint_trims_trailing_slashes() {
        assert_eq!(
            models_endpoint("https://api.openai.com/v1"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_endpoint("https://api.openai.com/v1///"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_endpoint("  http://localhost:1234/v1/  "),
            "http://localhost:1234/v1/models"
        );
    }

    #[test]
    fn parse_models_prefers_data_objects_and_strings() {
        let value = json!({
            "data": [
                {"id": "gpt-4o"},
                "claude-3-5-sonnet",
                {"id": 42},
                {"object": "model"},
                "   "
            ],
            "models": [{"id": "should-be-ignored"}]
        });
        assert_eq!(
            parse_models_response(&value),
            Some(vec!["gpt-4o".to_string(), "claude-3-5-sonnet".to_string()])
        );
    }

    #[test]
    fn parse_models_falls_back_to_models_field() {
        let value = json!({ "models": [{"id": "llama3"}, "mistral"] });
        assert_eq!(
            parse_models_response(&value),
            Some(vec!["llama3".to_string(), "mistral".to_string()])
        );
    }

    #[test]
    fn parse_models_empty_arrays_are_success() {
        assert_eq!(parse_models_response(&json!({ "data": [] })), Some(Vec::new()));
        assert_eq!(
            parse_models_response(&json!({ "models": [] })),
            Some(Vec::new())
        );
    }

    #[test]
    fn parse_models_missing_list_and_non_object() {
        assert_eq!(parse_models_response(&json!({})), None);
        assert_eq!(parse_models_response(&json!({ "foo": "bar" })), None);
        assert_eq!(parse_models_response(&json!([])), None);
        assert_eq!(parse_models_response(&json!("text")), None);
        assert_eq!(models_fail("响应缺少模型列表").error.as_deref(), Some("响应缺少模型列表"));
    }

    #[test]
    fn resolve_base_url_precedence_and_validation() {
        // 入参优先（去首尾空白，保留尾部斜杠），否则回退配置
        assert_eq!(
            resolve_models_base_url(
                Some("  https://override.example/v1/  "),
                "https://config.example/v1"
            ),
            Ok("https://override.example/v1/".to_string())
        );
        assert_eq!(
            resolve_models_base_url(Some("   "), " https://config.example/v1 "),
            Ok("https://config.example/v1".to_string())
        );
        assert_eq!(
            resolve_models_base_url(None, "https://config.example/v1"),
            Ok("https://config.example/v1".to_string())
        );
        // 两者皆空 → 未配置
        assert_eq!(resolve_models_base_url(None, ""), Err("未配置 Base URL"));
        assert_eq!(resolve_models_base_url(Some("  "), ""), Err("未配置 Base URL"));
        // 非 http(s)
        assert_eq!(
            resolve_models_base_url(None, "ftp://example.com"),
            Err("Base URL 需以 http:// 或 https:// 开头")
        );
        assert_eq!(
            resolve_models_base_url(Some("example.com"), "https://config.example/v1"),
            Err("Base URL 需以 http:// 或 https:// 开头")
        );
    }

    #[test]
    fn api_key_guard_blocks_request_when_empty() {
        assert_eq!(
            missing_api_key_error(""),
            Some("未配置 API Key，请先填写并保存")
        );
        assert_eq!(
            missing_api_key_error("   "),
            Some("未配置 API Key，请先填写并保存")
        );
        assert_eq!(missing_api_key_error("sk-abcdefgh1234"), None);
    }

    #[test]
    fn sanitize_detail_redacts_bearer_and_sk_tokens() {
        let out = sanitize_detail(
            "401 Unauthorized Authorization: Bearer sk-abcdefgh12345678 provided key sk-zzzzzzzz9999",
            "",
        );
        assert!(!out.contains("Bearer"));
        assert!(!out.contains("Authorization"));
        assert!(!out.contains("sk-abcdefgh12345678"));
        assert!(!out.contains("sk-zzzzzzzz9999"));
        // 保留可用于排查的状态码
        assert!(out.contains("401"));
    }
}