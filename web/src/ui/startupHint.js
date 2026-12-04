/**
 * startupHint.js —— 主窗口「启动使用提示」覆盖层（R3）
 *
 * 需求（R3）：
 *  - 主窗口启动（模型就绪）后显示「双击角色可弹出聊天窗」提示；
 *  - 提示内含「不再显示」复选框，**默认显示、默认不勾选**；
 *  - 勾选后关闭时把 `config.json.ui.chatStartupHintDismissed = true` 持久化
 *    （经 `bridge.setUiPrefs`），下次启动读取 `bridge.getUiPrefs()` 为 true 则不再弹出；
 *  - 未勾选关闭 → 不改配置（下次启动仍显示）。
 *
 * 实现要点：
 *  - 完全由 JS 动态创建 DOM（不修改 index.html），挂到 document.body；
 *  - 主题通过 CSS 变量（`--startup-hint-*`）取值，括号内保留深色 fallback，
 *    主窗口无 data-theme 时仍可读；
 *  - 具备可访问性语义：``role="dialog"`` + ``aria-live="polite"`` + ``aria-label``，
 *    复选框/关闭按钮均有可读标签；
 *  - 提供 `hitTest(x,y)`：交互层据此把提示卡片纳入「窗口内 UI 命中」，
 *    使穿透态下悬停提示卡片时窗口可点击（否则透明窗口无法点复选框/关闭）；
 *  - 无 document 环境（Node 单测）安全降级，不抛错。
 *
 * 文案由 i18n 注入（`startupHint.tip` / `startupHint.checkbox` / `startupHint.close`），
 * 缺失时回退内置中文，保证任何情况下不出现 undefined。
 */

/** 样式注入点 id（幂等注入） */
const STYLE_ID = 'pet-startup-hint-style';

/** DOM role 常量（验收 / 自动化定位用） */
const ROLE_ROOT = 'startup-hint';
const ROLE_TEXT = 'startup-hint-text';
const ROLE_CHECKBOX = 'startup-hint-checkbox';
const ROLE_CLOSE = 'startup-hint-close';

/** 内置中文回退（i18n 缺失时使用） */
const FALLBACK = Object.freeze({
  tip: '双击角色可弹出聊天窗',
  checkbox: '不再显示',
  close: '关闭启动提示'
});

/**
 * 往 document.head 注入本组件样式（幂等）。
 * @param {Document} doc
 */
function ensureStyle(doc) {
  if (!doc || !doc.getElementById) return;
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.pet-startup-hint {',
    '  position: fixed;',
    '  left: 50%;',
    '  bottom: 64px;',
    '  transform: translateX(-50%);',
    '  z-index: 9996;',
    '  pointer-events: none;',
    '  font-family: "Microsoft YaHei", "Segoe UI", system-ui, -apple-system, sans-serif;',
    '}',
    '.pet-startup-hint__card {',
    '  pointer-events: auto;',
    '  display: flex;',
    '  flex-direction: column;',
    '  gap: 10px;',
    '  min-width: 240px;',
    '  max-width: min(72vw, 380px);',
    '  padding: 14px 16px;',
    '  border-radius: 12px;',
    '  background: var(--startup-hint-bg, rgba(18, 20, 28, 0.92));',
    '  color: var(--startup-hint-text, #e8e8f0);',
    '  border: 1px solid var(--startup-hint-border, rgba(255, 255, 255, 0.16));',
    '  box-shadow: var(--startup-hint-shadow, 0 8px 24px rgba(0, 0, 0, 0.35));',
    '  font-size: var(--startup-hint-font-size, 13px);',
    '  line-height: 1.6;',
    '}',
    '.pet-startup-hint__row {',
    '  display: flex;',
    '  align-items: flex-start;',
    '  gap: 10px;',
    '}',
    '.pet-startup-hint__text { flex: 1 1 auto; white-space: pre-wrap; word-break: break-word; }',
    '.pet-startup-hint__close {',
    '  flex: 0 0 auto;',
    '  width: 22px;',
    '  height: 22px;',
    '  padding: 0;',
    '  border: none;',
    '  border-radius: 50%;',
    '  background: var(--startup-hint-close-bg, rgba(255, 255, 255, 0.12));',
    '  color: var(--startup-hint-close-text, #e8e8f0);',
    '  font-size: 14px;',
    '  line-height: 22px;',
    '  cursor: pointer;',
    '}',
    '.pet-startup-hint__close:hover { background: var(--startup-hint-close-bg-hover, rgba(255, 255, 255, 0.22)); }',
    '.pet-startup-hint__check {',
    '  display: inline-flex;',
    '  align-items: center;',
    '  gap: 6px;',
    '  cursor: pointer;',
    '  color: var(--startup-hint-check-text, #c9cbd6);',
    '  font-size: var(--startup-hint-check-font-size, 12px);',
    '  user-select: none;',
    '}',
    '.pet-startup-hint__check input { width: 14px; height: 14px; margin: 0; cursor: pointer; }'
  ].join('\n');
  (doc.head || doc.documentElement).appendChild(style);
}

/**
 * 防御式取词：i18n 缺失 / 调用异常时回退 fallback（再回退 key）。
 * @param {object|null} i18n
 * @param {string} key
 * @param {string} fallback
 * @returns {string}
 */
function tr(i18n, key, fallback) {
  if (i18n && typeof i18n.t === 'function') {
    try {
      const value = i18n.t(key);
      if (typeof value === 'string' && value && value !== key) return value;
    } catch (_) {
      /* 忽略取词异常，回退内置文案 */
    }
  }
  return fallback;
}

/**
 * 创建启动提示控制器。
 *
 * @param {{
 *   bridge?: object|null,                 // 统一桥（setUiPrefs 持久化）
 *   i18n?: object|null,                   // i18n 核心（t）
 *   doc?: Document|null,                  // 注入 document（单测用）
 *   onDismissed?: () => void,             // 关闭回调（主窗刷新穿透命中）
 *   onSaveFailed?: (err:unknown) => void  // 持久化失败回调（toast 提示）
 * }} [options]
 * @returns {{
 *   show: () => void,
 *   hide: () => void,
 *   close: () => Promise<void>,
 *   refresh: () => void,
 *   isVisible: () => boolean,
 *   hitTest: (x:number,y:number) => boolean,
 *   destroy: () => void
 * }}
 */
export function createStartupHint(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const bridge = opts.bridge || null;
  const i18n = opts.i18n || null;
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const onDismissed = typeof opts.onDismissed === 'function' ? opts.onDismissed : null;
  const onSaveFailed = typeof opts.onSaveFailed === 'function' ? opts.onSaveFailed : null;

  /** @type {HTMLElement|null} 覆盖层根 */
  let root = null;
  /** @type {HTMLElement|null} 卡片（命中区域） */
  let card = null;
  /** @type {HTMLElement|null} 提示文本 */
  let textEl = null;
  /** @type {HTMLElement|null} 「不再显示」文本 */
  let checkTextEl = null;
  /** @type {HTMLInputElement|null} 复选框 */
  let checkboxEl = null;
  /** @type {HTMLButtonElement|null} 关闭按钮 */
  let closeEl = null;
  let destroyed = false;
  let persisting = false;

  /** 惰性创建 DOM（无 document 时安全跳过） */
  function ensureDom() {
    if (root || destroyed) return;
    if (!doc || !doc.body) return;

    ensureStyle(doc);

    root = doc.createElement('div');
    root.id = 'pet-startup-hint';
    root.className = 'pet-startup-hint';
    root.setAttribute('data-role', ROLE_ROOT);
    root.hidden = true;

    card = doc.createElement('div');
    card.className = 'pet-startup-hint__card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'false');
    card.setAttribute('aria-live', 'polite');

    const row = doc.createElement('div');
    row.className = 'pet-startup-hint__row';

    textEl = doc.createElement('span');
    textEl.className = 'pet-startup-hint__text';
    textEl.setAttribute('data-role', ROLE_TEXT);

    closeEl = doc.createElement('button');
    closeEl.type = 'button';
    closeEl.className = 'pet-startup-hint__close';
    closeEl.setAttribute('data-role', ROLE_CLOSE);
    closeEl.textContent = '×';
    closeEl.addEventListener('click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void close();
    });

    const checkLabel = doc.createElement('label');
    checkLabel.className = 'pet-startup-hint__check';
    checkboxEl = doc.createElement('input');
    checkboxEl.type = 'checkbox';
    checkboxEl.checked = false; // R3：默认不勾选
    checkboxEl.setAttribute('data-role', ROLE_CHECKBOX);
    checkTextEl = doc.createElement('span');
    checkLabel.appendChild(checkboxEl);
    checkLabel.appendChild(checkTextEl);

    row.appendChild(textEl);
    row.appendChild(closeEl);
    card.appendChild(row);
    card.appendChild(checkLabel);
    root.appendChild(card);
    doc.body.appendChild(root);

    // Esc 关闭（仅在可见时响应），随 destroy 一起解绑
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', onKeyDown);
    }

    refresh();
  }

  /** Esc 关闭 */
  function onKeyDown(ev) {
    if (!ev || ev.key !== 'Escape') return;
    if (!isVisible()) return;
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    void close();
  }

  /** 按当前语言重写文案与 aria 标签 */
  function refresh() {
    if (destroyed) return;
    const tip = tr(i18n, 'startupHint.tip', FALLBACK.tip);
    const checkbox = tr(i18n, 'startupHint.checkbox', FALLBACK.checkbox);
    const closeLabel = tr(i18n, 'startupHint.close', FALLBACK.close);

    if (textEl) textEl.textContent = tip;
    if (checkTextEl) checkTextEl.textContent = checkbox;
    if (card) card.setAttribute('aria-label', tip);
    if (checkboxEl) checkboxEl.setAttribute('aria-label', checkbox);
    if (closeEl) {
      closeEl.setAttribute('aria-label', closeLabel);
      closeEl.title = closeLabel;
    }
  }

  /** 显示提示（默认不勾选；不主动读取配置，由调用方决定是否展示） */
  function show() {
    if (destroyed) return;
    ensureDom();
    if (!root) return;
    refresh();
    root.hidden = false;
    // 每次展示都从「不勾选」开始（R3：默认不勾）
    if (checkboxEl) checkboxEl.checked = false;
  }

  /** 隐藏（保留已勾选状态） */
  function hide() {
    if (!root) return;
    root.hidden = true;
  }

  /** 是否可见 */
  function isVisible() {
    return !!(root && !root.hidden);
  }

  /**
   * 关闭：勾选「不再显示」时持久化 `chatStartupHintDismissed=true`。
   * 持久化失败不伪造成功（回调提示），但仍关闭本次提示。
   * @returns {Promise<void>}
   */
  async function close() {
    if (destroyed) return;
    const dismissed = !!(checkboxEl && checkboxEl.checked === true);
    hide();

    if (onDismissed) {
      try {
        onDismissed();
      } catch (_) {
        /* 回调异常不影响关闭 */
      }
    }

    if (!dismissed || persisting) return;
    if (!bridge || typeof bridge.setUiPrefs !== 'function') {
      // 能力缺失：无法持久化，按未勾选处理（下次仍显示），不伪造成功
      return;
    }

    persisting = true;
    try {
      const ok = await bridge.setUiPrefs({ chatStartupHintDismissed: true });
      if (ok !== true && onSaveFailed) {
        onSaveFailed(new Error('setUiPrefs returned false'));
      }
    } catch (err) {
      if (onSaveFailed) onSaveFailed(err);
    } finally {
      persisting = false;
    }
  }

  /**
   * 命中判定：可见时若 (x,y) 落在卡片矩形内 → true。
   * 供交互层在穿透态下把提示纳入 UI 命中（可点击复选框 / 关闭按钮）。
   * @param {number} x
   * @param {number} y
   * @returns {boolean}
   */
  function hitTest(x, y) {
    if (!isVisible() || !card) return false;
    let rect = null;
    try {
      rect = card.getBoundingClientRect();
    } catch (_) {
      return false;
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  /** 幂等销毁：解绑监听并移除 DOM */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', onKeyDown);
    }
    if (root && root.parentNode) {
      try { root.parentNode.removeChild(root); } catch (_) { /* 忽略 */ }
    }
    root = null;
    card = null;
    textEl = null;
    checkTextEl = null;
    checkboxEl = null;
    closeEl = null;
  }

  return { show, hide, close, refresh, isVisible, hitTest, destroy };
}

export default createStartupHint;