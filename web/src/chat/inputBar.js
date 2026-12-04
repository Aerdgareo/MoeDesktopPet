/**
 * inputBar.js —— 独立悬浮聊天输入条交互（chat-input.html）
 *
 * 契约：C-CHAT-INPUT-UI@2（plan §2.2）
 *   DOM（保持不变）：
 *     - form#pet-chat-input-bar[data-role="chat-input-bar"]（含 data-tauri-drag-region）
 *     - textarea#pet-chat-input-text[data-role="chat-input-text"]
 *     - button[data-role="chat-input-send"] / button[data-role="chat-input-close"]
 *     - div[data-role="chat-input-status"]
 *
 * 职责（只做输入与状态展示，不直接调用 LLM、不读配置 Key）：
 *   1. Enter（无 Shift）发送；Shift+Enter 换行（配合 IME 组合时不误发）。
 *   2. 发送前本地校验：trim 空 → 提示「请输入内容」；>4000 码点 → 提示「内容过长」。
 *   3. 生成 requestId，禁用发送并显示「发送中…」，调用 `bridge.sendChatInput(text, requestId)`：
 *        - 返回 false → 恢复可用，桌面壳提示「桌宠未就绪」，浏览器提示「当前环境不支持发送」，保留输入；
 *        - 返回 true → 保持禁用，等待 `onChatResult`。
 *   4. `bridge.onChatResult({requestId,ok,content,error})`：仅处理与当前 requestId 匹配的结果；
 *        - ok → 清空输入、状态「已发送」、恢复可用；
 *        - 失败 → 保留输入、状态显示脱敏且截断至 200 字符的 error、恢复可用（可重试）。
 *   5. × 或 Esc → `bridge.closeChatInputWindow()`；页面加载时聚焦 textarea。
 *   6. 卸载（beforeunload / destroy）取消 onChatResult / onLanguageChange 订阅与窗口 focus 监听。
 *
 * R8 placeholder：
 *   - 打开/窗口重新获得焦点/语言变化时，重新读取 `bridge.getChatPrefs().petName` 与当前语言；
 *   - 中文 `对{Petname}说点什么…`、英文 `Say something to {Petname}…`；
 *   - 读取失败/角色名为空回退 `Moe`；仅更新 placeholder，不覆盖用户已输入内容。
 *
 * R13 拖动：
 *   - 拖动由 html 的 `data-tauri-drag-region`（Tauri）与 CSS `-webkit-app-region: drag`（Electron）提供；
 *   - 本模块不拦截鼠标事件，textarea/button 仍可输入、选择文本与点击。
 *
 * R14 i18n：
 *   - 状态文案/按钮文案统一使用 `chatInput.*` 键；语言变化时重渲染状态并刷新 placeholder；
 *   - 本文件内置 `chatInput.*` 消息表（不依赖额外资源文件），bootstrap 时注册进 i18n 核心；
 *   - i18n 不可用时回退内置 zh/en 字典，绝不出现 `undefined` 或抛错。
 *
 * 安全与降级：
 *   - 绝不写入 localStorage；不打印聊天正文或 Key（console.warn 仅输出脱敏后的状态文本）。
 *   - bridge / i18n 缺失、方法缺失、调用异常时安全降级，不抛错（浏览器直开可渲染）。
 *
 * 设计：对外导出 `createInputBar(options)` 工厂，便于注入 mock bridge + fake i18n + fake root 做零依赖单测；
 *      页面加载时 `bootstrap()` 动态 import `../bridge.js` 与 `../i18n/index.js` 并自动初始化。
 */

/** 单条输入最大 Unicode 码点数（与 bridge / 后端 send_chat_input 一致） */
const CHAT_INPUT_MAX = 4000;
/** textarea 自动增高上限（px），超出后内部滚动 */
const TEXTAREA_MAX_HEIGHT = 64;
/** 失败状态下错误文本最大展示长度（字符） */
const STATUS_ERROR_MAX = 200;
/** 角色名缺省值（与 config.json.chat.petName 缺省一致） */
const DEFAULT_PET_NAME = 'Moe';
/** 角色名最大长度（与 C-CHAT-PREFS@2 归一化一致，仅用于桩环境兜底） */
const PET_NAME_MAX = 32;

/**
 * 输入条消息表（C-CHAT-INPUT-UI@2 的 i18n 键）。
 * bootstrap 会调用 i18n.registerMessages 注册；createInputBar 在 i18n 缺失时直接用它兜底。
 * @type {{zh: Record<string,string>, en: Record<string,string>}}
 */
const CHAT_INPUT_MESSAGES = Object.freeze({
  zh: {
    'chatInput.placeholder': '对{name}说点什么…',
    'chatInput.send': '发送',
    'chatInput.close': '关闭输入条',
    'chatInput.empty': '请输入内容',
    'chatInput.tooLong': '内容过长（最多 {max} 字）',
    'chatInput.sending': '发送中…',
    'chatInput.waiting': '等待回复…',
    'chatInput.sent': '已发送',
    'chatInput.notReady': '桌宠未就绪',
    'chatInput.unsupported': '当前环境不支持发送',
    'chatInput.failed': '发送失败',
    'chatInput.busy': '发送中，请稍候…'
  },
  en: {
    'chatInput.placeholder': 'Say something to {name}…',
    'chatInput.send': 'Send',
    'chatInput.close': 'Close input bar',
    'chatInput.empty': 'Please enter a message',
    'chatInput.tooLong': 'Message too long (max {max} characters)',
    'chatInput.sending': 'Sending…',
    'chatInput.waiting': 'Waiting for reply…',
    'chatInput.sent': 'Sent',
    'chatInput.notReady': 'Pet is not ready',
    'chatInput.unsupported': 'Sending is not supported here',
    'chatInput.failed': 'Send failed',
    'chatInput.busy': 'Sending, please wait…'
  }
});

/**
 * 生成聊天请求 id（与 bridge 同风格），保证后端回传的 requestId 可被本页匹配。
 * @returns {string}
 */
function createRequestId() {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `chat-${Date.now().toString(36)}-${rand}`;
}

/**
 * 脱敏错误文本：剔除 `Bearer <token>` / `sk-<token>`，截断至 200 字符。
 * 非字符串一律视为无可用文本（返回空串，由调用方回落通用文案）。
 * @param {*} value
 * @returns {string}
 */
function sanitizeErrorText(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .slice(0, STATUS_ERROR_MAX);
}

/**
 * 角色名兜底归一化：控制字符→空格、压缩空白、trim、空→Moe、≤32 码点。
 * bridge.getChatPrefs 已归一化；此处只处理注入桩/异常返回。
 * @param {*} value
 * @returns {string}
 */
function sanitizePetName(value) {
  if (typeof value !== 'string') return DEFAULT_PET_NAME;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return DEFAULT_PET_NAME;
  const chars = Array.from(cleaned);
  return chars.length > PET_NAME_MAX ? chars.slice(0, PET_NAME_MAX).join('') : cleaned;
}

/**
 * 模板插值：`{name}` → params.name；未提供的占位符保持原样。
 * @param {string} template
 * @param {Record<string, string|number>|undefined} params
 * @returns {string}
 */
function interpolate(template, params) {
  if (!params || typeof params !== 'object') return template;
  return template.replace(/\{([^{}]+)\}/g, (match, rawName) => {
    const name = String(rawName).trim();
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const value = params[name];
    return value === null || value === undefined ? '' : String(value);
  });
}

/**
 * 从 document 推断当前语言（i18n 不可用时的兜底）。
 * @param {object|null} doc
 * @returns {'zh'|'en'}
 */
function detectDocLanguage(doc) {
  try {
    const lang = doc && doc.documentElement ? doc.documentElement.lang : '';
    if (typeof lang === 'string' && lang.trim().toLowerCase().startsWith('en')) return 'en';
  } catch (_) {
    /* 非标准 DOM 忽略 */
  }
  return 'zh';
}

/**
 * 构造翻译函数：优先调用 i18n.t（消息已注册时返回值不等于 key）；
 * 未注册/不可用/抛错时回退本文件内置 zh/en 字典。
 *
 * @param {object|null} i18n
 * @param {object|null} doc
 * @returns {(key: string, params?: Record<string, string|number>) => string}
 */
function createTranslate(i18n, doc) {
  /** @returns {'zh'|'en'} */
  function currentLanguage() {
    try {
      if (i18n && typeof i18n.getLanguage === 'function') {
        const lang = i18n.getLanguage();
        if (lang === 'en' || lang === 'zh') return lang;
      }
    } catch (_) {
      /* 忽略，回退 document 语言 */
    }
    return detectDocLanguage(doc);
  }

  return function translate(key, params) {
    if (typeof key !== 'string' || !key) return '';
    if (i18n && typeof i18n.t === 'function') {
      try {
        const value = i18n.t(key, params);
        if (typeof value === 'string' && value && value !== key) return value;
      } catch (_) {
        /* 回退内置字典 */
      }
    }
    const lang = currentLanguage();
    const table = CHAT_INPUT_MESSAGES[lang] || CHAT_INPUT_MESSAGES.zh;
    const fallbackTable = CHAT_INPUT_MESSAGES.zh;
    const raw = table[key] !== undefined ? table[key] : fallbackTable[key];
    if (typeof raw !== 'string') return key;
    return interpolate(raw, params);
  };
}

/**
 * 创建输入条控制器。
 *
 * @param {object} options
 * @param {object|null} [options.bridge] 统一桥（可注入；缺失时全部降级）
 * @param {object|null} [options.i18n] i18n 核心（可注入；缺失时用内置字典）
 * @param {object} options.root 输入条根元素（form[data-role="chat-input-bar"]）
 * @param {object} [options.doc] document（用于全局 keydown / 默认取全局 document）
 * @param {object} [options.win] window（用于 beforeunload / focus / 默认取全局 window）
 * @returns {{root:object, send:()=>Promise<void>, destroy:()=>void, focus:()=>void, isBusy:()=>boolean, refreshPlaceholder:()=>Promise<void>}}
 */
export function createInputBar(options = {}) {
  const {
    bridge = null,
    i18n = null,
    root,
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null
  } = options;

  if (!root || typeof root.querySelector !== 'function') {
    throw new Error('createInputBar 需要 root 元素（form[data-role="chat-input-bar"]）');
  }

  const textEl = root.querySelector('[data-role="chat-input-text"]');
  const sendBtn = root.querySelector('[data-role="chat-input-send"]');
  const closeBtn = root.querySelector('[data-role="chat-input-close"]');
  const statusEl = root.querySelector('[data-role="chat-input-status"]');

  const translate = createTranslate(i18n, doc);

  /** @type {boolean} 是否有请求在途 */
  let busy = false;
  /** @type {string|null} 当前请求 id（用于匹配 onChatResult） */
  let currentRequestId = null;
  /** @type {boolean} 是否已销毁（销毁后忽略一切事件 / 不再回调 bridge） */
  let destroyed = false;
  /** @type {() => void} onChatResult 取消订阅函数 */
  let unsubscribe = () => {};
  /** @type {() => void} onLanguageChange 取消订阅函数 */
  let unsubscribeLanguage = () => {};
  /** @type {number} placeholder 刷新令牌（并发读取时仅应用最后一次） */
  let placeholderToken = 0;
  /**
   * 状态模型：
   *   - {kind:'i18n', key, params, state}：文案随语言变化重译；
   *   - {kind:'raw', text, state}：后端返回的脱敏错误原文，不翻译；
   *   - null：无状态。
   * @type {null|{kind:'i18n',key:string,params?:Record<string,string|number>,state?:'ok'|'error'}|{kind:'raw',text:string,state?:'ok'|'error'}}
   */
  let statusModel = null;

  /** 按当前状态模型渲染状态行（i18n 文案使用当前语言） */
  function renderStatus() {
    if (!statusEl) return;
    let text = '';
    let state;
    if (statusModel) {
      state = statusModel.state;
      text =
        statusModel.kind === 'i18n'
          ? translate(statusModel.key, statusModel.params)
          : statusModel.text;
    }
    statusEl.textContent = text;
    if (state) statusEl.setAttribute('data-state', state);
    else statusEl.removeAttribute('data-state');
    if (state === 'error' && text && typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[chat-input] ${text}`);
    }
  }

  /**
   * 设置状态行（i18n 键版；语言切换时自动重译）。
   * @param {string} key
   * @param {Record<string,string|number>} [params]
   * @param {'ok'|'error'} [state]
   */
  function setStatusKey(key, params, state) {
    statusModel = { kind: 'i18n', key, params, state };
    renderStatus();
  }

  /**
   * 设置状态行（已脱敏原文版；语言切换时保留原文）。
   * @param {string} text
   * @param {'ok'|'error'} [state]
   */
  function setStatusRaw(text, state) {
    statusModel = { kind: 'raw', text, state };
    renderStatus();
  }

  /** 设置发送中状态（禁用发送按钮，避免重复提交） */
  function setBusy(value) {
    busy = !!value;
    if (sendBtn) sendBtn.disabled = busy;
  }

  /** 让 textarea 高度随内容自适应（上限 TEXTAREA_MAX_HEIGHT，超出内部滚动） */
  function autoResize() {
    if (!textEl || !textEl.style) return;
    try {
      textEl.style.height = 'auto';
      const scrollH = Number(textEl.scrollHeight) || 0;
      const next = scrollH > 0 ? Math.min(scrollH, TEXTAREA_MAX_HEIGHT) : 40;
      textEl.style.height = `${next}px`;
    } catch (_) {
      /* 无布局能力时忽略 */
    }
  }

  /** 聚焦输入框 */
  function focus() {
    if (textEl && typeof textEl.focus === 'function') {
      try {
        textEl.focus();
      } catch (_) {
        /* 忽略聚焦失败 */
      }
    }
  }

  /**
   * 写 placeholder（兼容真实 DOM 与测试桩）。
   * @param {string} next
   */
  function applyPlaceholder(next) {
    if (!textEl) return;
    try {
      textEl.placeholder = next;
      if (textEl.placeholder === next) return;
    } catch (_) {
      /* 只读属性时走 setAttribute */
    }
    try {
      if (typeof textEl.setAttribute === 'function') textEl.setAttribute('placeholder', next);
    } catch (_) {
      /* 忽略 */
    }
  }

  /**
   * 刷新 placeholder：读取 `bridge.getChatPrefs().petName` + 当前语言。
   * 打开 / 窗口重新获得焦点 / 语言变化时调用；读取失败回退 Moe。
   * 只更新 placeholder 属性，不触碰 textarea.value（不覆盖用户输入）。
   * @returns {Promise<void>}
   */
  async function refreshPlaceholder() {
    if (destroyed) return;
    const token = ++placeholderToken;
    let petName = DEFAULT_PET_NAME;

    try {
      if (bridge && typeof bridge.getChatPrefs === 'function') {
        const prefs = await bridge.getChatPrefs();
        const raw = prefs && typeof prefs === 'object' ? prefs.petName : null;
        petName = sanitizePetName(raw);
      }
    } catch (_) {
      petName = DEFAULT_PET_NAME;
    }

    if (destroyed || token !== placeholderToken) return;
    applyPlaceholder(translate('chatInput.placeholder', { name: petName }));
  }

  /** 发送流程（Enter / 点击发送 / 表单提交共用） */
  async function send() {
    if (destroyed) return;
    if (busy) {
      setStatusKey('chatInput.busy');
      return;
    }

    const rawText = textEl && typeof textEl.value === 'string' ? textEl.value : '';
    const text = rawText.trim();
    if (!text) {
      setStatusKey('chatInput.empty');
      focus();
      return;
    }
    if (Array.from(text).length > CHAT_INPUT_MAX) {
      setStatusKey('chatInput.tooLong', { max: CHAT_INPUT_MAX }, 'error');
      return;
    }

    const requestId = createRequestId();
    currentRequestId = requestId;
    setBusy(true);
    setStatusKey('chatInput.sending');

    let accepted = false;
    try {
      if (bridge && typeof bridge.sendChatInput === 'function') {
        accepted = !!(await bridge.sendChatInput(text, requestId));
      }
    } catch (_) {
      accepted = false;
    }

    // 异步期间可能已被销毁（窗口关闭），不再更新状态
    if (destroyed) return;

    if (!accepted) {
      // 发送未被受理：恢复可用、保留输入，允许重试
      currentRequestId = null;
      setBusy(false);
      const browserMode = !!bridge && bridge.isDesktop === false;
      setStatusKey(browserMode ? 'chatInput.unsupported' : 'chatInput.notReady', undefined, 'error');
      return;
    }

    // 已受理：保持禁用，等待 onChatResult（匹配 requestId）
    setStatusKey('chatInput.waiting');
  }

  /**
   * 处理聊天结果：仅处理与当前请求 id 匹配的结果。
   * @param {{requestId?:string, ok?:boolean, content?:string, error?:string}} payload
   */
  function handleChatResult(payload) {
    if (destroyed) return;
    if (!payload || typeof payload !== 'object') return;
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    if (!currentRequestId || requestId !== currentRequestId) return;

    if (payload.ok === true) {
      if (textEl) textEl.value = '';
      autoResize();
      currentRequestId = null;
      setBusy(false);
      setStatusKey('chatInput.sent', undefined, 'ok');
      return;
    }

    // 失败：保留输入，显示脱敏且截断的错误，允许重试
    currentRequestId = null;
    setBusy(false);
    const errorText = sanitizeErrorText(payload.error);
    if (errorText) setStatusRaw(errorText, 'error');
    else setStatusKey('chatInput.failed', undefined, 'error');
  }

  /** 关闭输入条窗口（×、Esc 共用；不影响桌宠与设置窗口） */
  function handleClose() {
    if (destroyed) return;
    try {
      if (bridge && typeof bridge.closeChatInputWindow === 'function') {
        Promise.resolve(bridge.closeChatInputWindow()).catch(() => {});
      }
    } catch (_) {
      /* 桥缺失 / 抛错时降级，不冒泡 */
    }
  }

  /** textarea keydown：Enter 发送（阻止换行），Shift+Enter 走默认换行，IME 组合中不发送 */
  function onTextKeyDown(ev) {
    if (!ev || ev.key !== 'Enter') return;
    if (ev.shiftKey) return; // Shift+Enter → 默认换行
    if (ev.isComposing) return; // 中文输入法确认候选时不应误发
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    void send();
  }

  /** 文档级 keydown：Esc 关闭（capture，确保 textarea 内同样生效） */
  function onDocKeyDown(ev) {
    if (!ev || ev.key !== 'Escape') return;
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    handleClose();
  }

  function onSendClick(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    void send();
  }

  function onCloseClick(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    handleClose();
  }

  /** 阻止 form 默认提交（发送统一走 send()，避免页面刷新） */
  function onSubmit(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  }

  /**
   * 窗口重新获得焦点：重读语言（i18n 自身 focus 监听）与角色名，刷新 placeholder。
   * 即使 i18n 未安装该监听，也至少保证 petName 变化后 placeholder 正确。
   */
  function onWindowFocus() {
    if (destroyed) return;
    void refreshPlaceholder();
  }

  /** 语言变化：重渲染 i18n 状态文案 + 刷新 placeholder（按钮文案由 i18n.applyI18n 处理） */
  function onLanguageChanged() {
    if (destroyed) return;
    renderStatus();
    void refreshPlaceholder();
  }

  /** 订阅 onChatResult（缺失能力 → no-op 取消函数） */
  function subscribe() {
    try {
      if (bridge && typeof bridge.onChatResult === 'function') {
        const fn = bridge.onChatResult(handleChatResult);
        unsubscribe = typeof fn === 'function' ? fn : () => {};
      }
    } catch (_) {
      unsubscribe = () => {};
    }
  }

  /** 订阅语言变化（缺失能力 → no-op 取消函数） */
  function subscribeLanguage() {
    try {
      if (i18n && typeof i18n.onLanguageChange === 'function') {
        const fn = i18n.onLanguageChange(onLanguageChanged);
        unsubscribeLanguage = typeof fn === 'function' ? fn : () => {};
      }
    } catch (_) {
      unsubscribeLanguage = () => {};
    }
  }

  /** 销毁：取消订阅、移除监听（重复调用安全） */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    placeholderToken += 1; // 使在途的 placeholder 读取结果失效
    try {
      unsubscribe();
    } catch (_) {
      /* 忽略 */
    }
    unsubscribe = () => {};
    try {
      unsubscribeLanguage();
    } catch (_) {
      /* 忽略 */
    }
    unsubscribeLanguage = () => {};
    if (textEl && typeof textEl.removeEventListener === 'function') {
      textEl.removeEventListener('keydown', onTextKeyDown);
      textEl.removeEventListener('input', autoResize);
    }
    if (sendBtn && typeof sendBtn.removeEventListener === 'function') {
      sendBtn.removeEventListener('click', onSendClick);
    }
    if (closeBtn && typeof closeBtn.removeEventListener === 'function') {
      closeBtn.removeEventListener('click', onCloseClick);
    }
    if (root && typeof root.removeEventListener === 'function') {
      root.removeEventListener('submit', onSubmit);
    }
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', onDocKeyDown, true);
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('beforeunload', destroy);
      win.removeEventListener('focus', onWindowFocus);
    }
  }

  // ── 绑定事件与初始化 ──
  if (textEl && typeof textEl.addEventListener === 'function') {
    textEl.addEventListener('keydown', onTextKeyDown);
    textEl.addEventListener('input', autoResize);
  }
  if (sendBtn && typeof sendBtn.addEventListener === 'function') {
    sendBtn.addEventListener('click', onSendClick);
  }
  if (closeBtn && typeof closeBtn.addEventListener === 'function') {
    closeBtn.addEventListener('click', onCloseClick);
  }
  if (root && typeof root.addEventListener === 'function') {
    root.addEventListener('submit', onSubmit);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', onDocKeyDown, true);
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('beforeunload', destroy);
    win.addEventListener('focus', onWindowFocus);
  }

  subscribe();
  subscribeLanguage();
  autoResize();
  focus();
  void refreshPlaceholder();

  return {
    root,
    send,
    destroy,
    focus,
    refreshPlaceholder,
    isBusy() {
      return busy;
    }
  };
}

/**
 * 页面自动引导：动态 import 统一桥与 i18n 核心后初始化（浏览器/外壳通用）。
 * 顺序：先注册 chatInput.* 消息，再 initLanguage（应用 data-i18n），最后创建输入条，
 * 确保首帧按钮文案与后续 placeholder/状态都使用正确语言。
 */
function bootstrap() {
  if (typeof document === 'undefined') return;
  const rootEl = document.querySelector('[data-role="chat-input-bar"]');
  if (!rootEl) return;

  (async () => {
    /** @type {object|null} */
    let bridgeObj = null;
    /** @type {object|null} */
    let i18nObj = null;

    try {
      const mod = await import('../bridge.js');
      bridgeObj = (mod && (mod.bridge || mod.default)) || null;
    } catch (_) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[chat-input] 加载 bridge 失败，进入降级模式');
      }
    }

    try {
      const mod = await import('../i18n/index.js');
      i18nObj = (mod && (mod.default || mod)) || null;
      if (i18nObj && typeof i18nObj.registerMessages === 'function') {
        i18nObj.registerMessages(CHAT_INPUT_MESSAGES);
      }
    } catch (_) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[chat-input] 加载 i18n 失败，使用内置文案');
      }
    }

    if (i18nObj && typeof i18nObj.initLanguage === 'function') {
      try {
        await i18nObj.initLanguage();
      } catch (_) {
        /* 语言初始化失败时使用默认 zh，不阻塞输入条 */
      }
    }

    try {
      const instance = createInputBar({ bridge: bridgeObj, i18n: i18nObj, root: rootEl });
      if (typeof window !== 'undefined') window.__chatInputBar = instance;
    } catch (_) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[chat-input] 初始化失败');
      }
    }
  })();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
}

export default createInputBar;