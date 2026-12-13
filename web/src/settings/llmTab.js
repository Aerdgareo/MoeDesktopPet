/**
 * llmTab.js —— 设置窗口「大模型」页签（OpenAI 兼容）
 *
 * 职责：
 *  - 提供 Base URL / 模型名 / API Key 三项配置表单；字段失焦或停稳后**自动保存**，
 *    经既有 `bridge.setLlmConfig(diff)` 提交后端（不再提供显式「保存」按钮）；
 *  - 「获取模型」按钮：先 flush 待提交的自动保存，再由后端读取 OpenAI 兼容
 *    `GET {baseUrl}/models` 的模型 id 列表（`bridge.listLlmModels`），渲染为下拉候选；
*  - 只回显后端返回的掩码（`apiKeyMasked`），从不读取、保存或打印明文 Key；
 *  - 保留「角色设定」：Petname / 角色提示词，经 `bridge.getChatPrefs` 回显、
 *    `bridge.setChatPrefs` 自动保存（C-CHAT-PREFS@1）；气泡颜色/字体/字号等
 *    文字样式已整合到设置窗「文字样式」页（本页不再提供独立窗入口，仅一行提示）；
 *  - 内置「妹系」沉浸式角色预设（C-PERSONA-PRESET@1）：按当前语言把预设文本填入
 *    角色提示词并走既有自动保存（仅提交 `systemPrompt`）；预设保留 `{petName}` 占位符，
 *    由发送侧（T4 / C-SYSTEM-PROMPT@1）替换；
 *  - 聊天输入已迁移到独立悬浮输入条（`bridge.openChatInputWindow`），设置页只保留
 *    只读历史镜像（`bridge.onChatLog`）与「打开聊天输入条」「清空镜像」按钮，不再直接发送。
 *
 * 契约：
 *  - `createLlmTab(container, { bridge })` → `{ dispose(): void }`；
 *  - 由设置页壳动态 import 挂载，`container` 为 `#tab-llm` 空 section；
 *  - `dispose()` 必须解绑事件、清理定时器、取消订阅并移除自建 DOM。
 *  - C-UI-DOM@1.1（data-role 选择器）、C-LLM@2.5（自动保存 / 获取模型状态机）、
 *    C-MODEL-SELECT@1、C-CHAT-PREFS@1、C-BRIDGE-CHAT@1。
 *
 * 安全约束（R2.4 / R11）：
 *  - 禁止写 localStorage / sessionStorage；表单外不保留 Key（保存后立即清空输入框）；
 *  - Key 输入框默认 `type=password`；「小眼睛」明文态为**会话级常驻**（无超时自动回隐）；
 *  - 任何日志、状态行、错误文案都不包含 Key、Authorization 头或聊天正文。
 *
 * DOM 契约（供测试与后续任务按选择器定位，C-UI-DOM@1）：
 *  - [data-role="llm-section"]              根元素
 *  - [data-role="llm-base-url"]             Base URL 输入框（标题「Base URL」）
 *  - [data-role="llm-provider-select"]      提供商控件容器（Base URL 输入框左侧）
 *  - [data-role="llm-provider-toggle"]      紧凑「▾」收纳箭头按钮（aria-haspopup=listbox）
 *  - [data-role="llm-provider-menu-item"]   弹出菜单项（自定义 / DeepSeek；aria-selected 高亮）
 *  - [data-role="llm-provider-badge"]       Base URL 为 DeepSeek 地址时显示的徽标
 *  - [data-role="llm-model"]                模型名输入框
 *  - [data-role="llm-fetch-models"]         获取模型按钮
 *  - [data-role="llm-model-select"]         获取成功后的模型 id 下拉（默认 hidden；值对齐输入框）
 *  - [data-role="llm-api-key"]              API Key 输入框（type=password）
 *  - [data-role="llm-key-reveal"]           小眼睛；aria-pressed=true 表示明文态
 *  - [data-role="llm-key-hint"]             Key 掩码 / 已配置状态行
 *  - [data-role="llm-clear-key"]            清除 Key 按钮
 *  - [data-role="llm-config-status"]        配置区状态行（data-state=info|ok|error）
 *  - [data-role="llm-character-petname"]    Petname 输入框
 *  - [data-role="llm-character-prompt"]     角色提示词 textarea
 *  - [data-role="llm-persona-preset"]       应用内置「妹系」预设按钮（C-PERSONA-PRESET@1）
 *  - [data-role="llm-persona-status"]       预设应用/保存状态行（aria-live=polite）
 *  - [data-role="llm-text-style-hint"]     文字样式已整合到「文字样式」页的提示行
 *  - [data-role="llm-chat-prefs-status"]    角色设定/文字样式入口状态行（data-state=info|ok|error）
 *  - [data-role="llm-chat-log"]             只读聊天历史列表（textContent 渲染，≤50 条）
 *  - [data-role="llm-open-chat"]            打开聊天输入条按钮
 *  - [data-role="llm-clear-chat"]           清空设置页历史镜像按钮
 *  - [data-role="llm-chat-status"]          聊天区状态行
 *  - [data-role="llm-say"]                  单条回复上的「让桌宠说」按钮（发送函数存在时才渲染）
 *
 * 已移除：[data-role="llm-save"] 保存按钮（R3.4）、[data-role="llm-reveal-toggle"] 临时显示复选框（R3.4）、
 *         独立的 DeepSeek 预设按钮（已改为 llm-provider-select 收纳箭头 + 弹出菜单）、
 *         内联气泡文字颜色/字体控件（已迁到设置窗「文字样式」页）、
 *         [data-role="llm-chat-input"] / [data-role="llm-send"] 设置页内聊天发送路径（迁移到悬浮输入条）。
 */

import { registerMessages, t, onLanguageChange, applyI18n, getLang } from '../i18n/index.js';

const STYLE_ID = 'pet-llm-tab-style';

/** Base URL 合法性：非空时必须 http(s)://（R2.3） */
const HTTP_URL_RE = /^https?:\/\/\S+$/i;
/** 前端兜底脱敏：Bearer 令牌与常见 key 形态（R11.2） */
const BEARER_RE = /Bearer\s+[^\s"']+/gi;
const KEY_LIKE_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;

const TEXT_TITLE_CONFIG = 'OpenAI 兼容配置';
const TEXT_TITLE_PREFS = '角色设定';
const TEXT_TITLE_CHAT = '对话历史（只读）';
const TEXT_LABEL_BASE_URL = 'Base URL';
const TEXT_LABEL_MODEL = '模型名';
const TEXT_LABEL_KEY = 'API Key';
/** DeepSeek 预设地址（同时作为 Base URL 占位提示，AC4.2） */
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const TEXT_PLACEHOLDER_BASE_URL = DEEPSEEK_BASE_URL;
const TEXT_PLACEHOLDER_MODEL = '例如：deepseek-chat';
const TEXT_KEY_UNSET = '未配置 API Key（保存后仅显示掩码）';
const TEXT_CLEAR_KEY = '清除 Key';
const TEXT_PROVIDER_LABEL = '模型提供商';
const TEXT_PROVIDER_CUSTOM = '自定义';
const TEXT_PROVIDER_DEEPSEEK = 'DeepSeek';
/** 下拉取值（与 <option value> 一一对应） */
const PROVIDER_CUSTOM = '';
const PROVIDER_DEEPSEEK = 'deepseek';
const TEXT_BADGE_DEEPSEEK = 'DeepSeek';
const TEXT_FETCH_MODELS = '获取模型';
const TEXT_FETCHING = '获取中…';
const TEXT_FETCH_UNSUPPORTED = '当前外壳未提供获取模型能力';
const TEXT_FETCH_EMPTY = '未获取到模型';
const TEXT_FETCH_FAIL = '获取模型列表失败';
const TEXT_FETCH_FAIL_PREFIX = '获取模型失败：';
const TEXT_FETCH_COUNT = '获取到 {count} 个模型';
const TEXT_MODEL_NOT_IN_LIST = '当前模型不在候选列表';
const TEXT_MODEL_SELECT_PLACEHOLDER = '当前值不在列表';
const TEXT_MODEL_SELECT_EMPTY = '请选择模型';
const TEXT_CLEAR_CHAT = '清空记录';
const TEXT_SAY = '让桌宠说';
const TEXT_KEY_REVEAL_SHOW = '显示明文';
const TEXT_KEY_REVEAL_HIDE = '隐藏明文';

const TEXT_LABEL_PETNAME = 'Petname（桌宠名字）';
const TEXT_LABEL_PROMPT = '角色提示词（System Prompt）';
const TEXT_PLACEHOLDER_PETNAME = '例如：Moe';
const TEXT_PLACEHOLDER_PROMPT = '描述桌宠的角色、语气与回复风格（可留空）';
const TEXT_PREFS_UNSUPPORTED = '当前外壳未提供角色配置接口。';
const TEXT_PREFS_READONLY = '当前外壳不支持保存角色配置。';
const TEXT_PREFS_READING = '正在读取角色设定…';
const TEXT_PREFS_LOADED = '角色设定已加载。';
const TEXT_PREFS_LOAD_FAIL_PREFIX = '读取角色设定失败：';
const TEXT_PREFS_SAVING = '正在保存角色设定…';
const TEXT_PREFS_OK = '角色设定已保存。';

/**
 * 「小眼睛」图标（线性风格，currentColor 描边，不使用 emoji）：
 * ICON_EYE = 明文可见；ICON_EYE_OFF = 已隐藏（眼睛 + 斜杆）。
 */
const ICON_EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 12S5.8 5.5 12 5.5 21.8 12 21.8 12 18.2 18.5 12 18.5 2.2 12 2.2 12z"/><circle cx="12" cy="12" r="3.2"/></svg>';
const ICON_EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M6.7 6.9C3.7 8.8 2.2 12 2.2 12s3.6 6.5 9.8 6.5c1.7 0 3.2-.4 4.6-1.1"/><path d="M9.9 5.8c.7-.2 1.4-.3 2.1-.3 6.2 0 9.8 6.5 9.8 6.5s-.8 1.5-2.3 3"/><path d="M9.9 9.9a3 3 0 004.2 4.2"/></svg>';
const TEXT_PREFS_FAIL = '保存角色设定失败，请稍后重试。';

/**
 * 内置「妹系」沉浸式角色预设（C-PERSONA-PRESET@1，必须逐字使用）。
 * 文本保留 `{petName}` 占位符，由发送侧在组装 system 消息时替换；
 * 应用后仍可继续编辑，并走既有角色设定自动保存（仅提交 systemPrompt）。
 */
const PERSONA_PRESET_ZH = '你叫{petName}，是一个有真实身体、生活在现实世界里的妹妹。你和用户一起生活，会感到困倦、开心、害羞，也会做现实中的事（吃饭、散步、看电视、抱抱）。请不要自称 AI、模型或程序，也不要解释自己是虚拟角色。用自然、亲近、略带撒娇的语气聊天；回答不加 emoji，可以用颜文字；不要用 1、2、3 编号式总结。内容保持 SFW。';
const PERSONA_PRESET_EN = 'Your name is {petName}; you are a little sister with a real body living in the real world. You live together with the user, feel sleepy, happy, and shy, and do real things (eating, walking, watching TV, hugging). Never call yourself an AI, model, or program, and do not explain that you are a virtual character. Chat in a natural, close, slightly spoiled tone; no emoji, kaomoji are okay, and no numbered summaries. Keep everything SFW.';
const TEXT_PERSONA_APPLY = '应用妹系预设';
const TEXT_PERSONA_APPLIED = '已应用妹系预设，可继续编辑';
const TEXT_PERSONA_SAVE_FAILED = '预设已填入，但保存失败，请稍后重试。';

/** 文字样式设置位于设置窗左侧「文字样式」页（不再打开独立窗口） */
const TEXT_TEXT_STYLE_MOVED = '文字样式设置见设置窗左侧「文字样式」页。';
const TEXT_OPEN_CHAT = '打开聊天输入条';
const TEXT_OPEN_CHAT_OK = '已打开聊天输入条。';
const TEXT_OPEN_CHAT_FAIL = '无法打开聊天输入条。';
const TEXT_OPEN_CHAT_UNSUPPORTED = '当前外壳未提供聊天输入条。';
const TEXT_CHAT_LOG_UNSUPPORTED = '当前外壳未提供聊天记录同步。';
const TEXT_CHAT_LOG_EMPTY = '暂无聊天记录。';
const TEXT_CHAT_LOG_SYNCING = '正在同步聊天记录…';
const TEXT_CHAT_SYNCED = '已同步 {count} 条聊天记录。';
const TEXT_CHAT_MIRROR_CLEARED = '已清空设置页镜像；桌面气泡历史由主窗口维护。';
const TEXT_CHAT_SENDING = '正在发送到桌宠…';

const TEXT_UNSUPPORTED_BROWSER = '浏览器预览模式下大模型功能不可用，请使用桌面应用。';
const TEXT_UNSUPPORTED_SHELL = '当前外壳未提供大模型接口（后端未就绪或版本过旧）。';
const TEXT_LOADED = '配置已加载；API Key 仅显示掩码。';
const TEXT_LOAD_FAIL_PREFIX = '读取大模型配置失败：';
const TEXT_AUTOSAVE_SAVING = '正在自动保存…';
const TEXT_AUTOSAVE_OK = '已自动保存';
const TEXT_AUTOSAVE_FAIL = '自动保存失败，请稍后重试。';
const TEXT_SAVE_INVALID_URL = 'Base URL 需以 http:// 或 https:// 开头。';
const TEXT_SAVE_ERROR_PREFIX = '保存失败：';
const TEXT_CLEAR_KEY_OK = 'API Key 已清除。';
const TEXT_CLEAR_KEY_FAIL = '清除 API Key 失败，请稍后重试。';
const TEXT_CLEAR_KEY_INPUT_CLEARED = '已清空当前输入；已保存的 Key 未变。';
const TEXT_SAY_SENT = '已发送到桌宠。';
const TEXT_SAY_FAIL_PREFIX = '发送到桌宠失败：';

/** 自动保存防抖：input 停稳后提交（AC2.2） */
const AUTOSAVE_DEBOUNCE_MS = 600;
/** 角色设定防抖（C-CHAT-PREFS@1） */
const CHAT_PREFS_DEBOUNCE_MS = 400;
/** 设置页只读历史镜像最多渲染条数（C-CHAT-BUS@1） */
const CHAT_LOG_MAX_MESSAGES = 50;

/** 角色设定默认值（仅本页负责的 2 字段；气泡样式由文字样式窗负责） */
const DEFAULT_CHAT_PREFS = Object.freeze({
  petName: 'Moe',
  systemPrompt: ''
});
/** setChatPrefs 白名单字段（本页仅提交这 2 个；顺序固定） */
const CHAT_PREFS_FIELDS = ['petName', 'systemPrompt'];

/**
 * 本页 i18n 字典（注册 `llm.*` 键）。
 * 中文值直接复用上方常量，避免双份维护；英文为对应用户文案。
 */
const LLM_MESSAGES = {
  zh: {
    'llm.title.config': TEXT_TITLE_CONFIG,
    'llm.title.prefs': TEXT_TITLE_PREFS,
    'llm.title.chat': TEXT_TITLE_CHAT,
    'llm.label.baseUrl': TEXT_LABEL_BASE_URL,
    'llm.label.model': TEXT_LABEL_MODEL,
    'llm.label.key': TEXT_LABEL_KEY,
    'llm.placeholder.model': TEXT_PLACEHOLDER_MODEL,
    'llm.provider.label': TEXT_PROVIDER_LABEL,
    'llm.provider.custom': TEXT_PROVIDER_CUSTOM,
    'llm.provider.deepseek': TEXT_PROVIDER_DEEPSEEK,
    'llm.fetch.button': TEXT_FETCH_MODELS,
    'llm.fetch.fetching': TEXT_FETCHING,
    'llm.fetch.unsupported': TEXT_FETCH_UNSUPPORTED,
    'llm.fetch.empty': TEXT_FETCH_EMPTY,
    'llm.fetch.fail': TEXT_FETCH_FAIL,
    'llm.fetch.failPrefix': TEXT_FETCH_FAIL_PREFIX,
    'llm.fetch.count': TEXT_FETCH_COUNT,
    'llm.model.notInList': TEXT_MODEL_NOT_IN_LIST,
    'llm.model.selectPlaceholder': TEXT_MODEL_SELECT_PLACEHOLDER,
    'llm.model.selectEmpty': TEXT_MODEL_SELECT_EMPTY,
    'llm.key.unset': TEXT_KEY_UNSET,
    'llm.key.clear': TEXT_CLEAR_KEY,
    'llm.key.revealShow': TEXT_KEY_REVEAL_SHOW,
    'llm.key.revealHide': TEXT_KEY_REVEAL_HIDE,
    'llm.key.savedMasked': '已保存：{mask}（点击眼睛可查看明文）',
    'llm.key.saved': '已配置 API Key（点击眼睛可查看明文）',
    'llm.key.revealFail': '无法读取明文 Key，请重新输入后保存',
    'llm.key.placeholderSavedMasked': '已保存；留空则保持不变',
    'llm.key.placeholderSaved': '已配置；留空则保持不变',
    'llm.key.placeholderInput': '输入 API Key（仅提交后端保存）',
    'llm.key.unavailablePrefix': '不可用：',
    'llm.chat.clear': TEXT_CLEAR_CHAT,
    'llm.say': TEXT_SAY,
    'llm.petName.label': TEXT_LABEL_PETNAME,
    'llm.prompt.label': TEXT_LABEL_PROMPT,
    'llm.petName.placeholder': TEXT_PLACEHOLDER_PETNAME,
    'llm.prompt.placeholder': TEXT_PLACEHOLDER_PROMPT,
    'llm.prefs.unsupported': TEXT_PREFS_UNSUPPORTED,
    'llm.prefs.readonly': TEXT_PREFS_READONLY,
    'llm.prefs.reading': TEXT_PREFS_READING,
    'llm.prefs.loaded': TEXT_PREFS_LOADED,
    'llm.prefs.loadFailPrefix': TEXT_PREFS_LOAD_FAIL_PREFIX,
    'llm.prefs.saving': TEXT_PREFS_SAVING,
    'llm.prefs.ok': TEXT_PREFS_OK,
    'llm.prefs.fail': TEXT_PREFS_FAIL,
    'llm.persona.apply': TEXT_PERSONA_APPLY,
    'llm.persona.applied': TEXT_PERSONA_APPLIED,
    'llm.persona.saveFailed': TEXT_PERSONA_SAVE_FAILED,
    'llm.textStyle.moved': TEXT_TEXT_STYLE_MOVED,
    'llm.openChat.button': TEXT_OPEN_CHAT,
    'llm.openChat.ok': TEXT_OPEN_CHAT_OK,
    'llm.openChat.fail': TEXT_OPEN_CHAT_FAIL,
    'llm.openChat.unsupported': TEXT_OPEN_CHAT_UNSUPPORTED,
    'llm.chatLog.unsupported': TEXT_CHAT_LOG_UNSUPPORTED,
    'llm.chatLog.empty': TEXT_CHAT_LOG_EMPTY,
    'llm.chatLog.syncing': TEXT_CHAT_LOG_SYNCING,
    'llm.chatLog.synced': TEXT_CHAT_SYNCED,
    'llm.chatMirror.cleared': TEXT_CHAT_MIRROR_CLEARED,
    'llm.chat.sending': TEXT_CHAT_SENDING,
    'llm.say.sent': TEXT_SAY_SENT,
    'llm.say.failPrefix': TEXT_SAY_FAIL_PREFIX,
    'llm.unsupported.browser': TEXT_UNSUPPORTED_BROWSER,
    'llm.unsupported.shell': TEXT_UNSUPPORTED_SHELL,
    'llm.status.loaded': TEXT_LOADED,
    'llm.status.loadFailPrefix': TEXT_LOAD_FAIL_PREFIX,
    'llm.autosave.saving': TEXT_AUTOSAVE_SAVING,
    'llm.autosave.ok': TEXT_AUTOSAVE_OK,
    'llm.autosave.fail': TEXT_AUTOSAVE_FAIL,
    'llm.save.invalidUrl': TEXT_SAVE_INVALID_URL,
    'llm.save.errorPrefix': TEXT_SAVE_ERROR_PREFIX,
    'llm.clearKey.ok': TEXT_CLEAR_KEY_OK,
    'llm.clearKey.fail': TEXT_CLEAR_KEY_FAIL,
    'llm.clearKey.inputCleared': TEXT_CLEAR_KEY_INPUT_CLEARED
  },
  en: {
    'llm.title.config': 'OpenAI-compatible configuration',
    'llm.title.prefs': 'Character settings',
    'llm.title.chat': 'Chat history (read-only)',
    'llm.label.baseUrl': 'Base URL',
    'llm.label.model': 'Model',
    'llm.label.key': 'API Key',
    'llm.placeholder.model': 'e.g. deepseek-chat',
    'llm.provider.label': 'Model provider',
    'llm.provider.custom': 'Custom',
    'llm.provider.deepseek': 'DeepSeek',
    'llm.fetch.button': 'Fetch models',
    'llm.fetch.fetching': 'Fetching…',
    'llm.fetch.unsupported': 'This shell does not support fetching models',
    'llm.fetch.empty': 'No models returned',
    'llm.fetch.fail': 'Failed to fetch the model list',
    'llm.fetch.failPrefix': 'Failed to fetch models: ',
    'llm.fetch.count': 'Fetched {count} model(s)',
    'llm.model.notInList': 'Current model is not in the candidate list',
    'llm.model.selectPlaceholder': 'Current value not in list',
    'llm.model.selectEmpty': 'Select a model',
    'llm.key.unset': 'No API key configured (only a mask is shown after saving)',
    'llm.key.clear': 'Clear key',
    'llm.key.revealShow': 'Show plain text',
    'llm.key.revealHide': 'Hide plain text',
    'llm.key.savedMasked': 'Saved: {mask} (click the eye to show plain text)',
    'llm.key.saved': 'API key configured (click the eye to show plain text)',
    'llm.key.revealFail': 'Unable to read the plaintext key; enter it again and save',
    'llm.key.placeholderSavedMasked': 'Saved; leave blank to keep it',
    'llm.key.placeholderSaved': 'Configured; leave blank to keep it',
    'llm.key.placeholderInput': 'Enter an API key (sent to the backend only)',
    'llm.key.unavailablePrefix': 'Unavailable: ',
    'llm.chat.clear': 'Clear history',
    'llm.say': 'Make pet say',
    'llm.petName.label': 'Petname (pet name)',
    'llm.prompt.label': 'System prompt',
    'llm.petName.placeholder': 'e.g. Moe',
    'llm.prompt.placeholder': 'Describe the pet character, tone and reply style (optional)',
    'llm.prefs.unsupported': 'This shell does not provide chat preference APIs.',
    'llm.prefs.readonly': 'This shell cannot save chat preferences.',
    'llm.prefs.reading': 'Loading character settings…',
    'llm.prefs.loaded': 'Character settings loaded.',
    'llm.prefs.loadFailPrefix': 'Failed to load character settings: ',
    'llm.prefs.saving': 'Saving character settings…',
    'llm.prefs.ok': 'Character settings saved.',
    'llm.prefs.fail': 'Failed to save character settings, please retry.',
    'llm.persona.apply': 'Apply imouto preset',
    'llm.persona.applied': 'Imouto preset applied; you can keep editing',
    'llm.persona.saveFailed': 'Preset filled in, but saving failed. Please retry.',
    'llm.textStyle.moved': 'Text style settings are in the "Text Style" tab on the left.',
    'llm.openChat.button': 'Open chat input bar',
    'llm.openChat.ok': 'Chat input bar opened.',
    'llm.openChat.fail': 'Failed to open the chat input bar.',
    'llm.openChat.unsupported': 'This shell does not provide a chat input bar.',
    'llm.chatLog.unsupported': 'This shell does not provide chat history sync.',
    'llm.chatLog.empty': 'No chat history.',
    'llm.chatLog.syncing': 'Syncing chat history…',
    'llm.chatLog.synced': 'Synced {count} chat message(s).',
    'llm.chatMirror.cleared': 'Settings mirror cleared; bubble history is maintained by the main window.',
    'llm.chat.sending': 'Sending to pet…',
    'llm.say.sent': 'Sent to pet.',
    'llm.say.failPrefix': 'Failed to send to pet: ',
    'llm.unsupported.browser': 'LLM features are unavailable in browser preview; please use the desktop app.',
    'llm.unsupported.shell': 'This shell does not provide LLM APIs (backend not ready or outdated).',
    'llm.status.loaded': 'Configuration loaded; the API key is shown only as a mask.',
    'llm.status.loadFailPrefix': 'Failed to load LLM configuration: ',
    'llm.autosave.saving': 'Auto-saving…',
    'llm.autosave.ok': 'Auto-saved',
    'llm.autosave.fail': 'Auto-save failed, please retry.',
    'llm.save.invalidUrl': 'Base URL must start with http:// or https://.',
    'llm.save.errorPrefix': 'Save failed: ',
    'llm.clearKey.ok': 'API key cleared.',
    'llm.clearKey.fail': 'Failed to clear the API key, please retry.',
    'llm.clearKey.inputCleared': 'Current input cleared; the saved key is unchanged.'
  }
};

registerMessages(LLM_MESSAGES);

/** 创建带类名与文本的元素 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/**
 * 取当前语言文案（缺失时回退中文常量）。
 * @param {string} key i18n 键
 * @param {string} fallback 中文兜底
 * @param {Record<string, string|number>} [params] 插值参数
 * @returns {string}
 */
function tr(key, fallback, params) {
  return t(key, params, fallback);
}

/**
 * 构造一个可随语言切换重绘的状态文案规格（供 setStatus 使用）。
 * @param {string} key i18n 键
 * @param {string} fallback 中文兜底
 * @param {Record<string, string|number>} [params]
 * @returns {{key:string,fallback:string,params?:Record<string,string|number>}}
 */
function msg(key, fallback, params) {
  return params ? { key, fallback, params } : { key, fallback };
}

/**
 * 创建带 `data-i18n` 绑定的元素：初始文案用当前语言，语言切换时由 applyI18n 更新。
 * @param {string} tag
 * @param {string|undefined} className
 * @param {string} key i18n 键
 * @param {string} fallback 中文兜底
 * @returns {HTMLElement}
 */
function eli(tag, className, key, fallback) {
  const node = el(tag, className, tr(key, fallback));
  node.dataset.i18n = key;
  return node;
}

/** 把任意异常转为可读文案（外壳侧错误可能是字符串或对象） */
function toErrorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return String(err);
}

/**
 * 兜底脱敏：即使后端已脱敏，也不允许任何 Key / Authorization 片段进入 UI 或日志。
 * 不截断文本（用于模型回复正文）。
 *
 * @param {string} text
 * @returns {string}
 */
function redactSecrets(text) {
  const raw = typeof text === 'string' ? text : String(text == null ? '' : text);
  return raw.replace(BEARER_RE, 'Bearer [已隐藏]').replace(KEY_LIKE_RE, '[已隐藏]');
}

/**
 * 状态行/错误提示用文案：脱敏并截断，避免超长错误撑破布局。
 *
 * @param {string} text
 * @returns {string}
 */
function sanitizeText(text) {
  return redactSecrets(text).slice(0, 400);
}

/** 判断某 URL 是否为 DeepSeek 地址（用于来源徽标，AC4.2） */
function isDeepSeekBaseUrl(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return /(^|\.)deepseek\.com$/i.test(parsed.hostname);
  } catch (err) {
    // 输入尚未构成完整 URL 时退化为子串匹配
    return /deepseek\.com/i.test(raw);
  }
}

/**
 * 注入本页签专用样式（幂等；仅作用于 .llm-* 类，避免影响其它页签）。
 * 颜色全部走 `var(--llm-*, <原深色 fallback>)` / `var(--text-dim, ...)`，
 * 从而随主题（C-THEME@1.5）切换；不新增硬编码正文色。
 */
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
  .llm-tab { display: flex; flex-direction: column; gap: 16px; color: inherit; }
  .llm-block { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 8px; }
  .llm-block-title { font-weight: 600; font-size: 14px; color: inherit; }
  .llm-field { display: flex; flex-direction: column; gap: 4px; }
  .llm-field > span { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  .llm-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .llm-inline > input { flex: 1 1 200px; min-width: 0; }
  .llm-base-row { flex-wrap: nowrap; align-items: stretch; }
  .llm-base-row > input { flex: 1 1 160px; min-width: 0; }
  .llm-provider { position: relative; flex: 0 0 auto; display: flex; align-items: stretch; }
  .llm-provider-toggle { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; width: 30px; min-width: 30px; padding: 0; font: inherit; line-height: 1; color: inherit; background: var(--llm-input-bg, rgba(0, 0, 0, 0.28)); border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .llm-provider-toggle:hover:not([disabled]) { background: var(--llm-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .llm-provider-toggle:focus { outline: 2px solid var(--llm-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  .llm-provider-toggle[disabled] { opacity: 0.55; cursor: not-allowed; }
  .llm-provider-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 20; min-width: 120px; padding: 4px; display: flex; flex-direction: column; gap: 2px; background: var(--llm-menu-bg, var(--llm-input-bg, rgba(24, 24, 28, 0.98))); border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28); }
  .llm-provider-menu[hidden] { display: none; }
  .llm-provider-menu-item { display: block; width: 100%; text-align: left; padding: 6px 10px; font: inherit; color: inherit; background: transparent; border: 0; border-radius: 4px; cursor: pointer; }
  .llm-provider-menu-item:hover { background: var(--llm-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .llm-provider-menu-item--active { background: var(--llm-btn-bg, rgba(127, 127, 127, 0.14)); font-weight: 600; }
  .llm-field input, .llm-field textarea, .llm-model-select { box-sizing: border-box; width: 100%; padding: 6px 8px; font: inherit; color: inherit; background: var(--llm-input-bg, rgba(0, 0, 0, 0.28)); border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; }
  .llm-field input:focus, .llm-field textarea:focus, .llm-model-select:focus { outline: 2px solid var(--llm-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  .llm-field input[disabled], .llm-field textarea[disabled], .llm-model-select[disabled] { opacity: 0.55; cursor: not-allowed; }
  .llm-field textarea { min-height: 64px; resize: vertical; }

  .llm-hint { font-size: 12px; color: var(--text-dim, #9aa0b3); word-break: break-all; }
  .llm-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .llm-btn { padding: 5px 12px; font: inherit; color: inherit; background: var(--llm-btn-bg, rgba(127, 127, 127, 0.14)); border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .llm-btn:hover:not([disabled]) { background: var(--llm-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .llm-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
  .llm-key-row { display: flex; align-items: center; gap: 8px; }
  .llm-key-row > input { flex: 1 1 auto; min-width: 0; }
  .llm-eye { padding: 4px 10px; font: inherit; line-height: 1; color: inherit; background: var(--llm-btn-bg, rgba(127, 127, 127, 0.14)); border: 1px solid var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .llm-eye svg { display: block; width: 16px; height: 16px; }
  .llm-eye:hover:not([disabled]) { background: var(--llm-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .llm-eye[disabled] { opacity: 0.5; cursor: not-allowed; }
  .llm-provider-badge { display: inline-block; padding: 1px 8px; font-size: 11px; line-height: 18px; border-radius: 10px; color: var(--llm-ok, #2f9e44); border: 1px solid var(--llm-ok, #2f9e44); background: transparent; }
  .llm-provider-badge[hidden] { display: none; }
  .llm-model-select[hidden] { display: none; }
  .llm-status { font-size: 12px; min-height: 16px; word-break: break-word; }
  .llm-status[data-state="ok"] { color: var(--llm-ok, #2f9e44); }
  .llm-status[data-state="error"] { color: var(--llm-error, #e03131); }
  .llm-chat-log { display: flex; flex-direction: column; gap: 8px; min-height: 132px; max-height: 280px; overflow-y: auto; padding: 8px; border: 1px dashed var(--llm-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; }
  .llm-msg { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
  .llm-msg-role { font-size: 11px; color: var(--text-dim, #9aa0b3); }
  .llm-msg-body { white-space: pre-wrap; word-break: break-word; }
  .llm-msg-user .llm-msg-body { opacity: 0.9; }
  .llm-msg-actions { display: flex; gap: 6px; }
  .llm-notice { font-size: 12px; color: var(--llm-error, #e03131); white-space: pre-wrap; word-break: break-word; }

  .llm-empty { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  `;
  (document.head || document.documentElement).appendChild(style);
}

/** 校验后端返回的掩码是否可信：只接受契约格式（含 * 且长度受限），否则不展示 */
function safeMaskedValue(masked) {
  if (typeof masked !== 'string' || !masked) return '';
  if (masked.indexOf('*') === -1 || masked.length > 24) return '';
  return masked;
}

/** 按 Unicode 字符数截断（避免 emoji/中文被按 UTF-16 拆坏） */
function truncateChars(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/** petName：trim → 空回退 Moe → 32 字符 → 控制字符替换为空格（C-CHAT-PREFS@1） */
function normalizePetName(value) {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const bounded = truncateChars(cleaned, 32).trim();
  return bounded.length > 0 ? bounded : DEFAULT_CHAT_PREFS.petName;
}

/** systemPrompt：保留换行，trim 仅用于判空，超过 8000 字符截断；空允许 */
function normalizeSystemPrompt(value) {
  const raw = typeof value === 'string' ? value : '';
  return truncateChars(raw, 8000);
}

/**
 * 前端兜底归一化本页负责的角色设定（仅 petName / systemPrompt）。
 * 气泡颜色/字体/字号归文字样式窗负责，本页不再读写。
 *
 * @param {object|null|undefined} input
 * @returns {{petName:string, systemPrompt:string}}
 */
function normalizeChatPrefs(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    petName: normalizePetName(src.petName),
    systemPrompt: normalizeSystemPrompt(src.systemPrompt)
  };
}

/**
 * @typedef {Object} LlmTabDeps
 * @property {object} [bridge]  bridge.js 导出的桥对象
 *   （需提供 getLlmConfig / setLlmConfig / sendSettingsCommand / listLlmModels；
 *    可选 getChatPrefs / setChatPrefs / openChatInputWindow / onChatLog）
 */

/**
 * 创建「大模型」页签。
 *
 * @param {HTMLElement} container 设置页壳提供的 `#tab-llm` 空容器
 * @param {LlmTabDeps} [deps]
 * @returns {{ dispose: () => void }}
 */
export function createLlmTab(container, deps) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('[llmTab] container 必须是可挂载的 HTMLElement');
  }

  const cfgDeps = deps && typeof deps === 'object' ? deps : {};
  const bridgeObj = cfgDeps.bridge && typeof cfgDeps.bridge === 'object' ? cfgDeps.bridge : null;
  const runtime = bridgeObj && typeof bridgeObj.runtime === 'string' ? bridgeObj.runtime : 'unknown';

  // 能力探测：缺失即降级（R10.2），不臆造外壳专有分支
  const hasGetConfig = !!bridgeObj && typeof bridgeObj.getLlmConfig === 'function';
  const hasSetConfig = !!bridgeObj && typeof bridgeObj.setLlmConfig === 'function';
  const hasSay = !!bridgeObj && typeof bridgeObj.sendSettingsCommand === 'function';
  const hasListModels = !!bridgeObj && typeof bridgeObj.listLlmModels === 'function';
  const hasGetChatPrefs = !!bridgeObj && typeof bridgeObj.getChatPrefs === 'function';
  const hasSetChatPrefs = !!bridgeObj && typeof bridgeObj.setChatPrefs === 'function';
  const hasOpenChat = !!bridgeObj && typeof bridgeObj.openChatInputWindow === 'function';
  const hasOnChatLog = !!bridgeObj && typeof bridgeObj.onChatLog === 'function';

  const configAvailable = runtime !== 'browser' && hasGetConfig && hasSetConfig;
  /** 角色设定可回显（浏览器降级，避免误报后端就绪） */
  const chatPrefsReadable = runtime !== 'browser' && hasGetChatPrefs;
  /** 角色设定可编辑保存 */
  const chatPrefsWritable = chatPrefsReadable && hasSetChatPrefs;

  /** 大模型接口不可用提示（随语言切换） */
  const unsupportedKey = runtime === 'browser' ? 'llm.unsupported.browser' : 'llm.unsupported.shell';
  const unsupportedFallback = runtime === 'browser' ? TEXT_UNSUPPORTED_BROWSER : TEXT_UNSUPPORTED_SHELL;

  // ---------------- 模块状态（不含明文 Key 的持久副本） ----------------
  /** 最近一次后端配置视图：仅 baseUrl / model / hasKey / apiKeyMasked（安全字段） */
  let lastConfig = { baseUrl: '', model: '', hasKey: false, apiKeyMasked: '' };
  /** 配置读取序号：防止旧响应覆盖新响应 */
  let loadSeq = 0;
  /** 自动保存串行标志：同一时刻最多一次 setLlmConfig（AC2.2） */
  let saveInFlight = false;
  /** 保存进行期间又有新变更：完成后合并提交一次 */
  let pendingDirty = false;
  /** 等待「保存链」结束的 flush 等待者 */
  let idleResolvers = [];
  /** 保存链最终结果（供并发 flush 返回） */
  let drainResult = true;
  /** 最近一次「已保存」快照签名（去重；仅内存，不落日志/store） */
  let lastSavedSig = '__init__';
  /** input 防抖计时器 */
  let debounceTimer = null;
  /** 清除 Key 进行中 */
  let clearBusy = false;
  /** 获取模型进行中 */
  let fetchBusy = false;
  /** 明文态（会话级，不持久化；无超时） */
  let keyRevealed = false;
  /**
   * 输入框当前「展示的已保存 Key」原值（掩码或明文）。
   * 与 keyInput.value 相等即表示展示态（非用户新输入），保存差分必须忽略它。
   */
  let storedDisplayValue = '';
  /** 已保存 Key 的明文缓存（仅在用户点眼睛后填充；保存/清除即失效） */
  let plainKeyCache = '';
  /** 事件绑定记录，便于 dispose 精确解绑 */
  const listeners = [];

  /** 最近一次后端角色设定（前端归一化后；用于差分与回显） */
  let lastChatPrefs = { ...DEFAULT_CHAT_PREFS };
  /** 角色设定读取序号 */
  let prefsLoadSeq = 0;
  /** 角色设定防抖计时器 */
  let prefsTimer = null;
  /** 角色设定保存进行中 */
  let prefsSaveInFlight = false;
  /** 保存期间又有变更：完成后补存一次 */
  let prefsPending = false;
  /** 角色设定保存链最终结果（供并发等待者返回） */
  let prefsDrainResult = true;
  /** 等待角色设定保存链结束的等待者 */
  let prefsIdleResolvers = [];
  /** 用户已编辑角色设定：回显时不覆盖输入 */
  let prefsDirty = false;
  /** onChatLog 取消函数 */
  let unsubscribeChatLog = null;
  /** 语言变化取消订阅函数 */
  let unsubscribeLanguage = null;
  /** 最近一次获取到的模型候选（语言切换时重绘下拉占位文案） */
  let lastModels = [];
  /** 聊天历史镜像（仅渲染，不持久化、不写日志） */
  let chatMirror = [];

  let destroyed = false;

  ensureStyle();

  // ---------------- DOM 结构 ----------------

  const root = el('div', 'llm-tab');
  root.dataset.role = 'llm-section';

  // —— 配置区 ——
  const configBlock = el('div', 'llm-block');
  configBlock.appendChild(eli('div', 'llm-block-title', 'llm.title.config', TEXT_TITLE_CONFIG));

  // Base URL（标题「Base URL」，AC4.1）
  const baseUrlField = el('label', 'llm-field');
  baseUrlField.appendChild(eli('span', undefined, 'llm.label.baseUrl', TEXT_LABEL_BASE_URL));
  const baseUrlInline = el('div', 'llm-inline llm-base-row');
  // 收纳箭头控件：Base URL 输入框左侧的紧凑「▾」按钮 + 弹出菜单（自定义 / DeepSeek）
  const providerWrap = el('div', 'llm-provider');
  // 兼容既有验证与选择器：容器保留 data-role="llm-provider-select"
  providerWrap.dataset.role = 'llm-provider-select';
  const providerToggle = el('button', 'llm-provider-toggle', '▾');
  providerToggle.type = 'button';
  providerToggle.dataset.role = 'llm-provider-toggle';
  providerToggle.setAttribute('aria-haspopup', 'listbox');
  providerToggle.setAttribute('aria-expanded', 'false');
  providerToggle.setAttribute('aria-label', tr('llm.provider.label', TEXT_PROVIDER_LABEL));
  providerToggle.title = tr('llm.provider.label', TEXT_PROVIDER_LABEL);
  const providerMenu = el('div', 'llm-provider-menu');
  providerMenu.dataset.role = 'llm-provider-menu';
  providerMenu.setAttribute('role', 'listbox');
  providerMenu.hidden = true;
  /** 当前选中的提供商（''=自定义 / 'deepseek'） */
  let providerValue = PROVIDER_CUSTOM;
  const providerMenuItems = [];
  /** 创建菜单项并挂到菜单容器；value 同时作为高亮比对依据 */
  function createProviderMenuItem(value, labelKey, label) {
    const item = eli('button', 'llm-provider-menu-item', labelKey, label);
    item.type = 'button';
    item.dataset.role = 'llm-provider-menu-item';
    item.dataset.value = value;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    providerMenuItems.push(item);
    providerMenu.appendChild(item);
    return item;
  }
  createProviderMenuItem(PROVIDER_CUSTOM, 'llm.provider.custom', TEXT_PROVIDER_CUSTOM);
  createProviderMenuItem(PROVIDER_DEEPSEEK, 'llm.provider.deepseek', TEXT_PROVIDER_DEEPSEEK);
  providerWrap.appendChild(providerToggle);
  providerWrap.appendChild(providerMenu);
  const baseUrlInput = el('input');
  baseUrlInput.type = 'text';
  baseUrlInput.dataset.role = 'llm-base-url';
  baseUrlInput.placeholder = TEXT_PLACEHOLDER_BASE_URL;
  baseUrlInput.autocomplete = 'off';
  baseUrlInput.spellcheck = false;
  // 顺序：提供商控件 → Base URL 输入框（左箭头右输入）
  baseUrlInline.appendChild(providerWrap);
  baseUrlInline.appendChild(baseUrlInput);
  baseUrlField.appendChild(baseUrlInline);
  const providerBadge = eli('span', 'llm-provider-badge', 'llm.provider.deepseek', TEXT_BADGE_DEEPSEEK);
  providerBadge.dataset.role = 'llm-provider-badge';
  providerBadge.hidden = true;
  baseUrlField.appendChild(providerBadge);

  // 模型名 + 获取模型 + 候选下拉
  // 容器必须是 div（不能用 label）：<label> 会把内部点击转发给第一个可标签控件，
  // 导致原生 <select> 打开下拉后选项点击被吞（「打开即选中第一项、点击无反应」）。
  const modelField = el('div', 'llm-field');
  modelField.appendChild(eli('span', undefined, 'llm.label.model', TEXT_LABEL_MODEL));
  const modelInline = el('div', 'llm-inline');
  const modelInput = el('input');
  modelInput.type = 'text';
  modelInput.dataset.role = 'llm-model';
  modelInput.dataset.i18nPlaceholder = 'llm.placeholder.model';
  modelInput.placeholder = tr('llm.placeholder.model', TEXT_PLACEHOLDER_MODEL);
  modelInput.autocomplete = 'off';
  modelInput.spellcheck = false;
  const fetchBtn = el('button', 'llm-btn', tr('llm.fetch.button', TEXT_FETCH_MODELS));
  fetchBtn.type = 'button';
  fetchBtn.dataset.role = 'llm-fetch-models';
  modelInline.appendChild(modelInput);
  modelInline.appendChild(fetchBtn);
  modelField.appendChild(modelInline);
  const modelSelect = el('select', 'llm-model-select');
  modelSelect.dataset.role = 'llm-model-select';
  modelSelect.hidden = true;
  modelField.appendChild(modelSelect);

  // API Key + 小眼睛
  const keyField = el('label', 'llm-field');
  keyField.appendChild(eli('span', undefined, 'llm.label.key', TEXT_LABEL_KEY));
  const keyRow = el('div', 'llm-key-row');
  const keyInput = el('input');
  keyInput.type = 'password';
  keyInput.dataset.role = 'llm-api-key';
  // 避免浏览器/密码管理器自动填充明文或保存表单值
  keyInput.autocomplete = 'new-password';
  keyInput.spellcheck = false;
  keyInput.name = 'pet-llm-api-key';
  const keyRevealBtn = el('button', 'llm-eye');
  keyRevealBtn.innerHTML = ICON_EYE;
  keyRevealBtn.type = 'button';
  keyRevealBtn.dataset.role = 'llm-key-reveal';
  keyRevealBtn.setAttribute('aria-pressed', 'false');
  keyRevealBtn.setAttribute('aria-label', tr('llm.key.revealShow', TEXT_KEY_REVEAL_SHOW));
  keyRevealBtn.title = tr('llm.key.revealShow', TEXT_KEY_REVEAL_SHOW);
  keyRow.appendChild(keyInput);
  keyRow.appendChild(keyRevealBtn);
  keyField.appendChild(keyRow);

  const keyHint = el('div', 'llm-hint');
  keyHint.dataset.role = 'llm-key-hint';
  keyHint.textContent = tr('llm.key.unset', TEXT_KEY_UNSET);

  const actions = el('div', 'llm-actions');
  const clearKeyBtn = eli('button', 'llm-btn', 'llm.key.clear', TEXT_CLEAR_KEY);
  clearKeyBtn.type = 'button';
  clearKeyBtn.dataset.role = 'llm-clear-key';
  actions.appendChild(clearKeyBtn);

  const configStatus = el('div', 'llm-status');
  configStatus.dataset.role = 'llm-config-status';
  configStatus.dataset.state = 'info';
  configStatus.setAttribute('aria-live', 'polite');

  configBlock.appendChild(baseUrlField);
  configBlock.appendChild(modelField);
  configBlock.appendChild(keyField);
  configBlock.appendChild(keyHint);
  configBlock.appendChild(actions);
  configBlock.appendChild(configStatus);

  // —— 角色设定（C-CHAT-PREFS@1；气泡样式已迁出到独立文字样式窗） ——
  const prefsBlock = el('div', 'llm-block');
  prefsBlock.appendChild(eli('div', 'llm-block-title', 'llm.title.prefs', TEXT_TITLE_PREFS));

  const petNameField = el('div', 'llm-field');
  petNameField.appendChild(eli('span', undefined, 'llm.petName.label', TEXT_LABEL_PETNAME));
  const petNameInput = el('input');
  petNameInput.type = 'text';
  petNameInput.dataset.role = 'llm-character-petname';
  petNameInput.dataset.i18nPlaceholder = 'llm.petName.placeholder';
  petNameInput.placeholder = tr('llm.petName.placeholder', TEXT_PLACEHOLDER_PETNAME);
  petNameInput.maxLength = 32;
  petNameInput.autocomplete = 'off';
  petNameInput.spellcheck = false;
  petNameInput.value = DEFAULT_CHAT_PREFS.petName;
  petNameField.appendChild(petNameInput);

  const promptField = el('div', 'llm-field');
  promptField.appendChild(eli('span', undefined, 'llm.prompt.label', TEXT_LABEL_PROMPT));
  const promptInput = el('textarea');
  promptInput.dataset.role = 'llm-character-prompt';
  promptInput.dataset.i18nPlaceholder = 'llm.prompt.placeholder';
  promptInput.placeholder = tr('llm.prompt.placeholder', TEXT_PLACEHOLDER_PROMPT);
  promptInput.rows = 4;
  promptInput.spellcheck = false;
  promptField.appendChild(promptInput);

  // 内置「妹系」预设：一键填入当前语言的角色提示词（C-PERSONA-PRESET@1）
  const personaActions = el('div', 'llm-actions');
  const personaPresetBtn = eli('button', 'llm-btn', 'llm.persona.apply', TEXT_PERSONA_APPLY);
  personaPresetBtn.type = 'button';
  personaPresetBtn.dataset.role = 'llm-persona-preset';
  personaActions.appendChild(personaPresetBtn);

  const personaStatus = el('div', 'llm-status');
  personaStatus.dataset.role = 'llm-persona-status';
  personaStatus.dataset.state = 'info';
  personaStatus.setAttribute('aria-live', 'polite');

  // 文字样式已整合到设置窗「文字样式」页：不再有独立窗入口，仅保留一行提示
  const textStyleHint = eli('div', 'llm-hint', 'llm.textStyle.moved', TEXT_TEXT_STYLE_MOVED);

  const prefsStatus = el('div', 'llm-status');
  prefsStatus.dataset.role = 'llm-chat-prefs-status';
  prefsStatus.dataset.state = 'info';
  prefsStatus.setAttribute('aria-live', 'polite');

  prefsBlock.appendChild(petNameField);
  prefsBlock.appendChild(promptField);
  prefsBlock.appendChild(personaActions);
  prefsBlock.appendChild(personaStatus);
  prefsBlock.appendChild(textStyleHint);
  prefsBlock.appendChild(prefsStatus);

  // —— 聊天区（只读历史镜像；输入已迁移到悬浮输入条） ——
  const chatBlock = el('div', 'llm-block');
  chatBlock.appendChild(eli('div', 'llm-block-title', 'llm.title.chat', TEXT_TITLE_CHAT));

  const chatLog = el('div', 'llm-chat-log');
  chatLog.dataset.role = 'llm-chat-log';
  const chatEmpty = eli('div', 'llm-empty', 'llm.chatLog.empty', TEXT_CHAT_LOG_EMPTY);
  chatLog.appendChild(chatEmpty);

  const chatActions = el('div', 'llm-actions');
  const openChatBtn = eli('button', 'llm-btn', 'llm.openChat.button', TEXT_OPEN_CHAT);
  openChatBtn.type = 'button';
  openChatBtn.dataset.role = 'llm-open-chat';
  const clearChatBtn = eli('button', 'llm-btn', 'llm.chat.clear', TEXT_CLEAR_CHAT);
  clearChatBtn.type = 'button';
  clearChatBtn.dataset.role = 'llm-clear-chat';
  chatActions.appendChild(openChatBtn);
  chatActions.appendChild(clearChatBtn);

  const chatStatus = el('div', 'llm-status');
  chatStatus.dataset.role = 'llm-chat-status';
  chatStatus.dataset.state = 'info';
  chatStatus.setAttribute('aria-live', 'polite');

  chatBlock.appendChild(chatLog);
  chatBlock.appendChild(chatActions);
  chatBlock.appendChild(chatStatus);

  root.appendChild(configBlock);
  root.appendChild(prefsBlock);
  root.appendChild(chatBlock);
  container.appendChild(root);

  // ---------------- 工具函数 ----------------

  /** 状态行当前文案规格（node → string|{key,fallback,params}|function），语言切换时重绘 */
  const statusSpecs = new Map();

  /** 解析状态文案规格为字符串（未脱敏） */
  function resolveStatusSpec(spec) {
    if (typeof spec === 'function') return spec();
    if (spec && typeof spec === 'object' && typeof spec.key === 'string') {
      return t(spec.key, spec.params, spec.fallback);
    }
    return spec === null || spec === undefined ? '' : String(spec);
  }

  /**
   * 写入状态行（统一脱敏，禁止 Key 进入 UI）。
   *
   * @param {HTMLElement} node
   * @param {string|{key:string,fallback:string,params?:object}|Function} text
   *        文案字符串 / i18n 规格 / 返回文案的函数（后两者在语言切换时自动重绘）
   * @param {'info'|'ok'|'error'} state
   */
  function setStatus(node, text, state) {
    if (destroyed) return;
    statusSpecs.set(node, text);
    node.textContent = sanitizeText(resolveStatusSpec(text));
    node.dataset.state = state || 'info';
  }

  /** 语言切换后重绘所有状态行文案 */
  function refreshStatusText() {
    statusSpecs.forEach((spec, node) => {
      node.textContent = sanitizeText(resolveStatusSpec(spec));
    });
  }

  /** 绑定事件并记录，dispose 时统一解绑 */
  function on(target, type, handler) {
    target.addEventListener(type, handler);
    listeners.push({ target, type, handler });
  }

  /** 清理定时器（幂等） */
  function clearTimer(which) {
    if (which === 'debounce' && debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (which === 'prefs' && prefsTimer !== null) {
      clearTimeout(prefsTimer);
      prefsTimer = null;
    }
  }

  /**
   * 输入框当前是否在「展示已保存 Key」（掩码或明文），而非用户新输入。
   * 展示态的值不参与保存差分，否则会把掩码/明文当成新 Key 提交。
   */
  function isStoredDisplay() {
    return storedDisplayValue !== '' && keyInput.value === storedDisplayValue;
  }

  /** 当前用户实际新输入（展示态 → 视为空） */
  function currentKeyText() {
    return isStoredDisplay() ? '' : keyInput.value;
  }

  /** 当前表单快照签名：仅内存去重使用，绝不落日志/存储（含明文 Key 仅在比较时短暂存在） */
  function currentSig() {
    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();
    const keyText = currentKeyText();
    return JSON.stringify({ baseUrl, model, apiKey: keyText.length > 0 ? keyText : '' });
  }

  /** 计算需提交的局部差分（apiKey 省略=保持、空串=清除、非空=更新） */
  function buildPatch() {
    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();
    const keyText = currentKeyText();
    /** @type {{baseUrl?: string, model?: string, apiKey?: string}} */
    const patch = {};
    if (baseUrl !== (lastConfig.baseUrl || '')) patch.baseUrl = baseUrl;
    if (model !== (lastConfig.model || '')) patch.model = model;
    if (keyText.length > 0) patch.apiKey = keyText;
    return patch;
  }

  /** 刷新「小眼睛」可用态与明文/密码显示 */
  function applyRevealState() {
    // 展示态（掩码/明文都是字面文本）必须用 text；只有用户新输入才用 password 隐藏
    keyInput.type = (keyRevealed || isStoredDisplay()) ? 'text' : 'password';
    keyRevealBtn.setAttribute('aria-pressed', keyRevealed ? 'true' : 'false');
    const label = keyRevealed ? TEXT_KEY_REVEAL_HIDE : TEXT_KEY_REVEAL_SHOW;
    keyRevealBtn.setAttribute('aria-label', label);
    keyRevealBtn.title = label;
    keyRevealBtn.innerHTML = keyRevealed ? ICON_EYE : ICON_EYE_OFF;
  }

  /**
   * 按「已保存 Key」状态重绘输入框展示：未配置 → 空；隐藏态 → 固定 8 星掩码；
   * 明文态 → 明文（缓存缺失则回落掩码，保证不会出现空框）。
   */
  function syncStoredKeyDisplay() {
    const masked = safeMaskedValue(lastConfig.apiKeyMasked);
    const configured = lastConfig.hasKey === true || masked.length > 0;
    if (!configured) {
      storedDisplayValue = '';
      plainKeyCache = '';
      keyRevealed = false;
      keyInput.value = '';
      applyRevealState();
      return;
    }
    if (keyRevealed && plainKeyCache) {
      storedDisplayValue = plainKeyCache;
    } else {
      keyRevealed = false;
      storedDisplayValue = masked;
    }
    keyInput.value = storedDisplayValue;
    applyRevealState();
  }

  /**
   * 「小眼睛」：在固定 8 星掩码与明文之间切换。
   *
   * 明文只能由后端**显式回读**（用户点击才发生）；回读失败保持掩码并提示，
   * 绝不把失败信息里的任何细节写进日志。
   * @returns {Promise<void>}
   */
  async function handleToggleKeyReveal() {
    if (destroyed) return;
    if (keyRevealed) {
      // 回隐：展示态恢复掩码；用户新输入则仅切回 password
      keyRevealed = false;
      if (isStoredDisplay() || keyInput.value === '') syncStoredKeyDisplay();
      else applyRevealState();
      return;
    }
    const masked = safeMaskedValue(lastConfig.apiKeyMasked);
    const configured = lastConfig.hasKey === true || masked.length > 0;
    if (!configured || currentKeyText().length > 0) {
      // 未配置 / 用户正在输入新 Key：只切换输入可见性，绝不用已保存明文覆盖输入
      keyRevealed = true;
      applyRevealState();
      return;
    }
    if (!plainKeyCache) {
      keyRevealBtn.disabled = true;
      try {
        if (bridgeObj && typeof bridgeObj.getLlmApiKey === 'function') {
          plainKeyCache = await bridgeObj.getLlmApiKey();
        }
      } catch (_) {
        plainKeyCache = '';
      }
      if (destroyed) return;
      keyRevealBtn.disabled = !configAvailable;
    }
    if (!plainKeyCache) {
      setStatus(configStatus, msg('llm.key.revealFail', '无法读取明文 Key，请重新输入后保存'), 'error');
      return;
    }
    keyRevealed = true;
    storedDisplayValue = plainKeyCache;
    keyInput.value = plainKeyCache;
    applyRevealState();
  }

  /** 刷新 DeepSeek 来源徽标（AC4.2；按地址判断，与下拉选择解耦） */
  function refreshProviderBadge() {
    const isDeepSeek = isDeepSeekBaseUrl(baseUrlInput.value);
    providerBadge.hidden = !isDeepSeek;
  }

  /** 地址是否恰为 DeepSeek 预设地址（菜单回显/高亮依据） */
  function isDeepSeekPresetUrl(url) {
    return typeof url === 'string' && url.trim() === DEEPSEEK_BASE_URL;
  }

  /** 设置当前提供商选中值，并同步菜单项高亮（aria-selected + 类名） */
  function setProviderValue(value) {
    providerValue = value === PROVIDER_DEEPSEEK ? PROVIDER_DEEPSEEK : PROVIDER_CUSTOM;
    for (let i = 0; i < providerMenuItems.length; i += 1) {
      const item = providerMenuItems[i];
      const selected = item.dataset.value === providerValue;
      item.setAttribute('aria-selected', selected ? 'true' : 'false');
      item.className = 'llm-provider-menu-item' + (selected ? ' llm-provider-menu-item--active' : '');
    }
  }

  /** 展开/收起提供商菜单（同步 aria-expanded；禁用态不可展开） */
  function setProviderMenuOpen(open) {
    const next = !!open && !providerToggle.disabled;
    providerMenu.hidden = !next;
    providerToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
  }

  /** 让提供商选中项跟随 Base URL：预设地址选中 DeepSeek，其余选中「自定义」 */
  function syncProviderFromAddress() {
    setProviderValue(isDeepSeekPresetUrl(baseUrlInput.value) ? PROVIDER_DEEPSEEK : PROVIDER_CUSTOM);
  }

  /** 节点是否位于某祖先之内（不依赖 closest，兼容零依赖 DOM 桩） */
  function isNodeWithin(node, ancestor) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  /** 选择某提供商：DeepSeek 填入预设地址并自动保存；「自定义」不改动地址 */
  function handleProviderSelect(value) {
    if (destroyed) return;
    if (value === PROVIDER_DEEPSEEK) {
      baseUrlInput.value = DEEPSEEK_BASE_URL;
      setProviderValue(PROVIDER_DEEPSEEK);
      refreshProviderBadge();
      scheduleSave('immediate');
    } else {
      setProviderValue(PROVIDER_CUSTOM);
    }
    setProviderMenuOpen(false);
  }

  /** 刷新 Key 相关文案、输入框展示与清除按钮状态（只读掩码/布尔，明文仅来自显式眼睛点击） */
  function refreshKeyHint() {
    const masked = safeMaskedValue(lastConfig.apiKeyMasked);
    const configured = lastConfig.hasKey === true || masked.length > 0;
    if (configured) {
      keyHint.textContent = masked
        ? tr('llm.key.savedMasked', '已保存：{mask}（点击眼睛可查看明文）', { mask: masked })
        : tr('llm.key.saved', '已配置 API Key（点击眼睛可查看明文）');
      keyInput.placeholder = masked
        ? tr('llm.key.placeholderSavedMasked', '已保存；留空则保持不变', { mask: masked })
        : tr('llm.key.placeholderSaved', '已配置；留空则保持不变');
    } else {
      keyHint.textContent = tr('llm.key.unset', TEXT_KEY_UNSET);
      keyInput.placeholder = tr('llm.key.placeholderInput', '输入 API Key（仅提交后端保存）');
    }
    // 展示态同步：输入框为空或正在展示已保存 Key 时才重绘，避免覆盖用户正在输入的新 Key
    const editing = keyInput.value !== '' && !isStoredDisplay();
    if (!editing) syncStoredKeyDisplay();
    clearKeyBtn.disabled = !configured || !configAvailable || clearBusy;
  }

  /** 刷新按钮/输入可用态 */
  function refreshButtons() {
    const shellOk = configAvailable;
    baseUrlInput.disabled = !shellOk;
    modelInput.disabled = !shellOk;
    keyInput.disabled = !shellOk;
    keyRevealBtn.disabled = !shellOk;
    providerToggle.disabled = !shellOk;
    if (!shellOk) setProviderMenuOpen(false);
    fetchBtn.disabled = !shellOk || fetchBusy;
    fetchBtn.textContent = fetchBusy
      ? tr('llm.fetch.fetching', TEXT_FETCHING)
      : tr('llm.fetch.button', TEXT_FETCH_MODELS);
    modelSelect.disabled = !shellOk || fetchBusy;

    // 聊天输入已迁移到悬浮条：设置页只保留「打开」与「清空镜像」，不因聊天能力禁用本地清空
    clearChatBtn.disabled = false;

    // 角色设定：无读能力则不可编辑；有读无写则只读
    petNameInput.disabled = !chatPrefsWritable;
    promptInput.disabled = !chatPrefsWritable;
    // 预设应用依赖保存能力（仅写入 systemPrompt）
    personaPresetBtn.disabled = !chatPrefsWritable;

    refreshKeyHint();
    refreshProviderBadge();
  }

  // ---------------- 配置读取 ----------------

  /**
   * 从后端读取配置并回显（仅 Base URL / 模型名 / 掩码）。
   *
   * @param {boolean} [notify] 是否在成功时写入状态行
   * @param {{keepBaseModel?: boolean}} [options]
   *        keepBaseModel=true：刚保存成功后的回读，保留用户已写入的 baseUrl/model，
   *        只用后端结果刷新掩码/hasKey，避免陈旧回读覆盖并误判「有未保存修改」。
   * @returns {Promise<void>}
   */
  async function loadConfig(notify, options) {
    if (!configAvailable || destroyed) return;
    const keepBaseModel = !!(options && options.keepBaseModel === true);
    const seq = (loadSeq += 1);
    try {
      const view = await bridgeObj.getLlmConfig();
      if (destroyed || seq !== loadSeq) return;

      const nextBaseUrl = view && typeof view.baseUrl === 'string' ? view.baseUrl : '';
      const nextModel = view && typeof view.model === 'string' ? view.model : '';
      lastConfig = {
        baseUrl: keepBaseModel ? lastConfig.baseUrl : nextBaseUrl,
        model: keepBaseModel ? lastConfig.model : nextModel,
        hasKey: !!(view && view.hasKey === true),
        apiKeyMasked: view && typeof view.apiKeyMasked === 'string' ? view.apiKeyMasked : ''
      };

      // 仅在用户尚未编辑时覆盖输入框，避免覆盖正在输入的内容
      if (!baseUrlInput.value && lastConfig.baseUrl) baseUrlInput.value = lastConfig.baseUrl;
      if (!modelInput.value && lastConfig.model) modelInput.value = lastConfig.model;
      // 初始化/回读时让提供商下拉与已保存地址保持一致
      syncProviderFromAddress();

      // 回读后输入框即「后端已知状态」，重置去重基线
      lastSavedSig = currentSig();

      refreshKeyHint();
      refreshButtons();
      if (notify) setStatus(configStatus, msg('llm.status.loaded', TEXT_LOADED), 'ok');
    } catch (err) {
      if (destroyed || seq !== loadSeq) return;
      setStatus(configStatus,
        () => tr('llm.status.loadFailPrefix', TEXT_LOAD_FAIL_PREFIX) + sanitizeText(toErrorMessage(err)), 'error');
      console.warn('[llmTab] 读取大模型配置失败:', sanitizeText(toErrorMessage(err)));
    }
  }

  // ---------------- 自动保存状态机（2.3.1） ----------------

  /** 单次保存：校验 → 差分 → setLlmConfig → 成功清空 Key/回读/状态。失败返回 false。 */
  async function saveOnce() {
    if (destroyed) return true;

    const baseUrl = baseUrlInput.value.trim();
    const model = modelInput.value.trim();

    // 校验 Base URL：非空须 http(s)://，非法则不提交并报错，且不更新 lastSavedSig（允许重试）
    if (baseUrl && !HTTP_URL_RE.test(baseUrl)) {
      setStatus(configStatus, msg('llm.save.invalidUrl', TEXT_SAVE_INVALID_URL), 'error');
      baseUrlInput.focus();
      return false;
    }

    const keyText = currentKeyText();
    const patch = buildPatch();
    if (Object.keys(patch).length === 0) {
      // 无实际变更（例如输入后又改回原值）→ 视为已保存
      lastSavedSig = currentSig();
      return true;
    }

    setStatus(configStatus, msg('llm.autosave.saving', TEXT_AUTOSAVE_SAVING), 'info');
    try {
      const ok = await bridgeObj.setLlmConfig(patch);
      if (destroyed) return true;
      if (ok === false) {
        // 失败：保留输入、不更新基线（下次可重试）
        setStatus(configStatus, msg('llm.autosave.fail', TEXT_AUTOSAVE_FAIL), 'error');
        return false;
      }

      // 成功：立即清空明文输入与明文缓存；更新 lastConfig 基准；重设去重基线
      keyInput.value = '';
      storedDisplayValue = '';
      plainKeyCache = '';
      keyRevealed = false;
      lastConfig.baseUrl = baseUrl;
      lastConfig.model = model;
      if (keyText.length > 0) {
        lastConfig.hasKey = true;
        lastConfig.apiKeyMasked = '';
      }
      lastSavedSig = currentSig();
      applyRevealState();
      setStatus(configStatus, msg('llm.autosave.ok', TEXT_AUTOSAVE_OK), 'ok');

      // 回读权威掩码（保留刚写入的 baseUrl/model）
      await loadConfig(false, { keepBaseModel: true });
      if (!destroyed) refreshButtons();
      return true;
    } catch (err) {
      if (!destroyed) {
        setStatus(configStatus,
          () => tr('llm.save.errorPrefix', TEXT_SAVE_ERROR_PREFIX) + sanitizeText(toErrorMessage(err)), 'error');
        console.warn('[llmTab] 自动保存失败:', sanitizeText(toErrorMessage(err)));
      }
      return false;
    }
  }

  /** 等待当前保存链结束 */
  function waitDrainIdle() {
    return new Promise((resolve) => { idleResolvers.push(resolve); });
  }

  /** 唤醒所有 flush 等待者 */
  function resolveDrainIdle() {
    const resolvers = idleResolvers;
    idleResolvers = [];
    for (let i = 0; i < resolvers.length; i += 1) resolvers[i]();
  }

  /**
   * 串行保存链：一次只跑一个 setLlmConfig；期间的新变更合并为 pendingDirty，完成后提交一次。
   * @returns {Promise<boolean>} 最终是否已把当前值保存成功
   */
  async function drainSave() {
    if (destroyed) return true;
    if (saveInFlight) {
      pendingDirty = true;
      await waitDrainIdle();
      return drainResult;
    }

    saveInFlight = true;
    drainResult = true;
    try {
      // do-while：每轮比较快照签名与基线，成功后若期间又变更则再提交一次
      do {
        pendingDirty = false;
        if (currentSig() === lastSavedSig) continue;
        drainResult = await saveOnce();
        if (!drainResult) break; // 失败不上循环重试（避免死循环）；等下次用户操作
      } while (pendingDirty && !destroyed);
    } finally {
      saveInFlight = false;
      if (!destroyed) refreshButtons();
      resolveDrainIdle();
    }
    return drainResult;
  }

  /** 把“当前表单”立即落库，等待全部完成（供获取模型 / 聊天发送前调用） */
  async function flushAutoSave() {
    if (destroyed) return true;
    clearTimer('debounce');
    if (currentSig() === lastSavedSig && !saveInFlight && !pendingDirty) return true;
    return drainSave();
  }

  /** 调度一次保存：input → 防抖；change/blur → 立即 */
  function scheduleSave(mode) {
    if (destroyed || !configAvailable) return;
    if (mode === 'debounce') {
      clearTimer('debounce');
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        drainSave().catch(() => {});
      }, AUTOSAVE_DEBOUNCE_MS);
    } else {
      clearTimer('debounce');
      drainSave().catch(() => {});
    }
  }

  // ---------------- 获取模型（2.3.2） ----------------

  /**
   * 渲染模型 id 到候选下拉，并让下拉当前值与输入框对齐（C-MODEL-SELECT@1）。
   *
   * 关键点：原生 <select> 在未显式赋值时会自动显示第一项；若直接追加 option，
   * 下拉会「伪选」第一项，导致用户点击该项时 value 未变化、change 不触发。
   * 因此无匹配时插入 disabled 占位项（value=''），绝不伪选列表第一项。
   *
   * @param {string[]} models
   * @returns {boolean} 输入框当前值是否在候选列表中
   */
  function renderModelOptions(models) {
    modelSelect.textContent = '';
    for (let i = 0; i < models.length; i += 1) {
      const id = models[i];
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      modelSelect.appendChild(opt);
    }

    const current = modelInput.value.trim();
    const matched = current.length > 0 && models.indexOf(current) !== -1;
    if (matched) {
      modelSelect.value = current;
    } else {
      // 插入不可选占位项，避免默认高亮第一项；保留用户输入不变
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = current ? TEXT_MODEL_SELECT_PLACEHOLDER : TEXT_MODEL_SELECT_EMPTY;
      placeholder.disabled = true;
      placeholder.selected = true;
      modelSelect.appendChild(placeholder);
      modelSelect.value = '';
    }
    modelSelect.hidden = false;
    return matched;
  }

  /** 点击「获取模型」：先 flush 自动保存，再由后端列出模型 */
  async function handleFetchModels() {
    if (destroyed || fetchBusy || clearBusy) return;
    if (!configAvailable) return;
    if (!hasListModels) {
      setStatus(configStatus, msg('llm.fetch.unsupported', TEXT_FETCH_UNSUPPORTED), 'error');
      return;
    }

    // 先落库待提交的自动保存；失败则中止（错误已由保存逻辑写入状态行）
    const saved = await flushAutoSave();
    if (!saved) return;
    if (destroyed) return;

    fetchBusy = true;
    refreshButtons();
    setStatus(configStatus, msg('llm.fetch.fetching', TEXT_FETCHING), 'info');

    const overrideBase = baseUrlInput.value.trim() || undefined;
    try {
      const res = await bridgeObj.listLlmModels(overrideBase);
      if (destroyed) return;
      if (res && res.ok === true && Array.isArray(res.models)) {
        const models = res.models
          .filter((m) => typeof m === 'string' && m.trim())
          .map((m) => m.trim());
        lastModels = models;
        if (models.length === 0) {
          modelSelect.textContent = '';
          modelSelect.hidden = true;
          setStatus(configStatus, msg('llm.fetch.empty', TEXT_FETCH_EMPTY), 'error');
          return;
        }
        const matched = renderModelOptions(models);
        if (matched) {
          setStatus(configStatus, msg('llm.fetch.count', TEXT_FETCH_COUNT, { count: models.length }), 'ok');
        } else if (modelInput.value.trim()) {
          // 当前输入不在候选：保留输入，仅提示（不伪选、不清空输入）
          setStatus(configStatus, msg('llm.model.notInList', TEXT_MODEL_NOT_IN_LIST), 'info');
        } else {
          setStatus(configStatus, msg('llm.fetch.count', TEXT_FETCH_COUNT, { count: models.length }), 'ok');
        }
      } else {
        const errText = res && typeof res.error === 'string' && res.error ? res.error : '';
        setStatus(configStatus,
          () => (errText ? sanitizeText(errText) : tr('llm.fetch.fail', TEXT_FETCH_FAIL)), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(configStatus,
          () => tr('llm.fetch.failPrefix', TEXT_FETCH_FAIL_PREFIX) + sanitizeText(toErrorMessage(err)), 'error');
        console.warn('[llmTab] 获取模型列表失败:', sanitizeText(toErrorMessage(err)));
      }
    } finally {
      fetchBusy = false;
      if (!destroyed) refreshButtons();
    }
  }

  // ---------------- 配置清除 ----------------

  /**
   * 清除已保存的 API Key（apiKey 传空串，C-LLM@1）。
   *
   * @returns {Promise<void>}
   */
  async function handleClearKey() {
    if (!configAvailable || clearBusy || destroyed) return;
    if (currentKeyText().length > 0) {
      // 用户正在输入新 Key：清除输入即可，不打扰后端（展示态自动恢复掩码）
      storedDisplayValue = '';
      keyInput.value = '';
      syncStoredKeyDisplay();
      setStatus(configStatus, msg('llm.clearKey.inputCleared', TEXT_CLEAR_KEY_INPUT_CLEARED), 'info');
      return;
    }

    clearBusy = true;
    refreshButtons();

    try {
      const ok = await bridgeObj.setLlmConfig({ apiKey: '' });
      if (destroyed) return;
      if (ok === false) {
        setStatus(configStatus, msg('llm.clearKey.fail', TEXT_CLEAR_KEY_FAIL), 'error');
        return;
      }
      lastConfig.hasKey = false;
      lastConfig.apiKeyMasked = '';
      // 明文缓存随 Key 一起失效，避免眼睛仍能展示已删除的 Key
      plainKeyCache = '';
      storedDisplayValue = '';
      keyRevealed = false;
      lastSavedSig = currentSig();
      setStatus(configStatus, msg('llm.clearKey.ok', TEXT_CLEAR_KEY_OK), 'ok');
      await loadConfig(false);
    } catch (err) {
      if (!destroyed) {
        setStatus(configStatus, msg('llm.clearKey.fail', TEXT_CLEAR_KEY_FAIL), 'error');
        console.warn('[llmTab] 清除 API Key 失败:', sanitizeText(toErrorMessage(err)));
      }
    } finally {
      clearBusy = false;
      if (!destroyed) refreshButtons();
    }
  }

  // ---------------- 角色设定（C-CHAT-PREFS@1；气泡样式已迁出） ----------------

  /** 从表单读取并按契约归一化本页负责的角色设定（不含 Key / 气泡样式字段） */
  function readPrefsForm() {
    return normalizeChatPrefs({
      petName: petNameInput.value,
      systemPrompt: promptInput.value
    });
  }

  /** 仅计算两字段白名单差分（未变化字段不发送，避免无谓写盘） */
  function buildPrefsPatch() {
    const next = readPrefsForm();
    const patch = {};
    for (let i = 0; i < CHAT_PREFS_FIELDS.length; i += 1) {
      const key = CHAT_PREFS_FIELDS[i];
      if (next[key] !== lastChatPrefs[key]) patch[key] = next[key];
    }
    return { next, patch };
  }

  /** 回显角色设定到表单（仅在用户尚未编辑时调用） */
  function applyPrefsToForm(prefs) {
    petNameInput.value = prefs.petName;
    promptInput.value = prefs.systemPrompt;

  }

  /** 从后端读取角色设定并回显；失败保留默认值且不写盘 */
  async function loadChatPrefs() {
    if (!chatPrefsReadable || destroyed) return;
    const seq = (prefsLoadSeq += 1);
    setStatus(prefsStatus, msg('llm.prefs.reading', TEXT_PREFS_READING), 'info');
    try {
      const view = await bridgeObj.getChatPrefs();
      if (destroyed || seq !== prefsLoadSeq) return;
      const prefs = normalizeChatPrefs(view);
      lastChatPrefs = prefs;
      if (!prefsDirty) applyPrefsToForm(prefs);
      // 只读外壳也要回显，但明确提示不可保存
      if (chatPrefsWritable) setStatus(prefsStatus, msg('llm.prefs.loaded', TEXT_PREFS_LOADED), 'ok');
      else {
        setStatus(prefsStatus,
          () => `${tr('llm.prefs.loaded', TEXT_PREFS_LOADED)} ${tr('llm.prefs.readonly', TEXT_PREFS_READONLY)}`, 'info');
      }
    } catch (err) {
      if (destroyed || seq !== prefsLoadSeq) return;
      setStatus(prefsStatus,
        () => tr('llm.prefs.loadFailPrefix', TEXT_PREFS_LOAD_FAIL_PREFIX) + sanitizeText(toErrorMessage(err)), 'error');
      console.warn('[llmTab] 读取角色设定失败:', sanitizeText(toErrorMessage(err)));
    }
  }

  /**
   * 单次保存角色设定：只提交白名单字段；失败保留输入以便重试。
   *
   * @returns {Promise<boolean>} 是否已成功保存（不可写/失败/异常 → false；无变更 → true）
   */
  async function savePrefsOnce() {
    if (destroyed) return true;
    if (!chatPrefsWritable) {
      setStatus(prefsStatus, chatPrefsReadable
        ? msg('llm.prefs.readonly', TEXT_PREFS_READONLY)
        : msg('llm.prefs.unsupported', TEXT_PREFS_UNSUPPORTED), 'error');
      return false;
    }

    const { next, patch } = buildPrefsPatch();
    if (Object.keys(patch).length === 0) {
      prefsDirty = false;
      return true;
    }

    setStatus(prefsStatus, msg('llm.prefs.saving', TEXT_PREFS_SAVING), 'info');
    try {
      const ok = await bridgeObj.setChatPrefs(patch);
      if (destroyed) return true;
      if (ok === false) {
        setStatus(prefsStatus, msg('llm.prefs.fail', TEXT_PREFS_FAIL), 'error');
        return false;
      }
      lastChatPrefs = next;
      prefsDirty = false;
      setStatus(prefsStatus, msg('llm.prefs.ok', TEXT_PREFS_OK), 'ok');
      return true;
    } catch (err) {
      if (!destroyed) {
        setStatus(prefsStatus,
          () => `${tr('llm.prefs.fail', TEXT_PREFS_FAIL)}（${sanitizeText(toErrorMessage(err))}）`, 'error');
        console.warn('[llmTab] 保存角色设定失败:', sanitizeText(toErrorMessage(err)));
      }
      return false;
    }
  }

  /** 等待角色设定保存链结束，返回链的最终结果 */
  function waitForPrefsIdle() {
    return new Promise((resolve) => { prefsIdleResolvers.push(resolve); });
  }

  /** 唤醒所有角色设定保存链等待者 */
  function resolvePrefsIdle() {
    const resolvers = prefsIdleResolvers;
    prefsIdleResolvers = [];
    for (let i = 0; i < resolvers.length; i += 1) resolvers[i](prefsDrainResult);
  }

  /**
   * 串行保存链：保存进行中再有变更则完成后补存一次（最多 5 轮，防死循环）。
   *
   * @returns {Promise<boolean>} 链结束时当前值是否已保存成功
   */
  async function drainPrefsSave() {
    if (destroyed) return true;
    if (prefsSaveInFlight) {
      prefsPending = true;
      return waitForPrefsIdle();
    }
    prefsSaveInFlight = true;
    prefsDrainResult = true;
    try {
      let rounds = 0;
      do {
        prefsPending = false;
        prefsDrainResult = await savePrefsOnce();
        rounds += 1;
      } while (prefsPending && !destroyed && rounds < 5 && prefsDrainResult !== false);
    } finally {
      prefsSaveInFlight = false;
      resolvePrefsIdle();
    }
    return prefsDrainResult;
  }

  /** 调度角色设定保存：input → 400ms 防抖；change/blur → 立即 */
  function schedulePrefsSave(mode) {
    if (destroyed || !chatPrefsWritable) return;
    if (mode === 'debounce') {
      clearTimer('prefs');
      prefsTimer = setTimeout(() => {
        prefsTimer = null;
        drainPrefsSave().catch(() => {});
      }, CHAT_PREFS_DEBOUNCE_MS);
    } else {
      clearTimer('prefs');
      drainPrefsSave().catch(() => {});
    }
  }

  /**
   * 应用内置「妹系」角色预设（C-PERSONA-PRESET@1）。
   *
   * 按当前语言把逐字预设文本替换进角色提示词 textarea，并复用既有角色设定
   * 自动保存链（差分只含 `systemPrompt`，不触碰 petName / Key / 模型配置）。
   * 预设文本保留 `{petName}`，由发送侧替换；应用后用户仍可继续编辑。
   */
  function handleApplyPersonaPreset() {
    if (destroyed) return;
    if (!chatPrefsWritable) {
      setStatus(personaStatus, chatPrefsReadable
        ? msg('llm.prefs.readonly', TEXT_PREFS_READONLY)
        : msg('llm.prefs.unsupported', TEXT_PREFS_UNSUPPORTED), 'error');
      return;
    }

    const lang = typeof getLang === 'function' ? getLang() : 'zh';
    promptInput.value = lang === 'en' ? PERSONA_PRESET_EN : PERSONA_PRESET_ZH;
    markPrefsEdited();
    setStatus(personaStatus, msg('llm.persona.applied', TEXT_PERSONA_APPLIED), 'ok');

    // 取消尚在防抖中的编辑保存，立即提交当前角色提示词（差分仅 systemPrompt）
    clearTimer('prefs');
    drainPrefsSave()
      .then((ok) => {
        if (destroyed || ok !== false) return;
        setStatus(personaStatus, msg('llm.persona.saveFailed', TEXT_PERSONA_SAVE_FAILED), 'error');
      })
      .catch(() => {});
  }

  /** 用户编辑角色设定：标记 dirty（回显时不覆盖用户输入） */
  function markPrefsEdited() {
    prefsDirty = true;
  }

  // ---------------- 聊天历史镜像（只读，C-CHAT-BUS@1） ----------------

  /**
   * 追加一条只读消息（textContent 渲染，禁止 HTML 注入）。
   *
   * @param {'user'|'assistant'} role
   * @param {string} text
   */
  function appendMirrorMessage(role, text) {
    const safeRole = role === 'assistant' ? 'assistant' : 'user';
    const raw = typeof text === 'string' ? text : '';
    const body = redactSecrets(raw);

    const row = el('div', `llm-msg llm-msg-${safeRole}`);
    row.appendChild(el('div', 'llm-msg-role', safeRole === 'user'
      ? tr('chat.role.user', '我')
      : tr('chat.role.assistant', '桌宠')));
    row.appendChild(el('div', 'llm-msg-body', body));

    if (safeRole === 'assistant' && hasSay) {
      const rowActions = el('div', 'llm-msg-actions');
      const sayBtn = eli('button', 'llm-btn', 'llm.say', TEXT_SAY);
      sayBtn.type = 'button';
      sayBtn.dataset.role = 'llm-say';
      sayBtn.dataset.msg = body;
      rowActions.appendChild(sayBtn);
      row.appendChild(rowActions);
    }

    chatLog.appendChild(row);
  }

  /**
   * 渲染后端推送的只读聊天历史：过滤非法项、最多最近 50 条、不拼接 HTML。
   *
   * @param {Array<{role:string, content:string}>} messages
   */
  function renderChatHistory(messages) {
    if (destroyed) return;
    const list = Array.isArray(messages) ? messages : [];
    const valid = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      if (typeof item.content !== 'string') continue;
      valid.push({ role: item.role, content: truncateChars(item.content, 8000) });
    }
    const capped = valid.slice(-CHAT_LOG_MAX_MESSAGES);
    chatMirror = capped;

    chatLog.textContent = '';
    if (capped.length === 0) {
      chatLog.appendChild(chatEmpty);
      setStatus(chatStatus, msg('llm.chatLog.empty', TEXT_CHAT_LOG_EMPTY), 'info');
      return;
    }
    for (let i = 0; i < capped.length; i += 1) {
      appendMirrorMessage(capped[i].role, capped[i].content);
    }
    chatLog.scrollTop = chatLog.scrollHeight;
    setStatus(chatStatus, msg('llm.chatLog.synced', TEXT_CHAT_SYNCED, { count: capped.length }), 'ok');
  }

  /** 订阅后端聊天历史推送（缺失则降级空态；回调异常不外溢） */
  function subscribeChatLog() {
    if (!hasOnChatLog || destroyed) return;
    try {
      const unsubscribe = bridgeObj.onChatLog((payload) => {
        if (destroyed) return;
        const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
        renderChatHistory(messages);
      });
      if (typeof unsubscribe === 'function') unsubscribeChatLog = unsubscribe;
    } catch (err) {
      console.warn('[llmTab] 订阅聊天记录失败:', sanitizeText(toErrorMessage(err)));
    }
  }

  /** 打开独立聊天输入悬浮条（不再在设置页直接发送） */
  function handleOpenChat() {
    if (destroyed) return;
    if (!hasOpenChat) {
      setStatus(chatStatus, msg('llm.openChat.unsupported', TEXT_OPEN_CHAT_UNSUPPORTED), 'error');
      return;
    }
    try {
      Promise.resolve(bridgeObj.openChatInputWindow())
        .then((ok) => {
          if (destroyed) return;
          const success = ok !== false;
          setStatus(chatStatus,
            success ? msg('llm.openChat.ok', TEXT_OPEN_CHAT_OK) : msg('llm.openChat.fail', TEXT_OPEN_CHAT_FAIL),
            success ? 'ok' : 'error');
        })
        .catch((err) => {
          if (destroyed) return;
          setStatus(chatStatus,
            () => `${tr('llm.openChat.fail', TEXT_OPEN_CHAT_FAIL)}（${sanitizeText(toErrorMessage(err))}）`, 'error');
          console.warn('[llmTab] 打开聊天输入条失败:', sanitizeText(toErrorMessage(err)));
        });
    } catch (err) {
      setStatus(chatStatus,
        () => `${tr('llm.openChat.fail', TEXT_OPEN_CHAT_FAIL)}（${sanitizeText(toErrorMessage(err))}）`, 'error');
    }
  }

  // （已移除独立「文字样式」窗打开逻辑；入口已整合至设置窗「文字样式」页）

  /**
   * 事件委托：「让桌宠说」按条内联渲染，统一在聊天列表上处理（可选）。
   *
   * @param {MouseEvent} event
   */
  function handleChatLogClick(event) {
    if (destroyed) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const sayBtn = target.closest('[data-role="llm-say"]');
    if (!sayBtn) return;

    const text = sayBtn.dataset.msg || '';
    if (!text || !hasSay) return;

    setStatus(chatStatus, msg('llm.chat.sending', TEXT_CHAT_SENDING), 'info');
    Promise.resolve(bridgeObj.sendSettingsCommand('pet-say', { text }))
      .then(() => {
        setStatus(chatStatus, msg('llm.say.sent', TEXT_SAY_SENT), 'ok');
      })
      .catch((err) => {
        const errMsg = sanitizeText(toErrorMessage(err));
        setStatus(chatStatus,
          () => tr('llm.say.failPrefix', TEXT_SAY_FAIL_PREFIX) + errMsg, 'error');
        console.warn('[llmTab] 发送到桌宠失败:', errMsg);
      });
  }

  /** 清空设置页历史镜像（后端/桌面气泡历史由主窗口维护） */
  function handleClearChat() {
    if (destroyed) return;
    chatMirror = [];
    chatLog.textContent = '';
    chatLog.appendChild(chatEmpty);
    setStatus(chatStatus, msg('llm.chatMirror.cleared', TEXT_CHAT_MIRROR_CLEARED), 'info');
  }

  // ---------------- 事件绑定与初始渲染 ----------------

  // 收纳箭头：点击切换菜单展开/收起
  on(providerToggle, 'click', () => {
    if (providerToggle.disabled) return;
    setProviderMenuOpen(providerMenu.hidden === true);
  });
  // 菜单项：选择提供商（DeepSeek 填入预设地址并自动保存；自定义不改地址）
  for (let i = 0; i < providerMenuItems.length; i += 1) {
    const item = providerMenuItems[i];
    on(item, 'click', () => handleProviderSelect(item.dataset.value));
  }
  // 点击文档其它位置关闭菜单（能力探测，兼容无 document.addEventListener 的桩）
  const docTarget = typeof document !== 'undefined' && document && typeof document.addEventListener === 'function' ? document : null;
  if (docTarget) {
    on(docTarget, 'click', (event) => {
      if (destroyed || providerMenu.hidden) return;
      const target = event ? event.target : null;
      if (isNodeWithin(target, providerWrap)) return;
      setProviderMenuOpen(false);
    });
  }

  on(fetchBtn, 'click', () => {
    handleFetchModels();
  });

  on(modelSelect, 'change', () => {
    const picked = modelSelect.value;
    if (!picked) return;
    modelInput.value = picked;
    scheduleSave('immediate');
  });

  on(keyRevealBtn, 'click', () => {
    handleToggleKeyReveal().catch(() => {});
  });

  on(clearKeyBtn, 'click', () => {
    handleClearKey();
  });

  on(openChatBtn, 'click', handleOpenChat);
  on(clearChatBtn, 'click', handleClearChat);
  on(chatLog, 'click', handleChatLogClick);

  on(personaPresetBtn, 'click', handleApplyPersonaPreset);

  // 角色设定：input 防抖 400ms；change/blur 立即（仅白名单字段保存）
  const markPrefsAndSave = (mode) => {
    markPrefsEdited();
    schedulePrefsSave(mode);
  };
  on(petNameInput, 'input', () => markPrefsAndSave('debounce'));
  on(petNameInput, 'change', () => markPrefsAndSave('immediate'));
  on(petNameInput, 'blur', () => markPrefsAndSave('immediate'));
  on(promptInput, 'input', () => markPrefsAndSave('debounce'));
  on(promptInput, 'change', () => markPrefsAndSave('immediate'));
  on(promptInput, 'blur', () => markPrefsAndSave('immediate'));


  // Base URL：input 防抖 + change/blur 立即；同步 DeepSeek 徽标
  on(baseUrlInput, 'input', () => {
    refreshProviderBadge();
    syncProviderFromAddress();
    scheduleSave('debounce');
  });
  on(baseUrlInput, 'change', () => {
    syncProviderFromAddress();
    scheduleSave('immediate');
  });
  on(baseUrlInput, 'blur', () => scheduleSave('immediate'));

  // 模型名：input 防抖 + change/blur 立即
  on(modelInput, 'input', () => scheduleSave('debounce'));
  on(modelInput, 'change', () => scheduleSave('immediate'));
  on(modelInput, 'blur', () => scheduleSave('immediate'));

  // API Key：input 防抖 + change/blur 立即
  // 展示态（掩码/明文）一旦被用户键入即失效，避免把展示值当成新 Key 提交
  on(keyInput, 'input', () => {
    storedDisplayValue = '';
    applyRevealState();
    scheduleSave('debounce');
  });
  on(keyInput, 'change', () => scheduleSave('immediate'));
  on(keyInput, 'blur', () => {
    // 清空输入后失焦：恢复固定掩码展示（未配置则保持空）
    if (keyInput.value === '') syncStoredKeyDisplay();
    scheduleSave('immediate');
  });
  // 聚焦掩码时全选，用户直接键入即覆盖（避免在掩码后面追加字符）
  on(keyInput, 'focus', () => {
    if (!isStoredDisplay()) return;
    try {
      if (typeof keyInput.select === 'function') keyInput.select();
    } catch (_) { /* 忽略：不支持 select 的环境不影响功能 */ }
  });

  /**
   * 语言变化：重绘静态绑定（data-i18n）、状态行、Key 提示与聊天镜像。
   * 不重建 DOM，避免丢失用户正在编辑的内容。
   */
  function refreshLanguage() {
    if (destroyed) return;
    applyI18n(root);
    providerToggle.setAttribute('aria-label', tr('llm.provider.label', TEXT_PROVIDER_LABEL));
    providerToggle.title = tr('llm.provider.label', TEXT_PROVIDER_LABEL);
    applyRevealState();
    refreshKeyHint();
    refreshButtons();
    refreshStatusText();
    if (!hasOpenChat) openChatBtn.title = tr('llm.openChat.unsupported', TEXT_OPEN_CHAT_UNSUPPORTED);
    if (lastModels.length > 0 && !modelSelect.hidden) renderModelOptions(lastModels);
    if (chatMirror.length > 0) renderChatHistory(chatMirror);
  }

  if (typeof onLanguageChange === 'function') {
    unsubscribeLanguage = onLanguageChange(() => refreshLanguage());
  }

  applyRevealState();
  syncProviderFromAddress();
  refreshButtons();

  if (configAvailable) {
    loadConfig(true).catch((err) => {
      console.warn('[llmTab] 初始读取配置异常:', sanitizeText(toErrorMessage(err)));
    });
  } else {
    setStatus(configStatus, msg(unsupportedKey, unsupportedFallback), 'error');
    baseUrlInput.disabled = true;
    modelInput.disabled = true;
    keyInput.disabled = true;
    keyRevealBtn.disabled = true;
    providerToggle.disabled = true;
    setProviderMenuOpen(false);
    fetchBtn.disabled = true;
    clearKeyBtn.disabled = true;
    keyHint.textContent = `${tr('llm.key.unavailablePrefix', '不可用：')}${tr(unsupportedKey, unsupportedFallback)}`;
  }

  // 角色设定：可读则回显（只读外壳也回显）；完全缺失则保持默认值并提示
  if (!chatPrefsReadable) {
    setStatus(prefsStatus, msg('llm.prefs.unsupported', TEXT_PREFS_UNSUPPORTED), 'error');
  } else {
    loadChatPrefs().catch((err) => {
      console.warn('[llmTab] 初始读取角色设定异常:', sanitizeText(toErrorMessage(err)));
    });
  }

  // 聊天历史：有订阅能力则只读同步；否则降级空态提示
  if (!hasOnChatLog) {
    setStatus(chatStatus, runtime === 'browser'
      ? msg('llm.unsupported.browser', TEXT_UNSUPPORTED_BROWSER)
      : msg('llm.chatLog.unsupported', TEXT_CHAT_LOG_UNSUPPORTED), 'info');
  } else {
    setStatus(chatStatus, msg('llm.chatLog.syncing', TEXT_CHAT_LOG_SYNCING), 'info');
    subscribeChatLog();
  }
  if (!hasOpenChat) openChatBtn.title = tr('llm.openChat.unsupported', TEXT_OPEN_CHAT_UNSUPPORTED);

  console.debug(
    '[llmTab] 已挂载（配置可用=%s，获取模型可用=%s，角色配置可用=%s，聊天记录同步=%s）',
    configAvailable, hasListModels, chatPrefsWritable, hasOnChatLog
  );

  // ---------------- 销毁 ----------------

  /** 幂等销毁：解绑事件、清理定时器、取消订阅、移除自建 DOM（样式保留供其它实例复用） */
  function dispose() {
    if (destroyed) return;
    destroyed = true;
    clearTimer('debounce');
    clearTimer('prefs');

    for (let i = 0; i < listeners.length; i += 1) {
      const item = listeners[i];
      item.target.removeEventListener(item.type, item.handler);
    }
    listeners.length = 0;

    if (typeof unsubscribeChatLog === 'function') {
      try {
        unsubscribeChatLog();
      } catch (err) {
        // 取消订阅失败不影响销毁
      }
    }
    unsubscribeChatLog = null;

    if (typeof unsubscribeLanguage === 'function') {
      try {
        unsubscribeLanguage();
      } catch (err) {
        // 取消语言订阅失败不影响销毁
      }
    }
    unsubscribeLanguage = null;

    // 丢弃前端可能残留的明文输入、明文缓存、历史与状态引用
    keyInput.value = '';
    storedDisplayValue = '';
    plainKeyCache = '';
    keyRevealed = false;
    chatMirror = [];
    lastModels = [];
    statusSpecs.clear();
    resolveDrainIdle();
    resolvePrefsIdle();

    if (root.parentNode) root.parentNode.removeChild(root);
    else if (typeof root.remove === 'function') root.remove();
  }

  return { dispose };
}

export default createLlmTab;