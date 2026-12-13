/**
 * memoryTab.js —— 设置窗「对话与记忆」页（契约：C-MEMORY-PAGE@1）
 *
 * 职责：
 *   - 三个子页：对话历史 / 长期记忆 / 记忆设置；子导航切换只显隐面板，不重建 DOM。
 *   - 对话历史：`getMemoryState()` 读取并用 `textContent` 渲染（禁止 HTML 注入）；
 *     删除单条 `deleteMemoryItem(id)`；清空历史为两步确认 `clearMemoryHistory()`。
 *   - 长期记忆：摘要查看/编辑/保存（空字符串=清空）`setMemorySummary()`；
 *     生成摘要 `llmChat()`（仅成功才写入，失败不覆盖）；清空摘要。
 *   - 记忆设置：`enabled` 开关与 `historyLimit`（0–50）经 `setMemorySettings()` 写入，
 *     失败回滚控件；「清空全部」两步确认 `clearAllMemory()`；隐私提示始终可见。
 *
 * 安全与约束：
 *   - 不写 localStorage；不打印对话正文 / 摘要（日志仅能力状态与脱敏错误）。
 *   - 所有 bridge 调用异常兜底，失败有可见状态；不访问 settings/main.js 私有字段。
 *   - 仅使用传入的 container 与 bridge；模块内注册 `memory.*` 中英键。
 *
 * 依赖（C-BRIDGE@3 / C-MEMORY@1 / C-LLM@1 / C-I18N@1）：
 *   bridge.getMemoryState / setMemorySettings / deleteMemoryItem /
 *   clearMemoryHistory / setMemorySummary / clearAllMemory / llmChat
 *
 * @module settings/memoryTab
 */

import { registerMessages, t, applyI18n, getLanguage, onLanguageChange } from '../i18n/index.js';

/** 本页样式注入点（幂等；只作用于 .memory-* 类，避免影响其它页签） */
const STYLE_ID = 'pet-memory-tab-style';

/** 两步确认有效期（毫秒） */
const CONFIRM_TIMEOUT_MS = 5000;

/** 摘要最长码点数（与 C-MEMORY@1 后端归一化一致） */
const SUMMARY_MAX_CHARS = 8000;

/** 生成摘要时 transcript 最长码点数（契约要求 ≤ 20000） */
const TRANSCRIPT_MAX_CHARS = 20000;

/** 生成摘要时最多使用的最近历史条数 */
const TRANSCRIPT_MAX_ITEMS = 50;

/** 历史条数上限（与 C-MEMORY@1 一致） */
const HISTORY_LIMIT_MIN = 0;
const HISTORY_LIMIT_MAX = 50;
const HISTORY_LIMIT_DEFAULT = 20;

/** 记忆能力必需方法（缺任一即整页降级为可读错误） */
const MEMORY_METHODS = [
  'getMemoryState',
  'setMemorySettings',
  'deleteMemoryItem',
  'clearMemoryHistory',
  'setMemorySummary',
  'clearAllMemory'
];

/* ==========================================================================
 * 中文兜底文案（i18n 字典以这些常量为中文值，避免双份维护）
 * ========================================================================== */

const TEXT_NAV_HISTORY = '对话历史';
const TEXT_NAV_SUMMARY = '长期记忆';
const TEXT_NAV_SETTINGS = '记忆设置';

const TEXT_EMPTY_HISTORY = '暂无对话记忆。';
const TEXT_DELETE = '删除';
const TEXT_CLEAR_HISTORY = '清空对话历史';
const TEXT_CONFIRM_AGAIN = '再次点击确认';
const TEXT_ROLE_USER = '我';
const TEXT_ROLE_ASSISTANT = '桌宠';

const TEXT_PLACEHOLDER_SUMMARY = '长期记忆摘要会在此显示；可编辑后保存（留空并保存即清空）。';
const TEXT_SAVE_SUMMARY = '保存摘要';
const TEXT_GENERATE_SUMMARY = '生成摘要';
const TEXT_CLEAR_SUMMARY = '清空摘要';

const TEXT_SETTINGS_ENABLED = '启用记忆';
const TEXT_SETTINGS_LIMIT = '历史条数上限（0–50）';
const TEXT_SETTINGS_LIMIT_HINT = '聊天时最多携带最近 N 条对话作为上下文。';
const TEXT_CLEAR_ALL = '清空全部记忆';

/** 契约要求的完整隐私提示（逐字） */
const TEXT_PRIVACY_FULL = '记忆只保存在本地，并会随聊天请求发送给你配置的 LLM 服务；不使用向量库或云端同步。';
/** 非「记忆设置」子页顶部的常驻隐私提示（同一语义的简版） */
const TEXT_PRIVACY_SHORT = '记忆只保存在本地，并会随聊天请求发送给所配置的 LLM 服务。';

const TEXT_LOADING = '正在读取记忆…';
const TEXT_LOADED = '已加载 {count} 条对话记忆。';
const TEXT_LOAD_FAILED = '读取记忆失败：{reason}';
const TEXT_UNSUPPORTED = '当前外壳未提供记忆能力（后端未就绪或版本过旧）。';
const TEXT_BROWSER_UNSUPPORTED = '浏览器预览模式下记忆功能不可用，请使用桌面应用。';
const TEXT_BUSY = '操作进行中，请稍候。';

const TEXT_DELETING = '正在删除…';
const TEXT_DELETE_OK = '已删除该条记忆。';
const TEXT_DELETE_FAIL = '删除失败，请稍后重试。';
const TEXT_DELETE_FAIL_REASON = '删除失败：{reason}';

const TEXT_CLEARING_HISTORY = '正在清空对话历史…';
const TEXT_CLEAR_HISTORY_OK = '对话历史已清空。';
const TEXT_CLEAR_HISTORY_FAIL = '清空对话历史失败，请稍后重试。';
const TEXT_CLEAR_HISTORY_FAIL_REASON = '清空对话历史失败：{reason}';

const TEXT_SUMMARY_SAVING = '正在保存摘要…';
const TEXT_SUMMARY_SAVED = '摘要已保存。';
const TEXT_SUMMARY_CLEARED = '摘要已清空。';
const TEXT_SUMMARY_SAVE_FAIL = '摘要保存失败，请稍后重试。';
const TEXT_SUMMARY_SAVE_FAIL_REASON = '摘要保存失败：{reason}';
const TEXT_SUMMARY_GENERATING = '正在根据对话生成摘要…';
const TEXT_SUMMARY_GENERATE_EMPTY = '暂无对话历史，无法生成摘要。';
const TEXT_SUMMARY_GENERATE_OK = '摘要已生成并保存。';
const TEXT_SUMMARY_GENERATE_FAIL = '生成摘要失败，未覆盖现有摘要。';
const TEXT_SUMMARY_GENERATE_FAIL_REASON = '生成摘要失败，未覆盖现有摘要：{reason}';
const TEXT_SUMMARY_GENERATE_UNSUPPORTED = '当前外壳未提供大模型能力，无法生成摘要。';

const TEXT_SETTINGS_SAVING = '正在保存记忆设置…';
const TEXT_SETTINGS_SAVED = '记忆设置已保存。';
const TEXT_SETTINGS_FAIL = '记忆设置保存失败，已恢复原值。';
const TEXT_SETTINGS_FAIL_REASON = '记忆设置保存失败：{reason}';
const TEXT_LIMIT_INVALID = '历史条数上限需为 0–50 的整数。';

const TEXT_CLEARING_ALL = '正在清空全部记忆…';
const TEXT_CLEAR_ALL_OK = '已清空全部记忆（历史与摘要）。';
const TEXT_CLEAR_ALL_FAIL = '清空全部记忆失败，请稍后重试。';
const TEXT_CLEAR_ALL_FAIL_REASON = '清空全部记忆失败：{reason}';

const TEXT_CONFIRM_PENDING = '再次点击确认（5 秒内有效）。';
const TEXT_CONFIRM_EXPIRED = '确认已取消。';

/** —— 导出聊天记录（由原「文字样式」页迁入「对话历史」底部）—— */
const TEXT_EXPORT_FORMAT = '导出格式';
const TEXT_EXPORT_BUTTON = '导出聊天记录';
const TEXT_EXPORTING = '正在导出…';
const TEXT_EXPORT_PENDING = '已发起导出，请在桌宠窗口查看结果。';
const TEXT_EXPORT_EMPTY = '暂无聊天记录。';
const TEXT_EXPORT_CANCELED = '已取消导出。';
const TEXT_EXPORT_SUCCESS = '已导出。';
const TEXT_EXPORT_SUCCESS_PATH = '已导出：{path}';
const TEXT_EXPORT_FAILED = '导出失败。';
const TEXT_EXPORT_FAILED_REASON = '导出失败：{reason}';
const TEXT_EXPORT_UNSUPPORTED = '当前环境不支持导出。';

/** 摘要生成系统提示（中文兜底；英文值在下方字典中注册） */
const TEXT_SUMMARY_PROMPT = '你是记忆整理助手。请阅读下方桌宠与用户的对话记录，生成一段简洁的长期记忆摘要（不超过 400 字）。'
  + '摘要使用第三人称，保留用户偏好、重要事件与关系变化，不要编造未出现的信息。'
  + '只输出摘要正文，不要标题、列表编号或额外说明。';

/**
 * 本页 i18n 字典（注册 `memory.*` 中英键）。
 * 中文值复用上方常量；英文为对应用户文案。
 */
const MEMORY_MESSAGES = {
  zh: {
    'memory.nav.history': TEXT_NAV_HISTORY,
    'memory.nav.summary': TEXT_NAV_SUMMARY,
    'memory.nav.settings': TEXT_NAV_SETTINGS,
    'memory.empty.history': TEXT_EMPTY_HISTORY,
    'memory.btn.delete': TEXT_DELETE,
    'memory.btn.clearHistory': TEXT_CLEAR_HISTORY,
    'memory.btn.confirmAgain': TEXT_CONFIRM_AGAIN,
    'memory.btn.saveSummary': TEXT_SAVE_SUMMARY,
    'memory.btn.generateSummary': TEXT_GENERATE_SUMMARY,
    'memory.btn.clearSummary': TEXT_CLEAR_SUMMARY,
    'memory.btn.clearAll': TEXT_CLEAR_ALL,
    'memory.role.user': TEXT_ROLE_USER,
    'memory.role.assistant': TEXT_ROLE_ASSISTANT,
    'memory.summary.placeholder': TEXT_PLACEHOLDER_SUMMARY,
    'memory.summaryPrompt': TEXT_SUMMARY_PROMPT,
    'memory.settings.enabled': TEXT_SETTINGS_ENABLED,
    'memory.settings.limit': TEXT_SETTINGS_LIMIT,
    'memory.settings.limitHint': TEXT_SETTINGS_LIMIT_HINT,
    'memory.privacy.full': TEXT_PRIVACY_FULL,
    'memory.privacy.short': TEXT_PRIVACY_SHORT,
    'memory.status.loading': TEXT_LOADING,
    'memory.status.loaded': TEXT_LOADED,
    'memory.status.loadFailed': TEXT_LOAD_FAILED,
    'memory.status.unsupported': TEXT_UNSUPPORTED,
    'memory.status.browserUnsupported': TEXT_BROWSER_UNSUPPORTED,
    'memory.status.busy': TEXT_BUSY,
    'memory.status.deleting': TEXT_DELETING,
    'memory.status.deleteOk': TEXT_DELETE_OK,
    'memory.status.deleteFail': TEXT_DELETE_FAIL,
    'memory.status.deleteFailReason': TEXT_DELETE_FAIL_REASON,
    'memory.status.clearingHistory': TEXT_CLEARING_HISTORY,
    'memory.status.clearHistoryOk': TEXT_CLEAR_HISTORY_OK,
    'memory.status.clearHistoryFail': TEXT_CLEAR_HISTORY_FAIL,
    'memory.status.clearHistoryFailReason': TEXT_CLEAR_HISTORY_FAIL_REASON,
    'memory.status.summarySaving': TEXT_SUMMARY_SAVING,
    'memory.status.summarySaved': TEXT_SUMMARY_SAVED,
    'memory.status.summaryCleared': TEXT_SUMMARY_CLEARED,
    'memory.status.summarySaveFail': TEXT_SUMMARY_SAVE_FAIL,
    'memory.status.summarySaveFailReason': TEXT_SUMMARY_SAVE_FAIL_REASON,
    'memory.status.summaryGenerating': TEXT_SUMMARY_GENERATING,
    'memory.status.summaryGenerateEmpty': TEXT_SUMMARY_GENERATE_EMPTY,
    'memory.status.summaryGenerateOk': TEXT_SUMMARY_GENERATE_OK,
    'memory.status.summaryGenerateFail': TEXT_SUMMARY_GENERATE_FAIL,
    'memory.status.summaryGenerateFailReason': TEXT_SUMMARY_GENERATE_FAIL_REASON,
    'memory.status.summaryGenerateUnsupported': TEXT_SUMMARY_GENERATE_UNSUPPORTED,
    'memory.status.settingsSaving': TEXT_SETTINGS_SAVING,
    'memory.status.settingsSaved': TEXT_SETTINGS_SAVED,
    'memory.status.settingsFail': TEXT_SETTINGS_FAIL,
    'memory.status.settingsFailReason': TEXT_SETTINGS_FAIL_REASON,
    'memory.status.limitInvalid': TEXT_LIMIT_INVALID,
    'memory.status.clearingAll': TEXT_CLEARING_ALL,
    'memory.status.clearAllOk': TEXT_CLEAR_ALL_OK,
    'memory.status.clearAllFail': TEXT_CLEAR_ALL_FAIL,
    'memory.status.clearAllFailReason': TEXT_CLEAR_ALL_FAIL_REASON,
    'memory.confirm.pending': TEXT_CONFIRM_PENDING,
    'memory.confirm.expired': TEXT_CONFIRM_EXPIRED,
    'memory.export.format': TEXT_EXPORT_FORMAT,
    'memory.export.button': TEXT_EXPORT_BUTTON,
    'memory.export.exporting': TEXT_EXPORTING,
    'memory.export.pending': TEXT_EXPORT_PENDING,
    'memory.export.empty': TEXT_EXPORT_EMPTY,
    'memory.export.canceled': TEXT_EXPORT_CANCELED,
    'memory.export.success': TEXT_EXPORT_SUCCESS,
    'memory.export.successPath': TEXT_EXPORT_SUCCESS_PATH,
    'memory.export.failed': TEXT_EXPORT_FAILED,
    'memory.export.failedReason': TEXT_EXPORT_FAILED_REASON,
    'memory.export.unsupported': TEXT_EXPORT_UNSUPPORTED
  },
  en: {
    'memory.nav.history': 'Chat history',
    'memory.nav.summary': 'Long-term memory',
    'memory.nav.settings': 'Memory settings',
    'memory.empty.history': 'No saved conversations yet.',
    'memory.btn.delete': 'Delete',
    'memory.btn.clearHistory': 'Clear chat history',
    'memory.btn.confirmAgain': 'Click again to confirm',
    'memory.btn.saveSummary': 'Save summary',
    'memory.btn.generateSummary': 'Generate summary',
    'memory.btn.clearSummary': 'Clear summary',
    'memory.btn.clearAll': 'Clear all memory',
    'memory.role.user': 'Me',
    'memory.role.assistant': 'Pet',
    'memory.summary.placeholder': 'Your long-term memory summary appears here. Edit and save it (saving an empty text clears the summary).',
    'memory.summaryPrompt': 'You are a memory curator. Read the conversation between the desktop pet and the user below, '
      + 'then write a concise long-term memory summary (at most 400 words). Use the third person, keep user preferences, '
      + 'important events and relationship changes, and never invent facts that did not appear. '
      + 'Output only the summary body; no title, numbered list or extra explanation.',
    'memory.settings.enabled': 'Enable memory',
    'memory.settings.limit': 'History limit (0–50)',
    'memory.settings.limitHint': 'At most N recent messages are sent as chat context.',
    'memory.privacy.full': 'Memory is stored only on this device and is sent with chat requests to the LLM service you configured. '
      + 'No vector database or cloud sync is used.',
    'memory.privacy.short': 'Memory is stored only on this device and is sent with chat requests to your configured LLM service.',
    'memory.status.loading': 'Loading memory…',
    'memory.status.loaded': 'Loaded {count} saved messages.',
    'memory.status.loadFailed': 'Failed to load memory: {reason}',
    'memory.status.unsupported': 'This shell does not provide memory features (backend not ready or outdated).',
    'memory.status.browserUnsupported': 'Memory is unavailable in browser preview. Please use the desktop app.',
    'memory.status.busy': 'Busy, please wait.',
    'memory.status.deleting': 'Deleting…',
    'memory.status.deleteOk': 'Message deleted.',
    'memory.status.deleteFail': 'Failed to delete. Please try again.',
    'memory.status.deleteFailReason': 'Failed to delete: {reason}',
    'memory.status.clearingHistory': 'Clearing chat history…',
    'memory.status.clearHistoryOk': 'Chat history cleared.',
    'memory.status.clearHistoryFail': 'Failed to clear chat history. Please try again.',
    'memory.status.clearHistoryFailReason': 'Failed to clear chat history: {reason}',
    'memory.status.summarySaving': 'Saving summary…',
    'memory.status.summarySaved': 'Summary saved.',
    'memory.status.summaryCleared': 'Summary cleared.',
    'memory.status.summarySaveFail': 'Failed to save the summary. Please try again.',
    'memory.status.summarySaveFailReason': 'Failed to save the summary: {reason}',
    'memory.status.summaryGenerating': 'Generating a summary from the conversation…',
    'memory.status.summaryGenerateEmpty': 'No chat history to summarize.',
    'memory.status.summaryGenerateOk': 'Summary generated and saved.',
    'memory.status.summaryGenerateFail': 'Failed to generate a summary; the existing summary was kept.',
    'memory.status.summaryGenerateFailReason': 'Failed to generate a summary (existing summary kept): {reason}',
    'memory.status.summaryGenerateUnsupported': 'The LLM feature is unavailable in this shell, so a summary cannot be generated.',
    'memory.status.settingsSaving': 'Saving memory settings…',
    'memory.status.settingsSaved': 'Memory settings saved.',
    'memory.status.settingsFail': 'Failed to save memory settings; previous values restored.',
    'memory.status.settingsFailReason': 'Failed to save memory settings: {reason}',
    'memory.status.limitInvalid': 'History limit must be an integer from 0 to 50.',
    'memory.status.clearingAll': 'Clearing all memory…',
    'memory.status.clearAllOk': 'All memory cleared (history and summary).',
    'memory.status.clearAllFail': 'Failed to clear all memory. Please try again.',
    'memory.status.clearAllFailReason': 'Failed to clear all memory: {reason}',
    'memory.confirm.pending': 'Click again to confirm (valid for 5 seconds).',
    'memory.confirm.expired': 'Confirmation cancelled.',
    'memory.export.format': 'Export format',
    'memory.export.button': 'Export chat history',
    'memory.export.exporting': 'Exporting…',
    'memory.export.pending': 'Export requested — check the pet window for the result.',
    'memory.export.empty': 'No chat history.',
    'memory.export.canceled': 'Export canceled.',
    'memory.export.success': 'Exported.',
    'memory.export.successPath': 'Exported: {path}',
    'memory.export.failed': 'Export failed.',
    'memory.export.failedReason': 'Export failed: {reason}',
    'memory.export.unsupported': 'Export is not supported here.'
  }
};

registerMessages(MEMORY_MESSAGES);

/* ==========================================================================
 * DOM / 文本辅助
 * ========================================================================== */

/** 创建带类名与文本的元素 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/**
 * 取当前语言文案（缺失时回退中文常量）。
 *
 * @param {string} key i18n 键
 * @param {string} fallback 中文兜底
 * @param {Record<string, string|number>} [params] 插值参数
 * @returns {string}
 */
function tr(key, fallback, params) {
  return t(key, params, fallback);
}

/**
 * 构造可随语言切换重绘的状态文案规格。
 *
 * @param {string} key i18n 键
 * @param {string} fallback 中文兜底
 * @param {Record<string, string|number>} [params] 插值参数
 * @returns {{key:string,fallback:string,params?:Record<string,string|number>}}
 */
function msg(key, fallback, params) {
  return params ? { key, fallback, params } : { key, fallback };
}

/** 把任意异常转为可读文本（外壳侧错误可能是字符串或对象） */
function toErrorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return String(err);
}

/** 兜底脱敏：不允许 Bearer / Key 片段进入 UI 或日志，并截断超长错误 */
function sanitizeText(text) {
  const raw = String(text === null || text === undefined ? '' : text);
  return truncateChars(
    raw.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [已隐藏]').replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[已隐藏]'),
    400
  );
}

/** 按 Unicode 码点截断（避免 emoji / 中文被 UTF-16 拆坏） */
function truncateChars(text, max) {
  const raw = typeof text === 'string' ? text : String(text === null || text === undefined ? '' : text);
  const chars = Array.from(raw);
  return chars.length > max ? chars.slice(0, max).join('') : raw;
}

/** 设置 hidden（同时写属性，便于 DOM 断言与宿主样式） */
function setHidden(node, hidden) {
  if (!node) return;
  if (hidden) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
  node.hidden = hidden === true;
}

/** 兼容 `event.target.closest` 与最小 DOM 桩：向上查找最近的匹配元素 */
function closestOf(node, selector) {
  let current = node;
  while (current) {
    if (typeof current.closest === 'function') {
      try {
        const hit = current.closest(selector);
        if (hit) return hit;
      } catch (_) {
        /* 选择器能力缺失时继续逐层匹配 */
      }
    }
    if (typeof current.matches === 'function') {
      try {
        if (current.matches(selector)) return current;
      } catch (_) {
        /* 忽略非法选择器 */
      }
    }
    current = current.parentNode || null;
  }
  return null;
}

/** 切换 class（classList 缺失时降级为字符串拼接） */
function setActiveClass(node, name, on) {
  if (!node) return;
  if (node.classList && typeof node.classList.toggle === 'function') {
    node.classList.toggle(name, on === true);
    return;
  }
  const parts = String(node.className || '').split(/\s+/).filter(Boolean);
  const index = parts.indexOf(name);
  if (on && index === -1) parts.push(name);
  if (!on && index !== -1) parts.splice(index, 1);
  node.className = parts.join(' ');
}

/**
 * 归一化历史条数上限：非有限数→默认 20；截断取整并钳制 0–50。
 *
 * @param {*} value
 * @returns {number}
 */
function normalizeHistoryLimit(value) {
  let parsed;
  if (typeof value === 'number') parsed = value;
  else if (typeof value === 'string' && value.trim() !== '') parsed = Number(value);
  else return HISTORY_LIMIT_DEFAULT;
  if (!Number.isFinite(parsed)) return HISTORY_LIMIT_DEFAULT;
  return Math.min(HISTORY_LIMIT_MAX, Math.max(HISTORY_LIMIT_MIN, Math.trunc(parsed)));
}

/**
 * 前端兜底归一化 `getMemoryState()` 返回值（bridge 已归一化，此处防旧壳 / mock）。
 *
 * @param {*} raw
 * @returns {{enabled:boolean,historyLimit:number,summary:string,history:Array<{id:string,role:string,content:string,createdAtMs:number}>}}
 */
function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const history = [];
  const list = Array.isArray(source.history) ? source.history : [];

  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : '';
    const content = typeof item.content === 'string' ? item.content : '';
    const id = typeof item.id === 'string' ? item.id : '';
    if (!role || !content || !id) continue;
    const createdAtMs = typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs)
      ? item.createdAtMs
      : 0;
    history.push({ id, role, content, createdAtMs });
  }

  return {
    enabled: source.enabled !== false,
    historyLimit: normalizeHistoryLimit(source.historyLimit),
    summary: typeof source.summary === 'string' ? truncateChars(source.summary, SUMMARY_MAX_CHARS) : '',
    history
  };
}

/**
 * 本地时间格式化；非法时间返回占位符。
 *
 * @param {number} createdAtMs
 * @returns {string}
 */
function formatTime(createdAtMs) {
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs <= 0) return '—';
  try {
    const locale = getLanguage() === 'en' ? 'en-US' : 'zh-CN';
    return new Date(createdAtMs).toLocaleString(locale);
  } catch (_) {
    return '—';
  }
}

/** 注入本页专用样式（幂等；颜色走 CSS 变量以随主题切换） */
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
  .memory-tab { display: flex; flex-direction: column; gap: 12px; color: inherit; }
  .memory-nav { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 6px; border-bottom: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); }
  .memory-nav-btn { padding: 5px 12px; font: inherit; color: inherit; background: var(--memory-btn-bg, rgba(127, 127, 127, 0.14)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .memory-nav-btn:hover { background: var(--memory-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .memory-nav-btn.is-active { background: var(--memory-btn-bg-active, rgba(127, 127, 127, 0.3)); font-weight: 600; }
  .memory-nav-btn:focus-visible { outline: 2px solid var(--memory-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  .memory-panel { display: flex; flex-direction: column; gap: 10px; }
  .memory-panel[hidden] { display: none; }
  .memory-privacy-banner { padding: 6px 8px; font-size: 12px; line-height: 1.5; color: var(--text-dim, #9aa0b3); background: var(--memory-privacy-bg, rgba(127, 127, 127, 0.08)); border-left: 3px solid var(--memory-warn, #e8a33d); border-radius: 4px; }
  .memory-privacy-banner[hidden] { display: none; }
  .memory-privacy { margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-dim, #9aa0b3); }
  .memory-status { min-height: 16px; font-size: 12px; word-break: break-word; }
  .memory-status[data-state="ok"] { color: var(--memory-ok, #2f9e44); }
  .memory-status[data-state="error"] { color: var(--memory-error, #e03131); }
  .memory-list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; padding: 8px; border: 1px dashed var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; }
  .memory-empty { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  .memory-empty[hidden] { display: none; }
  .memory-item { display: flex; flex-direction: column; gap: 4px; padding: 8px; background: var(--memory-item-bg, rgba(127, 127, 127, 0.06)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; }
  .memory-item-head { display: flex; align-items: center; gap: 8px; }
  .memory-item-role { font-size: 11px; font-weight: 600; color: var(--text-dim, #9aa0b3); }
  .memory-item-time { flex: 1 1 auto; font-size: 11px; color: var(--text-dim, #9aa0b3); }
  .memory-item-body { font-size: 13px; white-space: pre-wrap; word-break: break-word; }
  .memory-btn { padding: 5px 12px; font: inherit; color: inherit; background: var(--memory-btn-bg, rgba(127, 127, 127, 0.14)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .memory-btn:hover:not([disabled]) { background: var(--memory-btn-bg-hover, rgba(127, 127, 127, 0.26)); }
  .memory-btn[disabled] { opacity: 0.5; cursor: not-allowed; }
  .memory-btn--danger { color: var(--memory-error, #e03131); border-color: var(--memory-error, #e03131); }
  .memory-btn--confirm { color: var(--memory-error, #e03131); border-color: var(--memory-error, #e03131); font-weight: 600; }
  .memory-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .memory-field { display: flex; flex-direction: column; gap: 4px; }
  .memory-field > span { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  .memory-field input[type="number"] { box-sizing: border-box; width: 96px; padding: 5px 8px; font: inherit; color: inherit; background: var(--memory-input-bg, rgba(0, 0, 0, 0.28)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; }
  .memory-field input[type="number"]:focus { outline: 2px solid var(--memory-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  .memory-field input[disabled] { opacity: 0.55; cursor: not-allowed; }
  .memory-check { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  .memory-summary { box-sizing: border-box; width: 100%; min-height: 180px; padding: 8px; font: inherit; color: inherit; background: var(--memory-input-bg, rgba(0, 0, 0, 0.28)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; resize: vertical; }
  .memory-summary:focus { outline: 2px solid var(--memory-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  .memory-summary[disabled] { opacity: 0.55; cursor: not-allowed; }
  .memory-hint { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  .memory-export { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px dashed var(--memory-border, rgba(127, 127, 127, 0.32)); }
  .memory-export-label { font-size: 12px; color: var(--text-dim, #9aa0b3); }
  .memory-select { padding: 5px 8px; font: inherit; color: inherit; background: var(--memory-input-bg, rgba(0, 0, 0, 0.28)); border: 1px solid var(--memory-border, rgba(127, 127, 127, 0.32)); border-radius: 6px; cursor: pointer; }
  .memory-select:focus { outline: 2px solid var(--memory-focus, rgba(90, 150, 255, 0.55)); outline-offset: -1px; }
  `;
  (document.head || document.documentElement).appendChild(style);
}

/* ==========================================================================
 * 导出聊天记录（由原「文字样式」页迁入；沿用 C-CHAT-EXPORT@1 同一协议）
 * ========================================================================== */

const EXPORT_RESULT_TIMEOUT_MS = 12000;
const CHAT_EXPORT_RESULT_CHANNEL = 'moe:chat-export-result';
/** 记忆变更广播通道：主窗聊天成功后广播，设置窗监听以实时刷新列表（与 chatController 一致） */
const MEMORY_CHANGED_CHANNEL = 'moe:memory-changed';
const EXPORT_FORMATS = Object.freeze(['md', 'json']);

/**
 * 归一导出格式：仅 md / json（大小写不敏感），其余回退 md。
 * @param {*} value
 * @returns {'md'|'json'}
 */
function normalizeExportFormat(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EXPORT_FORMATS.includes(raw) ? raw : 'md';
}

/**
 * 导出回执监听器（BroadcastChannel）。不可用返回 null（调用方超时后中性提示，不伪造成功）。
 * @param {Function|false|null|undefined} Ctor
 */
function createExportResultListener(Ctor) {
  if (Ctor === false) return null;
  const ChannelCtor = Ctor || (typeof BroadcastChannel === 'function' ? BroadcastChannel : null);
  if (!ChannelCtor) return null;

  let channel = null;
  try {
    channel = new ChannelCtor(CHAT_EXPORT_RESULT_CHANNEL);
  } catch (_) {
    return null;
  }

  const pending = new Map();
  const onMessage = (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    const requestId = typeof data.requestId === 'string' ? data.requestId : '';
    const waiter = pending.get(requestId);
    if (!waiter) return;
    pending.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.resolve(data);
  };

  try {
    channel.addEventListener('message', onMessage);
  } catch (_) {
    try { channel.close(); } catch (_e) { /* 忽略 */ }
    return null;
  }

  return {
    wait(requestId, timeoutMs) {
      const rid = typeof requestId === 'string' ? requestId : '';
      const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : EXPORT_RESULT_TIMEOUT_MS;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(rid);
          resolve(null);
        }, timeout);
        pending.set(rid, { resolve, timer });
      });
    },
    dispose() {
      pending.forEach((waiter) => {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      });
      pending.clear();
      try { channel.removeEventListener('message', onMessage); } catch (_) { /* 忽略 */ }
      try { channel.close(); } catch (_) { /* 忽略 */ }
      channel = null;
    }
  };
}

/**
 * 创建「记忆已变更」监听器（BroadcastChannel）。不可用返回 null（安全降级，仅失去实时刷新）。
 * 收到任意 `moe:memory-changed` 消息后回调 `onChanged`（异常吞掉，不影响监听）。
 *
 * @param {Function|false|null|undefined} Ctor 可注入的 BroadcastChannel 构造器（测试用；false=禁用）
 * @param {() => void} onChanged 收到通知时的回调
 * @returns {{dispose: () => void}|null}
 */
function createMemoryChangeListener(Ctor, onChanged) {
  if (Ctor === false) return null;
  const ChannelCtor = Ctor || (typeof BroadcastChannel === 'function' ? BroadcastChannel : null);
  if (!ChannelCtor || typeof onChanged !== 'function') return null;

  let channel = null;
  try {
    channel = new ChannelCtor(MEMORY_CHANGED_CHANNEL);
  } catch (_) {
    return null;
  }

  const onMessage = () => {
    try { onChanged(); } catch (_) { /* 回调异常不影响监听 */ }
  };

  try {
    channel.addEventListener('message', onMessage);
  } catch (_) {
    try { channel.close(); } catch (_e) { /* 忽略 */ }
    return null;
  }

  return {
    dispose() {
      try { channel.removeEventListener('message', onMessage); } catch (_) { /* 忽略 */ }
      try { channel.close(); } catch (_) { /* 忽略 */ }
      channel = null;
    }
  };
}

/* ==========================================================================
 * 页签实现
 * ========================================================================== */

/**
 * 创建「对话与记忆」页签。
 *
 * @param {HTMLElement} container 设置页壳提供的 `#tab-memory` 空容器
 * @param {{bridge?: object}} [deps]
 * @returns {{ dispose: () => void }}
 */
export function createMemoryTab(container, deps) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('[memoryTab] container 必须是可挂载的 HTMLElement');
  }

  const options = deps && typeof deps === 'object' ? deps : {};
  const bridge = options.bridge && typeof options.bridge === 'object' ? options.bridge : null;
  const runtime = bridge && typeof bridge.runtime === 'string' ? bridge.runtime : 'unknown';
  const exportResultTimeoutMs = Number.isFinite(options.exportResultTimeoutMs)
    ? options.exportResultTimeoutMs
    : EXPORT_RESULT_TIMEOUT_MS;
  const exportListener = createExportResultListener(options.broadcastChannelCtor);

  const memoryAvailable = !!bridge && MEMORY_METHODS.every((name) => typeof bridge[name] === 'function');
  const hasLlmChat = !!bridge && typeof bridge.llmChat === 'function';

  // 「记忆已变更」实时刷新监听：主窗聊天成功后经 BroadcastChannel 广播，本页据此重读并刷新列表。
  // BroadcastChannel 不可用 → null（安全降级，仅失去实时刷新，其它功能不受影响）。
  const memoryChangeListener = memoryAvailable
    ? createMemoryChangeListener(options.broadcastChannelCtor, () => {
        if (!destroyed) {
          loadState({ quiet: true }).catch(() => { /* loadState 内部已兜底 */ });
        }
      })
    : null;

  /** 最近一次归一化后的记忆状态（仅内存） */
  let state = normalizeState(null);
  /** 用户编辑过摘要且尚未保存：刷新时不覆盖输入 */
  let summaryEdited = false;
  /** 操作进行中标志（防止并发写） */
  let summaryBusy = false;
  let settingsBusy = false;
  let exportBusy = false;
  let clearingHistory = false;
  let clearingAll = false;
  const deletingIds = new Set();

  /** 两步确认状态与定时器 */
  const confirmState = { history: false, all: false };
  let historyConfirmTimer = null;
  let allConfirmTimer = null;

  /** 状态行文案规格（语言切换时重绘） */
  const statusSpecs = new Map();
  /** 事件绑定记录，便于 dispose 精确解绑 */
  const listeners = [];
  /** 页面是否已销毁 */
  let destroyed = false;
  /** 最近一次激活的子页 */
  let activeSub = 'history';

  ensureStyle();

  // ---------------- DOM 构建 ----------------

  const root = el('div', 'memory-tab');
  root.dataset.role = 'memory-tab';

  // 子导航
  const nav = el('nav', 'memory-nav');
  nav.dataset.role = 'memory-nav';

  const navButtons = [];
  /**
   * @param {'history'|'summary'|'settings'} sub
   * @param {string} key
   * @param {string} fallback
   * @returns {HTMLButtonElement}
   */
  function createNavButton(sub, key, fallback) {
    const button = el('button', 'memory-nav-btn', tr(key, fallback));
    button.type = 'button';
    button.dataset.memoryNav = sub;
    button.dataset.i18n = key;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', 'false');
    navButtons.push(button);
    nav.appendChild(button);
    return button;
  }

  createNavButton('history', 'memory.nav.history', TEXT_NAV_HISTORY);
  createNavButton('summary', 'memory.nav.summary', TEXT_NAV_SUMMARY);
  createNavButton('settings', 'memory.nav.settings', TEXT_NAV_SETTINGS);

  // 常驻隐私提示（在「记忆设置」子页由面板内完整提示替代，避免重复）
  const privacyBanner = el('div', 'memory-privacy-banner', tr('memory.privacy.short', TEXT_PRIVACY_SHORT));
  privacyBanner.dataset.role = 'memory-privacy-banner';
  privacyBanner.dataset.i18n = 'memory.privacy.short';
  privacyBanner.setAttribute('aria-live', 'polite');

  // 全局状态行（加载 / 失败 / 超时提示）
  const globalStatus = el('div', 'memory-status');
  globalStatus.dataset.role = 'memory-status';
  globalStatus.setAttribute('aria-live', 'polite');

  // —— 对话历史 ——
  const historyPanel = el('section', 'memory-panel');
  historyPanel.dataset.memoryPanel = 'history';

  const historyList = el('div', 'memory-list');
  historyList.dataset.role = 'memory-history-list';

  const historyEmpty = el('div', 'memory-empty', tr('memory.empty.history', TEXT_EMPTY_HISTORY));
  historyEmpty.dataset.role = 'memory-history-empty';
  historyEmpty.dataset.i18n = 'memory.empty.history';

  const historyActions = el('div', 'memory-actions');
  const clearHistoryBtn = el('button', 'memory-btn memory-btn--danger', tr('memory.btn.clearHistory', TEXT_CLEAR_HISTORY));
  clearHistoryBtn.type = 'button';
  clearHistoryBtn.dataset.role = 'memory-clear-history';
  historyActions.appendChild(clearHistoryBtn);

  const historyStatus = el('div', 'memory-status');
  historyStatus.dataset.role = 'memory-history-status';
  historyStatus.setAttribute('aria-live', 'polite');

  // —— 导出聊天记录（由原「文字样式」页迁入，置于对话历史底部）——
  const exportRow = el('div', 'memory-export');
  exportRow.dataset.role = 'memory-export-row';
  const exportLabel = el('span', 'memory-export-label', tr('memory.export.format', TEXT_EXPORT_FORMAT));
  exportLabel.dataset.role = 'memory-export-format-label';
  exportLabel.dataset.i18n = 'memory.export.format';
  const exportFormat = el('select', 'memory-select');
  exportFormat.dataset.role = 'memory-export-format';
  [['md', 'Markdown'], ['json', 'JSON']].forEach(([value, label]) => {
    const opt = el('option', undefined, label);
    opt.value = value;
    exportFormat.appendChild(opt);
  });
  const exportBtn = el('button', 'memory-btn', tr('memory.export.button', TEXT_EXPORT_BUTTON));
  exportBtn.type = 'button';
  exportBtn.dataset.role = 'memory-export';
  exportBtn.dataset.i18n = 'memory.export.button';
  exportRow.appendChild(exportLabel);
  exportRow.appendChild(exportFormat);
  exportRow.appendChild(exportBtn);

  const exportStatus = el('div', 'memory-status');
  exportStatus.dataset.role = 'memory-export-status';
  exportStatus.setAttribute('aria-live', 'polite');

  historyPanel.appendChild(historyList);
  historyPanel.appendChild(historyEmpty);
  historyPanel.appendChild(historyActions);
  historyPanel.appendChild(historyStatus);
  historyPanel.appendChild(exportRow);
  historyPanel.appendChild(exportStatus);

  // —— 长期记忆 ——
  const summaryPanel = el('section', 'memory-panel');
  summaryPanel.dataset.memoryPanel = 'summary';

  const summaryInput = el('textarea', 'memory-summary');
  summaryInput.dataset.role = 'memory-summary';
  summaryInput.dataset.i18nPlaceholder = 'memory.summary.placeholder';
  summaryInput.placeholder = tr('memory.summary.placeholder', TEXT_PLACEHOLDER_SUMMARY);
  summaryInput.rows = 8;
  summaryInput.spellcheck = false;

  const summaryActions = el('div', 'memory-actions');
  const saveSummaryBtn = el('button', 'memory-btn', tr('memory.btn.saveSummary', TEXT_SAVE_SUMMARY));
  saveSummaryBtn.type = 'button';
  saveSummaryBtn.dataset.role = 'memory-summary-save';
  saveSummaryBtn.dataset.i18n = 'memory.btn.saveSummary';

  const generateSummaryBtn = el('button', 'memory-btn', tr('memory.btn.generateSummary', TEXT_GENERATE_SUMMARY));
  generateSummaryBtn.type = 'button';
  generateSummaryBtn.dataset.role = 'memory-summary-generate';
  generateSummaryBtn.dataset.i18n = 'memory.btn.generateSummary';

  const clearSummaryBtn = el('button', 'memory-btn memory-btn--danger', tr('memory.btn.clearSummary', TEXT_CLEAR_SUMMARY));
  clearSummaryBtn.type = 'button';
  clearSummaryBtn.dataset.role = 'memory-summary-clear';
  clearSummaryBtn.dataset.i18n = 'memory.btn.clearSummary';

  summaryActions.appendChild(saveSummaryBtn);
  summaryActions.appendChild(generateSummaryBtn);
  summaryActions.appendChild(clearSummaryBtn);

  const summaryStatus = el('div', 'memory-status');
  summaryStatus.dataset.role = 'memory-summary-status';
  summaryStatus.setAttribute('aria-live', 'polite');

  summaryPanel.appendChild(summaryInput);
  summaryPanel.appendChild(summaryActions);
  summaryPanel.appendChild(summaryStatus);

  // —— 记忆设置 ——
  const settingsPanel = el('section', 'memory-panel');
  settingsPanel.dataset.memoryPanel = 'settings';

  const enabledField = el('label', 'memory-check');
  const enabledInput = el('input');
  enabledInput.type = 'checkbox';
  enabledInput.dataset.role = 'memory-enabled';
  const enabledLabel = el('span', null, tr('memory.settings.enabled', TEXT_SETTINGS_ENABLED));
  enabledLabel.dataset.i18n = 'memory.settings.enabled';
  enabledField.appendChild(enabledInput);
  enabledField.appendChild(enabledLabel);

  const limitField = el('label', 'memory-field');
  const limitLabel = el('span', null, tr('memory.settings.limit', TEXT_SETTINGS_LIMIT));
  limitLabel.dataset.i18n = 'memory.settings.limit';
  const limitInput = el('input');
  limitInput.type = 'number';
  limitInput.min = String(HISTORY_LIMIT_MIN);
  limitInput.max = String(HISTORY_LIMIT_MAX);
  limitInput.step = '1';
  limitInput.value = String(state.historyLimit);
  limitInput.dataset.role = 'memory-history-limit';
  const limitHint = el('div', 'memory-hint', tr('memory.settings.limitHint', TEXT_SETTINGS_LIMIT_HINT));
  limitHint.dataset.i18n = 'memory.settings.limitHint';
  limitField.appendChild(limitLabel);
  limitField.appendChild(limitInput);
  limitField.appendChild(limitHint);

  const privacyFull = el('p', 'memory-privacy', tr('memory.privacy.full', TEXT_PRIVACY_FULL));
  privacyFull.dataset.role = 'memory-privacy';
  privacyFull.dataset.i18n = 'memory.privacy.full';

  const settingsActions = el('div', 'memory-actions');
  const clearAllBtn = el('button', 'memory-btn memory-btn--danger', tr('memory.btn.clearAll', TEXT_CLEAR_ALL));
  clearAllBtn.type = 'button';
  clearAllBtn.dataset.role = 'memory-clear-all';
  settingsActions.appendChild(clearAllBtn);

  const settingsStatus = el('div', 'memory-status');
  settingsStatus.dataset.role = 'memory-settings-status';
  settingsStatus.setAttribute('aria-live', 'polite');

  settingsPanel.appendChild(enabledField);
  settingsPanel.appendChild(limitField);
  settingsPanel.appendChild(privacyFull);
  settingsPanel.appendChild(settingsActions);
  settingsPanel.appendChild(settingsStatus);

  root.appendChild(nav);
  root.appendChild(privacyBanner);
  root.appendChild(globalStatus);
  root.appendChild(historyPanel);
  root.appendChild(summaryPanel);
  root.appendChild(settingsPanel);
  container.appendChild(root);

  const panels = { history: historyPanel, summary: summaryPanel, settings: settingsPanel };

  // ---------------- 状态行 ----------------

  /**
   * 解析状态文案规格（字符串 / i18n 规格）。
   *
   * @param {string|{key:string,fallback:string,params?:object}} spec
   * @returns {string}
   */
  function resolveStatusSpec(spec) {
    if (spec && typeof spec === 'object' && typeof spec.key === 'string') {
      return tr(spec.key, spec.fallback, spec.params);
    }
    return spec === null || spec === undefined ? '' : String(spec);
  }

  /**
   * 写入状态行（统一脱敏）。
   *
   * @param {HTMLElement} node
   * @param {string|{key:string,fallback:string,params?:object}} text
   * @param {'info'|'ok'|'error'} [stateName]
   */
  function setStatus(node, text, stateName) {
    if (destroyed || !node) return;
    statusSpecs.set(node, text);
    node.textContent = sanitizeText(resolveStatusSpec(text));
    node.dataset.state = stateName || 'info';
  }

  /** 语言切换后重绘所有状态行文案 */
  function refreshStatusText() {
    statusSpecs.forEach((spec, node) => {
      node.textContent = sanitizeText(resolveStatusSpec(spec));
    });
  }

  /** 绑定事件并记录，dispose 时统一解绑 */
  function on(target, type, handler) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    listeners.push({ target, type, handler });
  }

  /**
   * 执行异步操作并兜底未处理异常：只记录脱敏后的错误消息，不打印正文 / 摘要。
   *
   * @param {Promise<unknown>|unknown} task
   */
  function runTask(task) {
    Promise.resolve(task).catch((err) => {
      if (destroyed) return;
      console.warn('[memoryTab] 操作异常:', sanitizeText(toErrorMessage(err)));
    });
  }

  // ---------------- 子页切换（仅显隐，不重建） ----------------

  /**
   * 激活子页；隐私提示保证在任意子页至少出现一次。
   *
   * @param {'history'|'summary'|'settings'} sub
   */
  function setActive(sub) {
    if (!panels[sub]) return;
    activeSub = sub;

    for (let i = 0; i < navButtons.length; i += 1) {
      const button = navButtons[i];
      const isActive = button.dataset.memoryNav === sub;
      setActiveClass(button, 'is-active', isActive);
      button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }

    setHidden(historyPanel, sub !== 'history');
    setHidden(summaryPanel, sub !== 'summary');
    setHidden(settingsPanel, sub !== 'settings');
    // 「记忆设置」面板内已有完整隐私提示，避免顶部重复
    setHidden(privacyBanner, sub === 'settings');
  }

  // ---------------- 两步确认 ----------------

  /** 清理某个确认定时器 */
  function clearConfirmTimer(kind) {
    if (kind === 'history' && historyConfirmTimer !== null) {
      clearTimeout(historyConfirmTimer);
      historyConfirmTimer = null;
    }
    if (kind === 'all' && allConfirmTimer !== null) {
      clearTimeout(allConfirmTimer);
      allConfirmTimer = null;
    }
  }

  /** 复位按钮确认态（不改写状态行） */
  function resetConfirm(kind) {
    clearConfirmTimer(kind);
    confirmState[kind] = false;
    const button = kind === 'history' ? clearHistoryBtn : clearAllBtn;
    button.dataset.confirm = '0';
    setActiveClass(button, 'memory-btn--confirm', false);
    refreshActionLabels();
  }

  /** 根据确认态刷新两个清空按钮的文案（语言切换时也调用） */
  function refreshActionLabels() {
    if (destroyed) return;
    clearHistoryBtn.textContent = confirmState.history
      ? tr('memory.btn.confirmAgain', TEXT_CONFIRM_AGAIN)
      : tr('memory.btn.clearHistory', TEXT_CLEAR_HISTORY);
    clearAllBtn.textContent = confirmState.all
      ? tr('memory.btn.confirmAgain', TEXT_CONFIRM_AGAIN)
      : tr('memory.btn.clearAll', TEXT_CLEAR_ALL);
    clearHistoryBtn.dataset.confirm = confirmState.history ? '1' : '0';
    clearAllBtn.dataset.confirm = confirmState.all ? '1' : '0';
    setActiveClass(clearHistoryBtn, 'memory-btn--confirm', confirmState.history);
    setActiveClass(clearAllBtn, 'memory-btn--confirm', confirmState.all);
  }

  /**
   * 首次点击：进入确认态并在 5s 后自动复位。
   *
   * @param {'history'|'all'} kind
   * @param {HTMLElement} statusNode
   */
  function armConfirm(kind, statusNode) {
    clearConfirmTimer(kind);
    confirmState[kind] = true;
    refreshActionLabels();
    setStatus(statusNode, msg('memory.confirm.pending', TEXT_CONFIRM_PENDING), 'info');
    const timer = setTimeout(() => {
      if (kind === 'history') historyConfirmTimer = null;
      else allConfirmTimer = null;
      if (destroyed) return;
      confirmState[kind] = false;
      refreshActionLabels();
      setStatus(statusNode, msg('memory.confirm.expired', TEXT_CONFIRM_EXPIRED), 'info');
    }, CONFIRM_TIMEOUT_MS);
    if (kind === 'history') historyConfirmTimer = timer;
    else allConfirmTimer = timer;
  }

  // ---------------- 可用性 ----------------

  /** 根据能力 / 进行中状态同步控件禁用 */
  function applyAvailability() {
    if (destroyed) return;
    const disabled = !memoryAvailable;
    clearHistoryBtn.disabled = disabled || clearingHistory;
    clearAllBtn.disabled = disabled || clearingAll;
    saveSummaryBtn.disabled = disabled || summaryBusy;
    clearSummaryBtn.disabled = disabled || summaryBusy;
    generateSummaryBtn.disabled = disabled || !hasLlmChat || summaryBusy;
    summaryInput.disabled = disabled;
    enabledInput.disabled = disabled || settingsBusy;
    limitInput.disabled = disabled || settingsBusy;
  }

  // ---------------- 渲染 ----------------

  /** 渲染对话历史（内容只用 textContent，防注入） */
  function renderHistory() {
    if (destroyed) return;

    historyList.textContent = '';
    const sorted = state.history.slice().sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

    for (let index = 0; index < sorted.length; index += 1) {
      const entry = sorted[index];

      const item = el('div', 'memory-item');
      item.dataset.memoryItemId = entry.id;

      const head = el('div', 'memory-item-head');
      const role = el('span', 'memory-item-role', entry.role === 'assistant'
        ? tr('memory.role.assistant', TEXT_ROLE_ASSISTANT)
        : tr('memory.role.user', TEXT_ROLE_USER));
      role.dataset.role = 'memory-item-role';

      const time = el('span', 'memory-item-time', formatTime(entry.createdAtMs));
      time.dataset.role = 'memory-item-time';

      const deleteBtn = el('button', 'memory-btn memory-btn--danger', tr('memory.btn.delete', TEXT_DELETE));
      deleteBtn.type = 'button';
      deleteBtn.dataset.role = 'memory-delete-item';
      deleteBtn.dataset.i18n = 'memory.btn.delete';

      head.appendChild(role);
      head.appendChild(time);
      head.appendChild(deleteBtn);

      const body = el('div', 'memory-item-body', entry.content);
      body.dataset.role = 'memory-item-content';

      item.appendChild(head);
      item.appendChild(body);
      historyList.appendChild(item);
    }

    setHidden(historyEmpty, sorted.length > 0);
  }

  /** 渲染设置控件（不影响摘要编辑） */
  function renderSettings() {
    if (destroyed) return;
    enabledInput.checked = state.enabled === true;
    limitInput.value = String(state.historyLimit);
  }

  /**
   * 渲染摘要文本域。
   *
   * @param {boolean} overwrite 是否覆盖用户正在编辑的内容
   */
  function renderSummary(overwrite) {
    if (destroyed) return;
    if (overwrite || !summaryEdited) {
      summaryInput.value = state.summary;
    }
  }

  // ---------------- bridge 调用 ----------------

  /** 读取并归一化记忆状态；失败抛错交由调用方兜底 */
  async function fetchState() {
    const fn = bridge && typeof bridge.getMemoryState === 'function' ? bridge.getMemoryState : null;
    if (!fn) throw new Error(tr('memory.status.unsupported', TEXT_UNSUPPORTED));
    const raw = await fn.call(bridge);
    return normalizeState(raw);
  }

  /**
   * 从后端重新加载并渲染。
   *
   * @param {{overwriteSummary?: boolean, quiet?: boolean}} [opts]
   * @returns {Promise<boolean>}
   */
  async function loadState(opts) {
    const options2 = opts && typeof opts === 'object' ? opts : {};
    const overwriteSummary = options2.overwriteSummary === true;
    const quiet = options2.quiet === true;
    if (!memoryAvailable || destroyed) return false;

    try {
      const next = await fetchState();
      state = next;
      renderHistory();
      renderSettings();
      if (overwriteSummary || !summaryEdited) {
        summaryInput.value = next.summary;
        summaryEdited = false;
      }
      setStatus(globalStatus, msg('memory.status.loaded', TEXT_LOADED, { count: next.history.length }), 'ok');
      return true;
    } catch (err) {
      if (!quiet) {
        setStatus(
          globalStatus,
          msg('memory.status.loadFailed', TEXT_LOAD_FAILED, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
      return false;
    }
  }

  /** 初次加载：loading → 成功/失败状态（loadState 内部写入结果状态） */
  async function initialLoad() {
    if (!memoryAvailable) return;
    setStatus(globalStatus, msg('memory.status.loading', TEXT_LOADING), 'info');
    await loadState({ overwriteSummary: true });
  }

  // ---------------- 对话历史操作 ----------------

  /**
   * 删除单条记忆。
   *
   * @param {string} id
   * @param {HTMLElement|null} button
   */
  async function handleDelete(id, button) {
    if (!memoryAvailable || !id || deletingIds.has(id) || destroyed) return;
    deletingIds.add(id);
    if (button) button.disabled = true;
    setStatus(historyStatus, msg('memory.status.deleting', TEXT_DELETING), 'info');

    try {
      const ok = await bridge.deleteMemoryItem(id);
      if (destroyed) return;
      if (ok === true) {
        // 本地先移除，保证即使随后刷新失败 UI 也立即一致
        state.history = state.history.filter((entry) => entry.id !== id);
        renderHistory();
        setStatus(historyStatus, msg('memory.status.deleteOk', TEXT_DELETE_OK), 'ok');
        await loadState({ quiet: true });
      } else {
        setStatus(historyStatus, msg('memory.status.deleteFail', TEXT_DELETE_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(
          historyStatus,
          msg('memory.status.deleteFailReason', TEXT_DELETE_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      deletingIds.delete(id);
      if (button) button.disabled = !memoryAvailable;
      applyAvailability();
    }
  }

  /** 历史列表点击委托：命中删除按钮才处理 */
  function onHistoryListClick(event) {
    const target = event && event.target ? event.target : null;
    const button = closestOf(target, '[data-role="memory-delete-item"]');
    if (!button || button.disabled) return;

    const item = closestOf(button, '[data-memory-item-id]');
    if (!item) return;
    const id = item.dataset.memoryItemId || item.getAttribute('data-memory-item-id');
    if (!id) return;

    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    handleDelete(id, button).catch((err) => {
      if (!destroyed) {
        setStatus(
          historyStatus,
          msg('memory.status.deleteFailReason', TEXT_DELETE_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    });
  }

  /** 清空对话历史（两步确认） */
  async function onClearHistoryClick() {
    if (!memoryAvailable || clearingHistory) return;
    if (!confirmState.history) {
      armConfirm('history', historyStatus);
      return;
    }
    resetConfirm('history');

    clearingHistory = true;
    applyAvailability();
    setStatus(historyStatus, msg('memory.status.clearingHistory', TEXT_CLEARING_HISTORY), 'info');

    try {
      const ok = await bridge.clearMemoryHistory();
      if (destroyed) return;
      if (ok === true) {
        state.history = [];
        renderHistory();
        setStatus(historyStatus, msg('memory.status.clearHistoryOk', TEXT_CLEAR_HISTORY_OK), 'ok');
        await loadState({ quiet: true });
      } else {
        setStatus(historyStatus, msg('memory.status.clearHistoryFail', TEXT_CLEAR_HISTORY_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(
          historyStatus,
          msg('memory.status.clearHistoryFailReason', TEXT_CLEAR_HISTORY_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      clearingHistory = false;
      applyAvailability();
    }
  }

  /** 导出聊天记录（复用原 C-CHAT-EXPORT@1 协议；不依赖记忆后端能力） */
  async function handleExport() {
    if (destroyed || exportBusy) return;
    const send = bridge && typeof bridge.sendSettingsCommand === 'function'
      ? bridge.sendSettingsCommand
      : null;
    if (!send) {
      setStatus(exportStatus, msg('memory.export.unsupported', TEXT_EXPORT_UNSUPPORTED), 'error');
      return;
    }

    const format = normalizeExportFormat(exportFormat.value);
    const requestId = `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    exportBusy = true;
    exportBtn.disabled = true;
    setStatus(exportStatus, msg('memory.export.exporting', TEXT_EXPORTING), 'info');

    const waiting = exportListener ? exportListener.wait(requestId, exportResultTimeoutMs) : null;
    try {
      await send.call(bridge, 'export-chat', { format, requestId });
    } catch (_) { /* 回执超时后按中性提示 */ }

    const result = waiting ? await waiting : null;
    exportBusy = false;
    if (destroyed) return;
    exportBtn.disabled = false;

    if (!result || typeof result !== 'object') {
      setStatus(exportStatus, msg('memory.export.pending', TEXT_EXPORT_PENDING), 'info');
      return;
    }
    if (result.empty === true) {
      setStatus(exportStatus, msg('memory.export.empty', TEXT_EXPORT_EMPTY), 'error');
      return;
    }
    if (result.canceled === true) {
      setStatus(exportStatus, msg('memory.export.canceled', TEXT_EXPORT_CANCELED), 'info');
      return;
    }
    if (result.ok === true) {
      const path = typeof result.path === 'string' ? result.path : '';
      setStatus(
        exportStatus,
        path
          ? msg('memory.export.successPath', TEXT_EXPORT_SUCCESS_PATH, { path })
          : msg('memory.export.success', TEXT_EXPORT_SUCCESS),
        'ok'
      );
      return;
    }
    const reason = result && typeof result.error === 'string' ? sanitizeText(result.error) : '';
    setStatus(
      exportStatus,
      reason
        ? msg('memory.export.failedReason', TEXT_EXPORT_FAILED_REASON, { reason })
        : msg('memory.export.failed', TEXT_EXPORT_FAILED),
      'error'
    );
  }

  // ---------------- 长期记忆操作 ----------------

  /**
   * 保存摘要（空字符串=清空）。
   */
  async function onSaveSummaryClick() {
    if (!memoryAvailable || summaryBusy) return;

    const text = truncateChars(summaryInput.value, SUMMARY_MAX_CHARS);
    summaryInput.value = text;
    summaryBusy = true;
    applyAvailability();
    setStatus(summaryStatus, msg('memory.status.summarySaving', TEXT_SUMMARY_SAVING), 'info');

    try {
      const ok = await bridge.setMemorySummary(text);
      if (destroyed) return;
      if (ok === true) {
        state.summary = text;
        summaryEdited = false;
        setStatus(
          summaryStatus,
          text
            ? msg('memory.status.summarySaved', TEXT_SUMMARY_SAVED)
            : msg('memory.status.summaryCleared', TEXT_SUMMARY_CLEARED),
          'ok'
        );
      } else {
        setStatus(summaryStatus, msg('memory.status.summarySaveFail', TEXT_SUMMARY_SAVE_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(
          summaryStatus,
          msg('memory.status.summarySaveFailReason', TEXT_SUMMARY_SAVE_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      summaryBusy = false;
      applyAvailability();
    }
  }

  /**
   * 把最近的历史格式化为 transcript（按码点截断到 ≤20000）。
   * 从最近往最旧拼装，超出预算即丢弃更旧内容。
   *
   * @param {Array<{role:string,content:string,createdAtMs:number}>} history
   * @returns {string}
   */
  function buildTranscript(history) {
    const recent = history.slice(-TRANSCRIPT_MAX_ITEMS);
    const lines = [];

    for (let index = 0; index < recent.length; index += 1) {
      const item = recent[index];
      const role = item.role === 'assistant'
        ? tr('memory.role.assistant', TEXT_ROLE_ASSISTANT)
        : tr('memory.role.user', TEXT_ROLE_USER);
      const content = String(item.content || '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!content) continue;
      lines.push(`${role}: ${content}`);
    }

    let transcript = '';
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      const next = transcript ? `${line}\n${transcript}` : line;
      if (Array.from(next).length > TRANSCRIPT_MAX_CHARS) {
        if (!transcript) transcript = truncateChars(line, TRANSCRIPT_MAX_CHARS);
        break;
      }
      transcript = next;
    }
    return transcript;
  }

  /** 生成摘要：仅 llmChat 成功且写盘成功才覆盖现有摘要 */
  async function onGenerateSummaryClick() {
    if (!memoryAvailable || summaryBusy) return;
    if (!hasLlmChat) {
      setStatus(summaryStatus, msg('memory.status.summaryGenerateUnsupported', TEXT_SUMMARY_GENERATE_UNSUPPORTED), 'error');
      return;
    }

    summaryBusy = true;
    applyAvailability();
    setStatus(summaryStatus, msg('memory.status.summaryGenerating', TEXT_SUMMARY_GENERATING), 'info');

    try {
      const current = await fetchState();
      if (destroyed) return;

      if (current.history.length === 0) {
        setStatus(summaryStatus, msg('memory.status.summaryGenerateEmpty', TEXT_SUMMARY_GENERATE_EMPTY), 'info');
        return;
      }

      const transcript = buildTranscript(current.history);
      const messages = [
        { role: 'system', content: tr('memory.summaryPrompt', TEXT_SUMMARY_PROMPT) },
        { role: 'user', content: transcript }
      ];

      const result = await bridge.llmChat(messages);
      if (destroyed) return;

      if (!result || result.ok !== true || typeof result.content !== 'string' || result.content.trim() === '') {
        const reason = result && typeof result.error === 'string' && result.error
          ? sanitizeText(result.error)
          : '';
        setStatus(
          summaryStatus,
          reason
            ? msg('memory.status.summaryGenerateFailReason', TEXT_SUMMARY_GENERATE_FAIL_REASON, { reason })
            : msg('memory.status.summaryGenerateFail', TEXT_SUMMARY_GENERATE_FAIL),
          'error'
        );
        // 失败不调用 setMemorySummary，现有摘要保持不变
        return;
      }

      const reply = truncateChars(result.content, SUMMARY_MAX_CHARS);
      const saved = await bridge.setMemorySummary(reply);
      if (destroyed) return;

      if (saved !== true) {
        setStatus(summaryStatus, msg('memory.status.summarySaveFail', TEXT_SUMMARY_SAVE_FAIL), 'error');
        return;
      }

      state.summary = reply;
      summaryEdited = false;
      summaryInput.value = reply;
      setStatus(summaryStatus, msg('memory.status.summaryGenerateOk', TEXT_SUMMARY_GENERATE_OK), 'ok');
    } catch (err) {
      if (!destroyed) {
        setStatus(
          summaryStatus,
          msg('memory.status.summaryGenerateFailReason', TEXT_SUMMARY_GENERATE_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      summaryBusy = false;
      applyAvailability();
    }
  }

  /** 清空摘要 */
  async function onClearSummaryClick() {
    if (!memoryAvailable || summaryBusy) return;

    summaryBusy = true;
    applyAvailability();
    setStatus(summaryStatus, msg('memory.status.summarySaving', TEXT_SUMMARY_SAVING), 'info');

    try {
      const ok = await bridge.setMemorySummary('');
      if (destroyed) return;
      if (ok === true) {
        state.summary = '';
        summaryEdited = false;
        summaryInput.value = '';
        setStatus(summaryStatus, msg('memory.status.summaryCleared', TEXT_SUMMARY_CLEARED), 'ok');
      } else {
        setStatus(summaryStatus, msg('memory.status.summarySaveFail', TEXT_SUMMARY_SAVE_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(
          summaryStatus,
          msg('memory.status.summarySaveFailReason', TEXT_SUMMARY_SAVE_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      summaryBusy = false;
      applyAvailability();
    }
  }

  // ---------------- 记忆设置操作 ----------------

  /** 记忆开关：变更写入，失败回滚视觉 */
  async function onEnabledChange() {
    if (!memoryAvailable || settingsBusy) {
      enabledInput.checked = state.enabled;
      return;
    }

    const next = enabledInput.checked === true;
    const previous = state.enabled;
    if (next === previous) return;

    settingsBusy = true;
    applyAvailability();
    setStatus(settingsStatus, msg('memory.status.settingsSaving', TEXT_SETTINGS_SAVING), 'info');

    try {
      const ok = await bridge.setMemorySettings({ enabled: next });
      if (destroyed) return;
      if (ok === true) {
        state.enabled = next;
        setStatus(settingsStatus, msg('memory.status.settingsSaved', TEXT_SETTINGS_SAVED), 'ok');
      } else {
        enabledInput.checked = previous;
        setStatus(settingsStatus, msg('memory.status.settingsFail', TEXT_SETTINGS_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        enabledInput.checked = previous;
        setStatus(
          settingsStatus,
          msg('memory.status.settingsFailReason', TEXT_SETTINGS_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      settingsBusy = false;
      applyAvailability();
    }
  }

  /** 历史条数上限：0–50 整数，越界钳制；失败回滚输入框 */
  async function onLimitChange() {
    if (!memoryAvailable || settingsBusy) {
      limitInput.value = String(state.historyLimit);
      return;
    }

    const rawValue = limitInput.value;
    const parsed = Number(rawValue);
    if (rawValue === '' || !Number.isFinite(parsed)) {
      limitInput.value = String(state.historyLimit);
      setStatus(settingsStatus, msg('memory.status.limitInvalid', TEXT_LIMIT_INVALID), 'error');
      return;
    }

    const next = normalizeHistoryLimit(parsed);
    // 输入框立即显示钳制后的合法值
    limitInput.value = String(next);
    const previous = state.historyLimit;
    if (next === previous) return;

    settingsBusy = true;
    applyAvailability();
    setStatus(settingsStatus, msg('memory.status.settingsSaving', TEXT_SETTINGS_SAVING), 'info');

    try {
      const ok = await bridge.setMemorySettings({ historyLimit: next });
      if (destroyed) return;
      if (ok === true) {
        state.historyLimit = next;
        setStatus(settingsStatus, msg('memory.status.settingsSaved', TEXT_SETTINGS_SAVED), 'ok');
      } else {
        limitInput.value = String(previous);
        setStatus(settingsStatus, msg('memory.status.settingsFail', TEXT_SETTINGS_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        limitInput.value = String(previous);
        setStatus(
          settingsStatus,
          msg('memory.status.settingsFailReason', TEXT_SETTINGS_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      settingsBusy = false;
      applyAvailability();
    }
  }

  /** 清空全部记忆（两步确认） */
  async function onClearAllClick() {
    if (!memoryAvailable || clearingAll) return;
    if (!confirmState.all) {
      armConfirm('all', settingsStatus);
      return;
    }
    resetConfirm('all');

    clearingAll = true;
    applyAvailability();
    setStatus(settingsStatus, msg('memory.status.clearingAll', TEXT_CLEARING_ALL), 'info');

    try {
      const ok = await bridge.clearAllMemory();
      if (destroyed) return;
      if (ok === true) {
        state.history = [];
        state.summary = '';
        summaryEdited = false;
        summaryInput.value = '';
        renderHistory();
        setStatus(settingsStatus, msg('memory.status.clearAllOk', TEXT_CLEAR_ALL_OK), 'ok');
        await loadState({ overwriteSummary: true, quiet: true });
      } else {
        setStatus(settingsStatus, msg('memory.status.clearAllFail', TEXT_CLEAR_ALL_FAIL), 'error');
      }
    } catch (err) {
      if (!destroyed) {
        setStatus(
          settingsStatus,
          msg('memory.status.clearAllFailReason', TEXT_CLEAR_ALL_FAIL_REASON, { reason: sanitizeText(toErrorMessage(err)) }),
          'error'
        );
      }
    } finally {
      clearingAll = false;
      applyAvailability();
    }
  }

  // ---------------- 语言切换 ----------------

  /** 语言变化：重绘静态绑定、按钮确认态、历史列表与状态行（不重建 DOM） */
  function refreshLanguage() {
    if (destroyed) return;
    applyI18n(root);
    refreshActionLabels();
    renderHistory();
    refreshStatusText();
  }

  let unsubscribeLanguage = null;
  if (typeof onLanguageChange === 'function') {
    unsubscribeLanguage = onLanguageChange(() => refreshLanguage());
  }

  // ---------------- 事件绑定 ----------------

  for (let i = 0; i < navButtons.length; i += 1) {
    const button = navButtons[i];
    on(button, 'click', () => setActive(button.dataset.memoryNav));
  }

  on(historyList, 'click', onHistoryListClick);
  on(clearHistoryBtn, 'click', () => { runTask(onClearHistoryClick()); });
  on(summaryInput, 'input', () => { summaryEdited = true; });
  on(saveSummaryBtn, 'click', () => { runTask(onSaveSummaryClick()); });
  on(generateSummaryBtn, 'click', () => { runTask(onGenerateSummaryClick()); });
  on(clearSummaryBtn, 'click', () => { runTask(onClearSummaryClick()); });
  on(enabledInput, 'change', () => { runTask(onEnabledChange()); });
  on(limitInput, 'change', () => { runTask(onLimitChange()); });
  on(clearAllBtn, 'click', () => { runTask(onClearAllClick()); });
  on(exportBtn, 'click', () => { runTask(handleExport()); });

  // ---------------- 初始化 ----------------

  setActive(activeSub);
  renderHistory();
  renderSettings();
  renderSummary(true);
  refreshActionLabels();
  applyAvailability();

  if (!memoryAvailable) {
    setStatus(
      globalStatus,
      runtime === 'browser'
        ? msg('memory.status.browserUnsupported', TEXT_BROWSER_UNSUPPORTED)
        : msg('memory.status.unsupported', TEXT_UNSUPPORTED),
      'error'
    );
    historyEmpty.hidden = false;
  } else {
    initialLoad().catch((err) => {
      // initialLoad 内部已兜底；此处仅防御意外同步异常
      if (!destroyed) {
        console.warn('[memoryTab] 初始加载异常:', sanitizeText(toErrorMessage(err)));
      }
    });
  }

  console.debug(
    '[memoryTab] 已挂载（记忆可用=%s，大模型可用=%s，外壳=%s）',
    memoryAvailable, hasLlmChat, runtime
  );

  // ---------------- 销毁 ----------------

  /** 幂等销毁：解绑事件、清理定时器、取消订阅、移除自建 DOM */
  function dispose() {
    if (destroyed) return;
    destroyed = true;

    clearConfirmTimer('history');
    clearConfirmTimer('all');

    for (let i = 0; i < listeners.length; i += 1) {
      const item = listeners[i];
      try {
        item.target.removeEventListener(item.type, item.handler);
      } catch (_) {
        /* 单个解绑失败不影响销毁 */
      }
    }
    listeners.length = 0;

    if (typeof unsubscribeLanguage === 'function') {
      try {
        unsubscribeLanguage();
      } catch (_) {
        /* 取消语言订阅失败不影响销毁 */
      }
    }
    unsubscribeLanguage = null;

    if (exportListener) {
      try { exportListener.dispose(); } catch (_) { /* 导出监听释放失败不影响销毁 */ }
    }

    if (memoryChangeListener) {
      try { memoryChangeListener.dispose(); } catch (_) { /* 记忆变更监听释放失败不影响销毁 */ }
    }

    // 丢弃内存中的对话正文与摘要引用
    state = normalizeState(null);
    summaryEdited = false;
    summaryInput.value = '';
    historyList.textContent = '';
    statusSpecs.clear();

    if (root.parentNode && typeof root.parentNode.removeChild === 'function') {
      root.parentNode.removeChild(root);
    } else if (typeof root.remove === 'function') {
      root.remove();
    }
  }

  return { dispose };
}

export default createMemoryTab;