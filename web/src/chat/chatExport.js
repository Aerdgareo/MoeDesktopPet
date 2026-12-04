/**
 * chatExport.js —— 聊天记录导出内容构建（C-CHAT-EXPORT@1，R9）
 *
 * 职责：
 *  - `sanitizeExportText`：剔除 Bearer / sk- 令牌（R9.4 脱敏）；
 *  - `normalizeExportMessages`：role 白名单（user/assistant）、条数/长度上限、脱敏；
 *  - `buildChatExportContent`：按 json / txt / md 生成非空内容。
 *
 * 说明：
 *  - 本模块是纯函数集合（不访问 DOM / bridge），由主窗口 `main.js` 的 `export-chat`
 *    命令调用：从 `chatController.history()` 取历史 → 构建 content → `bridge.saveChatExport`；
 *  - 文案依赖注入的 `t()`（i18n），未注入时回退内置中文；
 *  - 安全：content 可能含聊天正文，本模块不打印任何内容。
 */

/** 支持格式（与 bridge normalizeChatExportInput 一致） */
export const CHAT_EXPORT_FORMATS = Object.freeze(['json', 'txt', 'md']);

/** 导出历史最大条数（与后端 report_chat_log 上限一致） */
export const CHAT_EXPORT_MAX_MESSAGES = 50;

/** 单条内容最大 Unicode 码点数 */
export const CHAT_EXPORT_CONTENT_MAX = 8000;

/**
 * 防御式取词：`t` 缺失/异常时回退 fallback。
 * @param {((key:string, params?:object, fallback?:string)=>string)|null|undefined} t
 * @param {string} key
 * @param {string} fallback
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
function tr(t, key, fallback, params) {
  if (typeof t === 'function') {
    try {
      const value = t(key, params, fallback);
      if (typeof value === 'string' && value && value !== key) return value;
    } catch (_) {
      /* 回退内置文案 */
    }
  }
  if (!params || typeof params !== 'object') return fallback;
  return fallback.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
  ));
}

/**
 * 导出文本脱敏：Bearer / sk- 令牌替换为掩码。
 * @param {*} value
 * @returns {string}
 */
export function sanitizeExportText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
}

/**
 * 归一导出消息：仅 user/assistant，≤50 条、每条 ≤8000 码点，并脱敏。
 * @param {*} messages
 * @returns {Array<{role:'user'|'assistant',content:string}>}
 */
export function normalizeExportMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (const item of list) {
    if (out.length >= CHAT_EXPORT_MAX_MESSAGES) break;
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
    if (!role || typeof item.content !== 'string') continue;
    const chars = Array.from(sanitizeExportText(item.content));
    const content = chars.length > CHAT_EXPORT_CONTENT_MAX
      ? chars.slice(0, CHAT_EXPORT_CONTENT_MAX).join('')
      : chars.join('');
    out.push({ role, content });
  }
  return out;
}

/**
 * 按格式构建导出内容（始终非空字符串）。
 *
 * @param {Array<{role:'user'|'assistant',content:string}>} messages 已归一的列表
 * @param {'json'|'txt'|'md'} format 导出格式；非法值按 json 处理
 * @param {{ exportedAt?: string, t?: Function }} [options]
 * @returns {string}
 */
export function buildChatExportContent(messages, format, options) {
  const list = Array.isArray(messages) ? messages : [];
  const opts = options && typeof options === 'object' ? options : {};
  const t = typeof opts.t === 'function' ? opts.t : null;
  const exportedAt = typeof opts.exportedAt === 'string' && opts.exportedAt
    ? opts.exportedAt
    : new Date().toISOString();
  const title = tr(t, 'export.title', 'MoeDesktopPet 聊天记录');
  const exportedLabel = tr(t, 'export.exportedAt', '导出时间');
  const roleLabel = (role) => (role === 'user'
    ? tr(t, 'chat.role.user', '我')
    : tr(t, 'chat.role.assistant', '桌宠'));
  const fmt = CHAT_EXPORT_FORMATS.includes(format) ? format : 'json';

  if (fmt === 'json') {
    return JSON.stringify({ title, exportedAt, messages: list }, null, 2);
  }

  if (fmt === 'md') {
    const lines = [`# ${title}`, '', `> ${exportedLabel}: ${exportedAt}`, ''];
    for (const item of list) {
      lines.push(`- **${roleLabel(item.role)}**: ${item.content}`);
    }
    return lines.join('\n');
  }

  const lines = [title, `${exportedLabel}: ${exportedAt}`, ''];
  for (const item of list) {
    lines.push(`[${roleLabel(item.role)}] ${item.content}`);
  }
  return lines.join('\n');
}

export default buildChatExportContent;