/**
 * textStyleWindow.js —— 「文字样式」独立窗控制器（text-style.html）
 *
 * 契约来源（C-TEXT-STYLE-UI@1 及其消费契约）：
 *   - C-CHAT-PREFS@3 ：getChatPrefs() / setChatPrefs(patch)（7 字段；写仅白名单）
 *   - C-BUBBLE@3     ：描边宽度 normalizeStrokeWidth(raw, fontSize) 同式纯函数（本窗复用）
 *   - C-FONT-LIST@1  ：listSystemFonts() → { fonts, fallback }
 *   - C-CHAT-EXPORT@1：sendSettingsCommand('export-chat', ...) → 主窗导出并回执
 *   - C-APP-INFO@1   ：getAppVersion() → string
 *   - C-TEXT-STYLE-WINDOW@2：closeTextStyleWindow()（单例窗关闭）
 *   - C-UPDATE-CHECK@1：checkLatestRelease() → { status:'update'|'latest'|'error', ... }
 *   - C-EXTERNAL-LINK@1：openExternalUrl(url) → boolean（作者 / 发布页）
 *   - C-BRIDGE@3     ：统一桥（Tauri/Electron/browser 三分支，缺失安全降级）
 *   - C-I18N@1       ：i18n 核心（防御式 import + t()，语言切换复用）
 *
 * 职责：
 *   1. 「标题栏 + 左侧竖向子导航（外观 / 关于）+ 右侧内容」偏好设置形态；
 *      导航切换仅切 `hidden`，不重建窗口、不重置输入；
 *   2. 外观页读取 5 个样式字段（内色/外色/字号/字体/描边宽度），实时预览与编辑；
 *   3. 描边滑条 0–2（step 0.05），字号变化时按 normalizeStrokeWidth 重新钳制（≤2 且 ≤字号/8）；
 *      预览与主气泡同式：0 → 无描边/无阴影；>0 → 外色描边 + 8 向 text-shadow；
 *   4. 编辑防抖（300ms）后仅提交「变化字段」（白名单 5 字段）到 setChatPrefs，并实时刷新预览；
 *   5. 关于页：作者 GitHub、检查更新（update/latest/error 三态）、打开发布页；
 *   6. 导出按钮保持既有 C-CHAT-EXPORT@1 行为；关闭仅调用 closeTextStyleWindow()。
 *
 * 安全与降级：
 *   - 不读取 llm 节 / 不接触任何 Key；不打印聊天正文；
 *   - bridge / i18n 缺失、方法缺失或调用异常时一律安全降级，不抛错；
 *   - 对外导出 `createTextStyleWindow(options)` 工厂与若干纯函数，便于注入 mock
 *     bridge/i18n + DOM 桩做零依赖单测；页面加载时 `bootstrap()` 自动初始化。
 */

import { normalizeStrokeWidth } from '../chat/bubble.js';

/* ==========================================================================
 * 常量与默认值（与 C-CHAT-PREFS@3 / C-BUBBLE@3 / C-FONT-LIST@1 逐字一致）
 * ========================================================================== */

/** 字号合法区间 */
const FONT_SIZE_MIN = 12;
const FONT_SIZE_MAX = 48;
const DEFAULT_FONT_SIZE = 16;

/** 默认内外色 / 字体 / 描边宽度 */
const DEFAULT_TEXT_COLOR = '#ffffff';
const DEFAULT_STROKE_COLOR = '#000000';
const DEFAULT_FONT_FAMILY = 'Microsoft YaHei';
const DEFAULT_STROKE_WIDTH = 1.5;

/** 描边滑条区间（0–2，step 0.05：上限 2px，步进更细） */
const STROKE_WIDTH_MIN = 0;
const STROKE_WIDTH_MAX = 2;
const STROKE_WIDTH_STEP = 0.05;

/** 字体名最大码点数（与 bridge 归一化一致） */
const FONT_FAMILY_MAX = 64;

/** #rrggbb 颜色校验 */
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** 字体名禁用字符（与 bridge normalizeChatFontFamily 一致，过滤 CSS 注入字符） */
const FONT_DISALLOWED_RE = /[^A-Za-z0-9 \u4e00-\u9fff,'"-]/g;

/** 内置默认字体列表（C-FONT-LIST@1，顺序固定；枚举失败时使用） */
const DEFAULT_FONT_LIST = Object.freeze([
  'Microsoft YaHei',
  'SimSun',
  'SimHei',
  'KaiTi',
  'Arial',
  'Segoe UI',
  'Consolas',
  'Times New Roman'
]);

/** setChatPrefs 白名单：仅这 5 个样式字段参与本窗保存（不含 petName/systemPrompt） */
const SAVE_WHITELIST = Object.freeze([
  'bubbleTextColor',
  'bubbleStrokeColor',
  'bubbleFontFamily',
  'bubbleFontSize',
  'bubbleStrokeWidth'
]);

/** 作者 GitHub 主页 / 最新发布页（均在外链白名单前缀内，C-EXTERNAL-LINK@1） */
export const AUTHOR_URL = 'https://github.com/Aerdgareo/MoeDesktopPet';
export const RELEASE_URL = 'https://github.com/Aerdgareo/MoeDesktopPet/releases/latest';

/** 合法主题白名单（与设置窗 C-THEME@1 一致，区分大小写） */
const THEME_CHOICES = Object.freeze(['dark', 'beige']);
const DEFAULT_THEME = 'dark';

/** 编辑防抖默认时长（ms） */
const DEFAULT_DEBOUNCE_MS = 300;

/** 状态错误文本最大展示长度 */
const STATUS_ERROR_MAX = 200;

/** 支持的导出格式（与 bridge normalizeChatExportInput 一致） */
const EXPORT_FORMATS = Object.freeze(['json', 'txt', 'md']);

/** 导出结果广播通道（主窗 → 本窗；同源窗口共享） */
const CHAT_EXPORT_RESULT_CHANNEL = 'moe:chat-export-result';

/** 等待主窗导出回执的默认超时（ms）；超时只提示「已发起导出」，不伪造成功 */
const DEFAULT_EXPORT_RESULT_TIMEOUT_MS = 12000;

/** 本窗 i18n 消息资源（key 前缀固定 `textStyle.`，避免与其它模块冲突） */
const MESSAGES = {
  zh: {
    'textStyle.title': '文字样式',
    'textStyle.nav.style': '外观',
    'textStyle.nav.about': '关于',
    'textStyle.section.appearance': '外观',
    'textStyle.section.preview': '预览',
    'textStyle.field.textColor': '文字颜色',
    'textStyle.field.strokeColor': '外色（描边）',
    'textStyle.field.fontSize': '字号',
    'textStyle.field.fontFamily': '字体',
    'textStyle.strokeWidth': '描边宽度',
    'textStyle.previewSample': '{name}：这是文字样式预览',
    'textStyle.hint': '修改后自动保存',
    'textStyle.ready': '就绪',
    'textStyle.saveSaved': '已保存',
    'textStyle.saveFailed': '保存失败（仅本地预览生效）',
    'textStyle.export': '导出聊天记录',
    'textStyle.exportFormat': '导出格式',
    'textStyle.exporting': '正在导出…',
    'textStyle.exportStarted': '已发起导出…',
    'textStyle.exportPending': '已发起导出，请在桌宠窗口查看结果',
    'textStyle.exportEmpty': '暂无聊天记录',
    'textStyle.exportCanceled': '已取消导出',
    'textStyle.exportSuccess': '已导出',
    'textStyle.exportSuccessPath': '已导出：{path}',
    'textStyle.exportFailed': '导出失败',
    'textStyle.exportUnsupported': '当前环境不支持导出',
    'textStyle.fontFallback': '未能读取系统字体，已使用默认字体列表',
    'textStyle.loadFailed': '读取配置失败，已使用默认值',
    'textStyle.about.title': '关于',
    'textStyle.about.description': '本应用为开源自托管的桌面宠物，代码托管在 GitHub。',
    'textStyle.about.author': '作者 GitHub',
    'textStyle.update.check': '检查更新',
    'textStyle.update.checking': '检查中…',
    'textStyle.update.available': '有新版本 v{version}',
    'textStyle.update.latest': '已是最新',
    'textStyle.update.error': '网络失败',
    'textStyle.update.openRelease': '打开发布页',
    'textStyle.link.opened': '已在浏览器打开',
    'textStyle.link.failed': '无法打开浏览器链接',
    'textStyle.navLabel': '文字样式分区',
    'textStyle.language.groupLabel': '语言切换',
    'textStyle.language.zhTitle': '中文',
    'textStyle.language.enTitle': 'English',
    'textStyle.theme.groupLabel': '主题切换',
    'textStyle.theme.darkTitle': '暗色主题',
    'textStyle.theme.beigeTitle': '米色主题',
    'textStyle.theme.dark': '暗色',
    'textStyle.theme.beige': '米色',
    'textStyle.theme.saveFailed': '主题保存失败（仅本次生效）'
  },
  en: {
    'textStyle.title': 'Text Style',
    'textStyle.nav.style': 'Appearance',
    'textStyle.nav.about': 'About',
    'textStyle.section.appearance': 'Appearance',
    'textStyle.section.preview': 'Preview',
    'textStyle.field.textColor': 'Text color',
    'textStyle.field.strokeColor': 'Outline color',
    'textStyle.field.fontSize': 'Font size',
    'textStyle.field.fontFamily': 'Font family',
    'textStyle.strokeWidth': 'Outline width',
    'textStyle.previewSample': '{name}: This is a text style preview',
    'textStyle.hint': 'Changes are saved automatically',
    'textStyle.ready': 'Ready',
    'textStyle.saveSaved': 'Saved',
    'textStyle.saveFailed': 'Save failed (preview only)',
    'textStyle.export': 'Export chat history',
    'textStyle.exportFormat': 'Export format',
    'textStyle.exporting': 'Exporting…',
    'textStyle.exportStarted': 'Export started…',
    'textStyle.exportPending': 'Export requested — check the pet window for the result',
    'textStyle.exportEmpty': 'No chat history',
    'textStyle.exportCanceled': 'Export canceled',
    'textStyle.exportSuccess': 'Exported',
    'textStyle.exportSuccessPath': 'Exported: {path}',
    'textStyle.exportFailed': 'Export failed',
    'textStyle.exportUnsupported': 'Export is not supported here',
    'textStyle.fontFallback': 'Failed to read system fonts, using default list',
    'textStyle.loadFailed': 'Failed to read config, using defaults',
    'textStyle.about.title': 'About',
    'textStyle.about.description': 'This desktop pet is open-source and self-hosted; the code is hosted on GitHub.',
    'textStyle.about.author': "Author's GitHub",
    'textStyle.update.check': 'Check for updates',
    'textStyle.update.checking': 'Checking…',
    'textStyle.update.available': 'New version available v{version}',
    'textStyle.update.latest': 'Up to date',
    'textStyle.update.error': 'Network failed',
    'textStyle.update.openRelease': 'Open releases',
    'textStyle.link.opened': 'Opened in browser',
    'textStyle.link.failed': 'Failed to open browser link',
    'textStyle.navLabel': 'Text style sections',
    'textStyle.language.groupLabel': 'Language',
    'textStyle.language.zhTitle': '中文',
    'textStyle.language.enTitle': 'English',
    'textStyle.theme.groupLabel': 'Theme',
    'textStyle.theme.darkTitle': 'Dark theme',
    'textStyle.theme.beigeTitle': 'Beige theme',
    'textStyle.theme.dark': 'Dark',
    'textStyle.theme.beige': 'Beige',
    'textStyle.theme.saveFailed': 'Failed to save theme (applied this time only)'
  }
};

/* ==========================================================================
 * 纯函数工具（可单测）
 * ========================================================================== */

/**
 * 归一导出格式：仅接受 json/txt/md（大小写不敏感），其余回退 json。
 * @param {*} value
 * @returns {'json'|'txt'|'md'}
 */
function normalizeExportFormat(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EXPORT_FORMATS.includes(raw) ? raw : 'json';
}

/**
 * 创建「导出结果」监听器（BroadcastChannel）。
 *
 * 主窗口执行 `export-chat` 后广播结果（仅结果元数据，不含聊天正文），
 * 本窗按 requestId 匹配并 resolve。通道不可用（Node 单测 / 老旧内核）时返回 null，
 * 调用方据此走「已发起导出」提示，绝不伪造成功。
 *
 * @param {Function} [Ctor] BroadcastChannel 构造器（测试可注入）
 * @returns {{wait:(requestId:string,timeoutMs:number)=>Promise<object|null>, dispose:()=>void}|null}
 */
function createExportResultListener(Ctor) {
  const ChannelCtor = Ctor || (typeof BroadcastChannel === 'function' ? BroadcastChannel : null);
  if (!ChannelCtor) return null;

  let channel = null;
  try {
    channel = new ChannelCtor(CHAT_EXPORT_RESULT_CHANNEL);
  } catch (_) {
    return null;
  }

  /** @type {Map<string, {resolve:(value:object|null)=>void, timer:number}>} */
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
      const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_EXPORT_RESULT_TIMEOUT_MS;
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
        // 窗口关闭前结束等待，避免调用方 Promise 永久挂起（结果按「无回执」处理）
        waiter.resolve(null);
      });
      pending.clear();
      try {
        channel.removeEventListener('message', onMessage);
      } catch (_) { /* 忽略 */ }
      try { channel.close(); } catch (_) { /* 忽略 */ }
      channel = null;
    }
  };
}

/**
 * 归一颜色：仅接受 `#rrggbb`，否则回退 fallback；统一小写。
 * @param {*} value
 * @param {string} fallback
 * @returns {string}
 */
function normalizeColor(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return COLOR_RE.test(raw) ? raw.toLowerCase() : fallback;
}

/**
 * 归一字号：非整数/非法 → fallback；<12→12；>48→48。
 * @param {*} value
 * @param {number} [fallback]
 * @returns {number}
 */
function normalizeFontSize(value, fallback = DEFAULT_FONT_SIZE) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  if (num < FONT_SIZE_MIN) return FONT_SIZE_MIN;
  if (num > FONT_SIZE_MAX) return FONT_SIZE_MAX;
  return num;
}

/**
 * 归一字体：过滤注入字符、trim、空→默认、≤64 码点（与 bridge 保持一致）。
 * @param {*} value
 * @returns {string}
 */
function normalizeFontFamily(value) {
  if (typeof value !== 'string') return DEFAULT_FONT_FAMILY;
  // 注册表字体别名（`Microsoft YaHei & Microsoft YaHei UI`）里的 `&` 会让 CSS 整条失效，
  // 只保留首个 `&` 之前的族名（与 bridge / bubble / 后端同式）
  const cut = value.search(/[&＆]/);
  const head = cut === -1 ? value : value.slice(0, cut);
  const filtered = head.replace(FONT_DISALLOWED_RE, '').trim();
  const chars = Array.from(filtered);
  const truncated = chars.length > FONT_FAMILY_MAX ? chars.slice(0, FONT_FAMILY_MAX).join('') : filtered;
  return truncated || DEFAULT_FONT_FAMILY;
}

/**
 * 8 方向 ±1px 整数偏移 + 1px 柔化外圈阴影（外色），用于兼容不支持 stroke 的环境。
 * 与 C-BUBBLE@3 buildTextShadow 逐字一致。
 * @param {string} strokeColor
 * @returns {string}
 */
export function buildTextShadow(strokeColor) {
  const offsets = [
    '1px 0 0',
    '-1px 0 0',
    '0 1px 0',
    '0 -1px 0',
    '1px 1px 0',
    '-1px 1px 0',
    '1px -1px 0',
    '-1px -1px 0'
  ];
  return offsets.map((offset) => `${offset} ${strokeColor}`).join(', ')
    + `, 0 0 1px ${strokeColor}`;
}

/**
 * 脱敏错误文本（剔除 Bearer / sk- 片段并截断）；非字符串返回空串。
 * @param {*} value
 * @returns {string}
 */
function sanitizeError(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .slice(0, STATUS_ERROR_MAX);
}

/** 把类数组转数组（兼容真实 NodeList 与测试桩） */
function toArray(list) {
  if (!list) return [];
  if (Array.isArray(list)) return list;
  try {
    return Array.prototype.slice.call(list);
  } catch (_) {
    return [];
  }
}

/** 供单测直接复用的描边纯函数（与 C-BUBBLE@3 同一实现） */
export { normalizeStrokeWidth };

/* ==========================================================================
 * 控制器工厂
 * ========================================================================== */

/**
 * 创建「文字样式」窗口控制器。
 *
 * @param {object} options
 * @param {object|null} [options.bridge] 统一桥（可注入；缺失降级）
 * @param {object|null} [options.i18n] i18n 核心（可注入；缺失时使用内置中文回退）
 * @param {object} options.root 根容器（#text-style-app）
 * @param {object|null} [options.doc] document（默认全局 document）
 * @param {object|null} [options.win] window（默认全局 window）
 * @param {number} [options.debounceMs] 编辑防抖时长（默认 300ms）
 * @returns {{
 *   root: object,
 *   init: () => Promise<void>,
 *   flushPendingSave: () => Promise<void>,
 *   triggerExport: () => Promise<void>,
 *   checkForUpdates: () => Promise<void>,
 *   openAuthor: () => Promise<void>,
 *   selectPanel: (name:'style'|'about') => void,
 *   setLanguage: (lang: 'zh'|'en') => Promise<void>,
 *   destroy: () => void,
 *   getCurrent: () => object,
 *   getPersisted: () => object
 * }}
 */
export function createTextStyleWindow(options = {}) {
  const {
    bridge = null,
    i18n = null,
    root,
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    exportResultTimeoutMs = DEFAULT_EXPORT_RESULT_TIMEOUT_MS,
    broadcastChannelCtor = null
  } = options;

  if (!root || typeof root.querySelector !== 'function') {
    throw new Error('createTextStyleWindow 需要 root 元素（#text-style-app）');
  }

  /** 取带 data-role 的子元素 */
  const q = (role) => {
    try {
      return root.querySelector(`[data-role="${role}"]`);
    } catch (_) {
      return null;
    }
  };

  const els = {
    textColor: q('ts-text-color'),
    strokeColor: q('ts-stroke-color'),
    fontSize: q('ts-font-size'),
    fontSizeValue: q('ts-font-size-value'),
    strokeWidth: q('ts-stroke-width'),
    strokeWidthValue: q('ts-stroke-width-value'),
    fontFamily: q('ts-font-family'),
    fontHint: q('ts-font-hint'),
    preview: q('ts-preview'),
    previewText: q('ts-preview-text'),
    exportFormat: q('ts-export-format'),
    exportBtn: q('ts-export'),
    closeBtn: q('ts-close'),
    status: q('ts-status'),
    version: q('ts-version'),
    openAuthor: q('ts-open-author'),
    checkUpdate: q('ts-check-update'),
    updateStatus: q('ts-update-status'),
    openRelease: q('ts-open-release')
  };

  /** 左导航按钮与内容面板 */
  const navButtons = (() => {
    try {
      return toArray(root.querySelectorAll('[data-ts-nav]'));
    } catch (_) {
      return [];
    }
  })();
  const panels = {
    style: (() => { try { return root.querySelector('[data-ts-panel="style"]'); } catch (_) { return null; } })(),
    about: (() => { try { return root.querySelector('[data-ts-panel="about"]'); } catch (_) { return null; } })()
  };

  /** 语言切换按钮（复用 i18n） */
  const langButtons = (() => {
    try {
      return toArray(root.querySelectorAll('[data-language-choice]'));
    } catch (_) {
      return [];
    }
  })();

  /** 主题切换按钮（与设置窗同款，[data-theme-choice="dark|beige"]） */
  const themeButtons = (() => {
    try {
      return toArray(root.querySelectorAll('[data-theme-choice]'));
    } catch (_) {
      return [];
    }
  })();

  /** 内部状态 */
  const state = {
    /** 已持久化值（用于差量保存对比） */
    persisted: {
      bubbleTextColor: DEFAULT_TEXT_COLOR,
      bubbleStrokeColor: DEFAULT_STROKE_COLOR,
      bubbleFontSize: DEFAULT_FONT_SIZE,
      bubbleFontFamily: DEFAULT_FONT_FAMILY,
      bubbleStrokeWidth: DEFAULT_STROKE_WIDTH
    },
    /** 当前控件值 */
    current: {
      bubbleTextColor: DEFAULT_TEXT_COLOR,
      bubbleStrokeColor: DEFAULT_STROKE_COLOR,
      bubbleFontSize: DEFAULT_FONT_SIZE,
      bubbleFontFamily: DEFAULT_FONT_FAMILY,
      bubbleStrokeWidth: DEFAULT_STROKE_WIDTH
    },
    /** 当前子页：style | about */
    currentPanel: 'style',
    /** 当前已应用主题：dark | beige（用于重复点击与失败提示判断） */
    currentTheme: DEFAULT_THEME,
    /** 检查更新状态：checking 时禁用按钮 */
    checkingUpdate: false,
    /** 最近一次更新检查结果（语言切换时重绘） */
    lastUpdateResult: null,
    petName: 'Moe',
    saveTimer: 0,
    saving: false,
    pendingAgain: false,
    destroyed: false
  };

  /** 解绑函数集合（destroy 时统一调用） */
  const cleanupFns = [];
  /** i18n 语言变化取消订阅 */
  let unsubLanguageChange = () => {};
  /** 导出结果监听器（BroadcastChannel 不可用时为 null） */
  const exportListener = createExportResultListener(broadcastChannelCtor);

  /**
   * 防御式翻译：i18n 可用则调用 t(key, params, fallback)，否则回退 fallback（再回退 key）。
   * 永不抛错、永不返回 undefined。
   * @param {string} key
   * @param {Record<string,string|number>} [params]
   * @param {string} [fallback]
   * @returns {string}
   */
  function tr(key, params, fallback) {
    if (i18n && typeof i18n.t === 'function') {
      try {
        const value = i18n.t(key, params, fallback);
        if (typeof value === 'string' && value) return value;
      } catch (_) {
        /* 翻译异常 → 回退 */
      }
    }
    return typeof fallback === 'string' ? fallback : key;
  }

  /**
   * 更新全局状态行文案与状态色；错误态仅 warn 记录脱敏后的状态文本，不打印任何正文。
   * @param {string} text
   * @param {'ok'|'error'|undefined} [stateName]
   */
  function setStatus(text, stateName) {
    if (!els.status) return;
    try {
      els.status.textContent = typeof text === 'string' ? text : '';
      if (stateName) els.status.setAttribute('data-state', stateName);
      else els.status.removeAttribute('data-state');
    } catch (_) {
      /* 忽略 */
    }
    if (stateName === 'error' && typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[text-style] ${text}`);
    }
  }

  /** 读取描边滑条原始数值（非法回退当前值） */
  function readStrokeInput() {
    if (!els.strokeWidth) return state.current.bubbleStrokeWidth;
    const raw = Number(els.strokeWidth.value);
    return Number.isFinite(raw) ? raw : state.current.bubbleStrokeWidth;
  }

  /** 读取控件当前值（含归一化；描边随字号联动钳制） */
  function readControls() {
    const fontSize = normalizeFontSize(els.fontSize && els.fontSize.value, state.current.bubbleFontSize);
    return {
      bubbleTextColor: normalizeColor(els.textColor && els.textColor.value, state.current.bubbleTextColor),
      bubbleStrokeColor: normalizeColor(els.strokeColor && els.strokeColor.value, state.current.bubbleStrokeColor),
      bubbleFontSize: fontSize,
      bubbleFontFamily: normalizeFontFamily(els.fontFamily && els.fontFamily.value),
      bubbleStrokeWidth: normalizeStrokeWidth(readStrokeInput(), fontSize)
    };
  }

  /** 更新字号标签（xx px） */
  function updateFontSizeLabel(fontSize) {
    if (!els.fontSizeValue) return;
    try {
      els.fontSizeValue.textContent = `${fontSize} px`;
    } catch (_) {
      /* 忽略 */
    }
  }

  /** 更新描边宽度输出（实际生效值 px） */
  function updateStrokeWidthLabel(strokeWidth) {
    if (!els.strokeWidthValue) return;
    try {
      els.strokeWidthValue.textContent = `${Math.round(Number(strokeWidth) * 100) / 100} px`;
    } catch (_) {
      /* 忽略 */
    }
  }

  /** 把已持久化值回写到控件 */
  function applyControlsFromState() {
    const p = state.persisted;
    try {
      if (els.textColor) els.textColor.value = p.bubbleTextColor;
      if (els.strokeColor) els.strokeColor.value = p.bubbleStrokeColor;
      if (els.fontSize) els.fontSize.value = String(p.bubbleFontSize);
      if (els.strokeWidth) els.strokeWidth.value = String(p.bubbleStrokeWidth);
      if (els.fontFamily) els.fontFamily.value = p.bubbleFontFamily;
    } catch (_) {
      /* 忽略 */
    }
    updateFontSizeLabel(p.bubbleFontSize);
    updateStrokeWidthLabel(p.bubbleStrokeWidth);
  }

  /**
   * 应用预览样式（与 C-BUBBLE@3 渲染规则逐字一致）：
   *   strokeWidth === 0 → `-webkit-text-stroke: 0 transparent` + `text-shadow: none`；
   *   strokeWidth > 0   → `${strokeWidth}px ${strokeColor}` 描边 + 8 向 ±1px 阴影 + 1px 柔化外圈。
   * @param {boolean} [refreshSample] 是否同时刷新样例文案（语言切换时使用）
   */
  function applyPreview(refreshSample) {
    const target = els.previewText || els.preview;
    if (!target || !target.style) return;

    const style = state.current;
    const strokeWidth = style.bubbleStrokeWidth;

    try {
      target.style.color = style.bubbleTextColor;
      target.style.fontFamily = `${style.bubbleFontFamily}, "Microsoft YaHei", sans-serif`;
      target.style.fontSize = `${style.bubbleFontSize}px`;
      target.style.lineHeight = '1.35';
      target.style.fontWeight = '600';
      target.style.textRendering = 'geometricPrecision';
      if (typeof target.style.setProperty === 'function') {
        target.style.setProperty('-webkit-font-smoothing', 'antialiased');
        if (strokeWidth > 0) {
          target.style.setProperty('-webkit-text-stroke', `${strokeWidth}px ${style.bubbleStrokeColor}`);
          target.style.textShadow = buildTextShadow(style.bubbleStrokeColor);
        } else {
          // 0 = 无描边：显式透明描边 + 清除所有描边阴影（覆盖上一次 >0 样式）
          target.style.setProperty('-webkit-text-stroke', '0 transparent');
          target.style.textShadow = 'none';
        }
      } else {
        target.style.textShadow = strokeWidth > 0 ? buildTextShadow(style.bubbleStrokeColor) : 'none';
      }
      if (typeof target.setAttribute === 'function') {
        target.setAttribute('data-bubble-stroke-width', String(strokeWidth));
        target.setAttribute('data-bubble-font-size', String(style.bubbleFontSize));
      }
    } catch (_) {
      /* 样式写入失败不影响页面 */
    }

    if (refreshSample && els.previewText) {
      try {
        els.previewText.textContent = tr(
          'textStyle.previewSample',
          { name: state.petName },
          `${state.petName}：这是文字样式预览`
        );
      } catch (_) {
        /* 忽略 */
      }
    }
  }

  /** 从控件同步到 current 并刷新预览 */
  function syncFromControls() {
    state.current = readControls();
    updateFontSizeLabel(state.current.bubbleFontSize);
    updateStrokeWidthLabel(state.current.bubbleStrokeWidth);
    applyPreview(false);
  }

  /**
   * 字号变化：按新字号重新钳制描边生效值（≤4 且 ≤字号/8），
   * 回写滑条与输出，同步预览与保存（R3.3 / C-TEXT-STYLE-UI@1）。
   */
  function handleFontSizeInput() {
    const fontSize = normalizeFontSize(els.fontSize && els.fontSize.value, state.current.bubbleFontSize);
    const effective = normalizeStrokeWidth(readStrokeInput(), fontSize);
    if (els.strokeWidth) {
      try { els.strokeWidth.value = String(effective); } catch (_) { /* 忽略 */ }
    }
    updateFontSizeLabel(fontSize);
    updateStrokeWidthLabel(effective);
    state.current = readControls();
    applyPreview(false);
    scheduleSave();
  }

  /**
   * 描边滑条变化：钳制后回写滑条与输出（滑条位置 = 实际生效值），同步预览与保存。
   */
  function handleStrokeWidthInput() {
    const fontSize = normalizeFontSize(els.fontSize && els.fontSize.value, state.current.bubbleFontSize);
    const effective = normalizeStrokeWidth(readStrokeInput(), fontSize);
    if (els.strokeWidth) {
      try { els.strokeWidth.value = String(effective); } catch (_) { /* 忽略 */ }
    }
    updateStrokeWidthLabel(effective);
    state.current = readControls();
    applyPreview(false);
    scheduleSave();
  }

  /**
   * 填充字体下拉：当前字体不在列表时作为首项插入；清空后按列表顺序渲染选项。
   * @param {string[]} fonts
   * @param {string} currentFont
   */
  function populateFontOptions(fonts, currentFont) {
    if (!els.fontFamily) return;
    const list = Array.isArray(fonts) ? fonts.filter((f) => typeof f === 'string' && f.trim()) : [];
    const cur = normalizeFontFamily(currentFont);
    const lower = list.map((f) => f.toLowerCase());
    if (!lower.includes(cur.toLowerCase())) list.unshift(cur);

    try {
      // 清空既有选项（真实 select：textContent='' 会移除子节点）
      els.fontFamily.textContent = '';
      const d = doc;
      if (!d || typeof d.createElement !== 'function') return;
      for (const font of list) {
        const opt = d.createElement('option');
        opt.value = font;
        opt.textContent = font;
        if (typeof els.fontFamily.appendChild === 'function') els.fontFamily.appendChild(opt);
      }
      els.fontFamily.value = cur;
    } catch (_) {
      /* 选项渲染失败不影响其它功能 */
    }
  }

  /**
   * 计算差量 patch（仅白名单中与已持久化值不同的字段）；无变化返回 null。
   * @returns {{bubbleTextColor?:string,bubbleStrokeColor?:string,bubbleFontFamily?:string,bubbleFontSize?:number,bubbleStrokeWidth?:number}|null}
   */
  function buildDiffPatch() {
    const out = {};
    let hasField = false;
    for (const key of SAVE_WHITELIST) {
      if (state.current[key] !== state.persisted[key]) {
        out[key] = state.current[key];
        hasField = true;
      }
    }
    return hasField ? out : null;
  }

  /** 调度防抖保存 */
  function scheduleSave() {
    if (state.destroyed) return;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    state.saveTimer = setTimeout(() => {
      state.saveTimer = 0;
      void flush();
    }, debounceMs);
  }

  /**
   * 立即执行保存（清空防抖计时器）：仅提交变化字段到 setChatPrefs。
   * 成功 → 合并到 persisted；失败 → 保留本地预览、提示失败（不更新 persisted，下次编辑重试）。
   * @returns {Promise<void>}
   */
  async function flush() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    if (state.destroyed) return;

    // 保存中再次触发 → 标记稍后重试
    if (state.saving) {
      state.pendingAgain = true;
      return;
    }

    // 以控件最新值计算差量
    state.current = readControls();
    const patch = buildDiffPatch();
    if (!patch) return;

    state.saving = true;
    let ok = false;
    try {
      if (bridge && typeof bridge.setChatPrefs === 'function') {
        ok = (await bridge.setChatPrefs(patch)) === true;
      }
    } catch (_) {
      ok = false;
    }
    state.saving = false;

    if (state.destroyed) return;

    if (ok) {
      Object.assign(state.persisted, patch);
      setStatus(tr('textStyle.saveSaved', null, '已保存'), 'ok');
    } else {
      setStatus(tr('textStyle.saveFailed', null, '保存失败（仅本地预览生效）'), 'error');
    }

    if (state.pendingAgain) {
      state.pendingAgain = false;
      scheduleSave();
    }
  }

  /**
   * 导出聊天记录（C-CHAT-EXPORT@1）：按所选格式向主窗口下发 `export-chat` 命令，
   * 由主窗口从聊天历史构建 content 并调用 saveChatExport。
   * 结果回执经 BroadcastChannel 回显（empty / canceled / ok / other），不伪造成功。
   * @returns {Promise<void>}
   */
  async function handleExport() {
    if (state.destroyed) return;

    if (!bridge || typeof bridge.sendSettingsCommand !== 'function') {
      setStatus(tr('textStyle.exportUnsupported', null, '当前环境不支持导出'), 'error');
      return;
    }

    const format = normalizeExportFormat(els.exportFormat ? els.exportFormat.value : 'json');
    const requestId = `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    setStatus(tr('textStyle.exporting', null, '正在导出…'));

    // 先登记回执等待，再下发命令，避免主窗过快响应导致漏收
    const waiting = exportListener
      ? exportListener.wait(requestId, exportResultTimeoutMs)
      : null;

    try {
      await bridge.sendSettingsCommand('export-chat', { format, requestId });
    } catch (_) {
      // 下发失败：等待超时后按「已发起导出」提示（不伪造成功）
    }

    const result = waiting ? await waiting : null;
    if (state.destroyed) return;

    if (!result || typeof result !== 'object') {
      setStatus(tr('textStyle.exportPending', null, '已发起导出，请在桌宠窗口查看结果'));
      return;
    }
    if (result.empty === true) {
      setStatus(tr('textStyle.exportEmpty', null, '暂无聊天记录'), 'error');
      return;
    }
    if (result.canceled === true) {
      setStatus(tr('textStyle.exportCanceled', null, '已取消导出'));
      return;
    }
    if (result.ok === true) {
      const path = typeof result.path === 'string' ? result.path : '';
      setStatus(
        path
          ? tr('textStyle.exportSuccessPath', { path }, '已导出：{path}')
          : tr('textStyle.exportSuccess', null, '已导出'),
        'ok'
      );
      return;
    }
    const errText = sanitizeError(result.error) || tr('textStyle.exportFailed', null, '导出失败');
    setStatus(errText, 'error');
  }

  /** 关闭文字样式窗口（单例；幂等，不影响其它窗口） */
  function handleClose() {
    if (state.destroyed) return;
    try {
      if (bridge && typeof bridge.closeTextStyleWindow === 'function') {
        Promise.resolve(bridge.closeTextStyleWindow()).catch(() => {});
      }
    } catch (_) {
      /* 降级：忽略关闭失败 */
    }
  }

  /**
   * 左侧子导航切换：仅切面板 `hidden` 与按钮高亮，不重建、不重置输入。
   * @param {'style'|'about'} name
   */
  function selectPanel(name) {
    if (name !== 'style' && name !== 'about') return;
    state.currentPanel = name;
    navButtons.forEach((btn) => {
      let navName = '';
      try {
        navName = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-ts-nav') : '';
      } catch (_) {
        navName = '';
      }
      const on = navName === name;
      try {
        if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('is-active', on);
        if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', on ? 'true' : 'false');
      } catch (_) {
        /* 忽略 */
      }
    });
    Object.keys(panels).forEach((key) => {
      const panel = panels[key];
      if (!panel) return;
      try {
        if (key === name) panel.removeAttribute('hidden');
        else panel.setAttribute('hidden', '');
      } catch (_) {
        /* 忽略 */
      }
    });
  }

  /**
   * 更新检查状态行展示（三态）。checking 由按钮禁用 + 「检查中…」表达。
   * @param {string} text
   * @param {'ok'|'error'|undefined} [stateName]
   */
  function setUpdateStatus(text, stateName) {
    if (!els.updateStatus) return;
    try {
      els.updateStatus.textContent = typeof text === 'string' ? text : '';
      if (stateName) els.updateStatus.setAttribute('data-state', stateName);
      else els.updateStatus.removeAttribute('data-state');
    } catch (_) {
      /* 忽略 */
    }
  }

  /** 发布页按钮显隐（仅 status=update 时显示） */
  function setReleaseVisible(show) {
    if (!els.openRelease) return;
    try {
      if (show) els.openRelease.removeAttribute('hidden');
      else els.openRelease.setAttribute('hidden', '');
    } catch (_) {
      /* 忽略 */
    }
  }

  /**
   * 渲染更新检查结果（update / latest / error 三态）。
   * @param {object|null} result C-UPDATE-CHECK@1 的 UpdateResult
   */
  function renderUpdateResult(result) {
    state.lastUpdateResult = result && typeof result === 'object' ? result : null;
    const status = result && typeof result === 'object' ? result.status : 'error';
    if (status === 'update') {
      const latest = typeof result.latestVersion === 'string' ? result.latestVersion : '';
      setUpdateStatus(tr('textStyle.update.available', { version: latest }, `有新版本 v${latest}`), 'ok');
      setReleaseVisible(true);
    } else if (status === 'latest') {
      setUpdateStatus(tr('textStyle.update.latest', null, '已是最新'), 'ok');
      setReleaseVisible(false);
    } else {
      setUpdateStatus(tr('textStyle.update.error', null, '网络失败'), 'error');
      setReleaseVisible(false);
    }
  }

  /** 检查更新：checking 时禁用按钮；结果三态渲染。 */
  async function handleCheckUpdate() {
    if (state.destroyed || state.checkingUpdate) return;
    state.checkingUpdate = true;
    if (els.checkUpdate) {
      try { els.checkUpdate.disabled = true; } catch (_) { /* 忽略 */ }
    }
    setUpdateStatus(tr('textStyle.update.checking', null, '检查中…'));
    setReleaseVisible(false);

    let result = null;
    try {
      if (bridge && typeof bridge.checkLatestRelease === 'function') {
        result = await bridge.checkLatestRelease();
      }
    } catch (_) {
      result = null;
    }

    state.checkingUpdate = false;
    if (els.checkUpdate) {
      try { els.checkUpdate.disabled = false; } catch (_) { /* 忽略 */ }
    }
    if (state.destroyed) return;
    renderUpdateResult(result);
  }

  /**
   * 打开白名单外链（作者 / 发布页）；失败在全局状态行显示脱敏错误（R5.3）。
   * @param {string} url
   * @param {boolean} [silentSuccess] 成功是否提示（默认提示「已在浏览器打开」）
   */
  async function openExternal(url, silentSuccess) {
    let ok = false;
    try {
      if (bridge && typeof bridge.openExternalUrl === 'function') {
        ok = (await bridge.openExternalUrl(url)) === true;
      }
    } catch (_) {
      ok = false;
    }
    if (state.destroyed) return;
    if (ok) {
      if (!silentSuccess) setStatus(tr('textStyle.link.opened', null, '已在浏览器打开'), 'ok');
    } else {
      setStatus(tr('textStyle.link.failed', null, '无法打开浏览器链接'), 'error');
    }
  }

  /** 作者 GitHub 按钮 */
  async function handleOpenAuthor() {
    await openExternal(AUTHOR_URL, false);
  }

  /** 打开发布页按钮 */
  async function handleOpenRelease() {
    await openExternal(RELEASE_URL, false);
  }

  /** 更新语言按钮高亮（当前语言） */
  function updateLanguageButtons() {
    let cur = 'zh';
    try {
      if (i18n && typeof i18n.getLanguage === 'function') cur = i18n.getLanguage();
    } catch (_) {
      cur = 'zh';
    }
    try {
      if (doc && doc.documentElement) doc.documentElement.lang = cur;
    } catch (_) {
      /* 忽略 */
    }
    langButtons.forEach((btn) => {
      let choice = null;
      try {
        choice = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-language-choice') : null;
      } catch (_) {
        choice = null;
      }
      if (!choice && btn && btn.dataset) choice = btn.dataset.languageChoice || null;
      const on = choice === cur;
      try {
        if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('is-active', on);
        if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      } catch (_) {
        /* 忽略 */
      }
    });
  }

  /**
   * 切换语言：复用 i18n.setLanguage；切换后重新应用 DOM 翻译并刷新预览样例与动态状态。
   * @param {'zh'|'en'} lang
   * @returns {Promise<void>}
   */
  async function selectLanguage(lang) {
    if (lang !== 'zh' && lang !== 'en') return;
    if (!i18n || typeof i18n.setLanguage !== 'function') return;
    try {
      await i18n.setLanguage(lang);
    } catch (_) {
      /* 忽略持久化失败；视觉已切换 */
    }
    try {
      if (typeof i18n.applyI18n === 'function') i18n.applyI18n(doc || undefined);
    } catch (_) {
      /* 忽略 */
    }
    updateLanguageButtons();
    updateFontSizeLabel(state.current.bubbleFontSize);
    updateStrokeWidthLabel(state.current.bubbleStrokeWidth);
    applyPreview(true);
    // 动态更新状态：若有上次结果，按新语言重绘
    if (state.lastUpdateResult) renderUpdateResult(state.lastUpdateResult);
  }

  /**
   * 把主题应用到 DOM（与设置窗 main.js 的 applyThemeToDom 同式）：
   * 写 documentElement[data-theme] / colorScheme，并同步主题按钮 is-active + aria-pressed。
   * @param {string} theme
   * @returns {'dark'|'beige'} 实际应用主题
   */
  function applyThemeToDom(theme) {
    const applied = THEME_CHOICES.includes(theme) ? theme : DEFAULT_THEME;
    try {
      if (doc && doc.documentElement) {
        if (doc.documentElement.dataset) doc.documentElement.dataset.theme = applied;
        if (doc.documentElement.style) doc.documentElement.style.colorScheme = applied === 'beige' ? 'light' : 'dark';
      }
    } catch (_) {
      /* 忽略 */
    }
    themeButtons.forEach((btn) => {
      let choice = '';
      try {
        choice = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-theme-choice') : '';
      } catch (_) {
        choice = '';
      }
      const on = choice === applied;
      try {
        if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('is-active', on);
        if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      } catch (_) {
        /* 忽略 */
      }
    });
    state.currentTheme = applied;
    return applied;
  }

  /** 初始化主题：读取 bridge.getTheme()（失败回退 dark，不写盘）并应用 */
  async function initTheme() {
    let theme = DEFAULT_THEME;
    try {
      if (bridge && typeof bridge.getTheme === 'function') {
        const value = await bridge.getTheme();
        if (THEME_CHOICES.includes(value)) theme = value;
      }
    } catch (_) {
      theme = DEFAULT_THEME;
    }
    applyThemeToDom(theme);
  }

  /**
   * 切换主题（与设置窗同式）：先本地即时生效，再 bridge.setTheme 持久化；
   * 持久化失败仅在状态行提示，不回滚视觉。
   * @param {'dark'|'beige'} theme
   * @returns {Promise<void>}
   */
  async function selectTheme(theme) {
    if (!THEME_CHOICES.includes(theme)) return;
    applyThemeToDom(theme);
    let saved = false;
    try {
      if (bridge && typeof bridge.setTheme === 'function') {
        saved = (await bridge.setTheme(theme)) === true;
      }
    } catch (_) {
      saved = false;
    }
    if (state.destroyed) return;
    if (!saved) {
      setStatus(tr('textStyle.theme.saveFailed', null, '主题保存失败（仅本次生效）'), 'error');
    }
  }

  /** 读取并回显 chat 偏好（5 个样式字段 + petName 用于预览样例） */
  async function loadPrefs() {
    let prefs = null;
    try {
      if (bridge && typeof bridge.getChatPrefs === 'function') prefs = await bridge.getChatPrefs();
    } catch (_) {
      prefs = null;
    }
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    const fontSize = normalizeFontSize(p.bubbleFontSize, DEFAULT_FONT_SIZE);
    state.petName = typeof p.petName === 'string' && p.petName.trim() ? p.petName.trim() : 'Moe';
    state.persisted = {
      bubbleTextColor: normalizeColor(p.bubbleTextColor, DEFAULT_TEXT_COLOR),
      bubbleStrokeColor: normalizeColor(p.bubbleStrokeColor, DEFAULT_STROKE_COLOR),
      bubbleFontSize: fontSize,
      bubbleFontFamily: normalizeFontFamily(p.bubbleFontFamily),
      bubbleStrokeWidth: normalizeStrokeWidth(p.bubbleStrokeWidth, fontSize)
    };
    state.current = { ...state.persisted };
    applyControlsFromState();
    applyPreview(true);
  }

  /** 读取系统字体并填充下拉（失败/为空 → 默认列表 + 降级提示） */
  async function loadFonts() {
    let fonts = DEFAULT_FONT_LIST.slice();
    let fallback = true;
    try {
      if (bridge && typeof bridge.listSystemFonts === 'function') {
        const res = await bridge.listSystemFonts();
        if (res && typeof res === 'object' && Array.isArray(res.fonts) && res.fonts.length) {
          fonts = res.fonts.slice();
          fallback = res.fallback === true;
        }
      }
    } catch (_) {
      fonts = DEFAULT_FONT_LIST.slice();
      fallback = true;
    }

    populateFontOptions(fonts, state.persisted.bubbleFontFamily);

    if (els.fontHint) {
      try {
        if (fallback) {
          els.fontHint.textContent = tr('textStyle.fontFallback', null, '未能读取系统字体，已使用默认字体列表');
          els.fontHint.hidden = false;
        } else {
          els.fontHint.textContent = '';
          els.fontHint.hidden = true;
        }
      } catch (_) {
        /* 忽略 */
      }
    }
  }

  /** 读取并回显真实版本（v{version}，失败回退 v1.1.0） */
  async function loadVersion() {
    let version = '1.1.0';
    try {
      if (bridge && typeof bridge.getAppVersion === 'function') {
        const value = await bridge.getAppVersion();
        if (typeof value === 'string' && value.trim()) version = value.trim();
      }
    } catch (_) {
      version = '1.1.0';
    }
    if (els.version) {
      try {
        els.version.textContent = `${tr('settings.versionPrefix', null, 'v')}${version}`;
      } catch (_) {
        /* 忽略 */
      }
    }
  }

  /** 订阅 i18n 语言变化（聚焦重读时刷新界面） */
  function subscribeLanguageChange() {
    if (!i18n || typeof i18n.onLanguageChange !== 'function') return;
    try {
      const unsub = i18n.onLanguageChange(() => {
        updateLanguageButtons();
        updateFontSizeLabel(state.current.bubbleFontSize);
        updateStrokeWidthLabel(state.current.bubbleStrokeWidth);
        applyPreview(true);
        if (state.lastUpdateResult) renderUpdateResult(state.lastUpdateResult);
      });
      unsubLanguageChange = typeof unsub === 'function' ? unsub : () => {};
    } catch (_) {
      unsubLanguageChange = () => {};
    }
  }

  /** 绑定控件与按钮事件 */
  function bindEvents() {
    /** 统一注册并记录解绑 */
    const on = (el, type, handler) => {
      if (!el || typeof el.addEventListener !== 'function') return;
      el.addEventListener(type, handler);
      cleanupFns.push(() => {
        try {
          if (typeof el.removeEventListener === 'function') el.removeEventListener(type, handler);
        } catch (_) {
          /* 忽略 */
        }
      });
    };

    const onGenericInput = () => {
      syncFromControls();
      scheduleSave();
    };

    on(els.textColor, 'input', onGenericInput);
    on(els.strokeColor, 'input', onGenericInput);
    on(els.fontFamily, 'change', onGenericInput);
    on(els.fontSize, 'input', handleFontSizeInput);
    on(els.strokeWidth, 'input', handleStrokeWidthInput);

    on(els.exportBtn, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void handleExport();
    });
    on(els.closeBtn, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      handleClose();
    });
    on(els.openAuthor, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void handleOpenAuthor();
    });
    on(els.checkUpdate, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void handleCheckUpdate();
    });
    on(els.openRelease, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void handleOpenRelease();
    });

    // 左导航切换
    navButtons.forEach((btn) => {
      on(btn, 'click', () => {
        let name = '';
        try {
          name = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-ts-nav') : '';
        } catch (_) {
          name = '';
        }
        selectPanel(name);
      });
    });

    langButtons.forEach((btn) => {
      on(btn, 'click', () => {
        let choice = null;
        try {
          choice = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-language-choice') : null;
        } catch (_) {
          choice = null;
        }
        if (!choice && btn && btn.dataset) choice = btn.dataset.languageChoice || null;
        void selectLanguage(choice);
      });
    });

    // 主题切换（与设置窗一致：当前主题无需重复写盘）
    themeButtons.forEach((btn) => {
      on(btn, 'click', (ev) => {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        let choice = '';
        try {
          choice = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-theme-choice') : '';
        } catch (_) {
          choice = '';
        }
        if (!THEME_CHOICES.includes(choice)) return;
        if (choice === state.currentTheme) return;
        void selectTheme(choice);
      });
    });
  }

  /**
   * 初始化：注册消息 → 初始化语言 → 主题 → 回显偏好/字体/版本 → 绑定事件 → 默认外观页。
   * @returns {Promise<void>}
   */
  async function init() {
    if (state.destroyed) return;

    // 1) i18n：注册本窗消息 → 初始化语言 → 应用 DOM 翻译
    if (i18n && typeof i18n.registerMessages === 'function') {
      try {
        i18n.registerMessages(MESSAGES);
      } catch (_) {
        /* 忽略重复注册异常 */
      }
    }
    if (i18n && typeof i18n.initLanguage === 'function') {
      try {
        await i18n.initLanguage();
      } catch (_) {
        /* 忽略初始化失败 */
      }
    }
    if (i18n && typeof i18n.applyI18n === 'function') {
      try {
        i18n.applyI18n(doc || undefined);
      } catch (_) {
        /* 忽略 */
      }
    }

    // 2) 主题（dark/beige）
    await initTheme();

    // 3) 回显偏好 → 字体下拉 → 版本
    await loadPrefs();
    await loadFonts();
    await loadVersion();

    // 4) 事件与语言订阅
    bindEvents();
    subscribeLanguageChange();
    updateLanguageButtons();
    applyPreview(true);

    // 5) 默认显示外观页；更新状态初始为空、发布页按钮隐藏
    selectPanel('style');
    setUpdateStatus('');
    setReleaseVisible(false);

    // 6) 初始提示（修改后自动保存）
    setStatus(tr('textStyle.hint', null, '修改后自动保存'));
  }

  /** 销毁：清计时器、解绑事件、取消语言订阅（重复调用安全） */
  function destroy() {
    if (state.destroyed) return;
    state.destroyed = true;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    try {
      unsubLanguageChange();
    } catch (_) {
      /* 忽略 */
    }
    unsubLanguageChange = () => {};
    if (exportListener) {
      try {
        exportListener.dispose();
      } catch (_) {
        /* 忽略 */
      }
    }
    for (const fn of cleanupFns.splice(0)) {
      try {
        fn();
      } catch (_) {
        /* 忽略 */
      }
    }
  }

  return {
    root,
    init,
    flushPendingSave: flush,
    triggerExport: handleExport,
    checkForUpdates: handleCheckUpdate,
    openAuthor: handleOpenAuthor,
    openRelease: handleOpenRelease,
    selectPanel,
    setLanguage: selectLanguage,
    destroy,
    getCurrent: () => ({ ...state.current }),
    getPersisted: () => ({ ...state.persisted })
  };
}

/* ==========================================================================
 * 页面引导（浏览器/外壳通用）：动态 import 真实 bridge 与 i18n 后初始化
 * ========================================================================== */

/**
 * 引导入口：缺失能力时安全降级（bridge/i18n 加载失败仍可渲染页面）。
 * @returns {Promise<void>}
 */
async function bootstrap() {
  if (typeof document === 'undefined') return;

  const rootEl = document.getElementById('text-style-app')
    || document.querySelector('[data-role="ts-root"]');
  if (!rootEl) {
    console.warn('[text-style] 缺少 #text-style-app 根容器，无法初始化');
    return;
  }

  /** @type {object|null} */
  let bridgeObj = null;
  /** @type {object|null} */
  let i18nObj = null;

  try {
    const mod = await import('../bridge.js');
    bridgeObj = (mod && (mod.bridge || mod.default)) || null;
  } catch (_) {
    console.warn('[text-style] 加载 bridge 失败，进入降级模式');
  }

  // i18n 使用防御式动态 import：加载失败时控制器回退内置中文文案
  try {
    const i18nMod = await import('../i18n/index.js');
    i18nObj = (i18nMod && (i18nMod.default || i18nMod)) || null;
  } catch (_) {
    console.warn('[text-style] 加载 i18n 失败，使用回退文案');
  }

  try {
    const ctrl = createTextStyleWindow({ bridge: bridgeObj, i18n: i18nObj, root: rootEl });
    if (typeof window !== 'undefined') window.__textStyleWindow = ctrl;
    await ctrl.init();
  } catch (_) {
    console.warn('[text-style] 初始化失败');
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    void bootstrap();
  }
}

export default createTextStyleWindow;