/**
 * i18n/index.js —— 双壳前端国际化核心（契约：C-I18N@1）
 *
 * 职责边界（B6）：
 *   - 维护 zh / en 消息注册表，提供 `registerMessages`、`t`、语言读写；
 *   - 把 `[data-i18n]` 等 DOM 绑定应用到当前语言；
 *   - 提供聊天气泡前缀（zh 全角冒号 / en 半角冒号+空格）；
 *   - 语言真源始终是 `config.json.ui.uiLanguage`（经 bridge.getUiPrefs/setUiPrefs）。
 *
 * 安全约束：
 *   - 不写 localStorage / sessionStorage；
 *   - 无 window / document 环境（Node 检查、mock 测试）下安全降级，不抛错；
 *   - 任何日志都不打印配置内容（只允许打印状态）。
 *
 * 兼容导出：
 *   - 契约名：`registerMessages` / `t` / `getLanguage` / `setLanguage` /
 *     `initLanguage` / `onLanguageChange` / `applyI18n` / `getBubblePrefix`；
 *   - 同时提供计划外短别名：`getLang` / `setLang` / `initI18n`，
 *     以及常量 `SUPPORTED_LANGS` / `DEFAULT_LANG`。
 */

import * as bridgeModule from '../bridge.js';

/** 支持的语言白名单 */
export const SUPPORTED_LANGS = Object.freeze(['zh', 'en']);

/** 默认语言（与 config.json.ui.uiLanguage 缺省一致） */
export const DEFAULT_LANG = 'zh';

/** 语言变更 DOM 事件名（window 存在时派发） */
const I18N_CHANGED_EVENT = 'moe:i18n-changed';

/**
 * 内置 core 字典：所有窗口都会用到的公共文案。
 * 功能模块请使用各自的 i18n.* 资源文件注册自己的 key，不要修改本表。
 */
const CORE_MESSAGES = Object.freeze({
  zh: {
    'app.name': 'MoeDesktopPet',
    'common.ok': '确定',
    'common.cancel': '取消',
    'common.save': '保存',
    'common.close': '关闭',
    'common.send': '发送',
    'common.loading': '加载中…',
    'common.error': '出错了',
    'common.unknown': '未知',
    'common.confirm': '确认',
    'common.delete': '删除',
    'common.retry': '重试',
    'settings.versionPrefix': 'v',
    'chat.role.user': '我',
    'chat.role.assistant': '桌宠',
    'export.title': 'MoeDesktopPet 聊天记录',
    'export.exportedAt': '导出时间',
    'export.empty': '暂无聊天记录',
    'export.invalidFormat': '不支持的导出格式'
  },
  en: {
    'app.name': 'MoeDesktopPet',
    'common.ok': 'OK',
    'common.cancel': 'Cancel',
    'common.save': 'Save',
    'common.close': 'Close',
    'common.send': 'Send',
    'common.loading': 'Loading…',
    'common.error': 'Something went wrong',
    'common.unknown': 'Unknown',
    'common.confirm': 'Confirm',
    'common.delete': 'Delete',
    'common.retry': 'Retry',
    'settings.versionPrefix': 'v',
    'chat.role.user': 'Me',
    'chat.role.assistant': 'Pet',
    'export.title': 'MoeDesktopPet Chat Log',
    'export.exportedAt': 'Exported at',
    'export.empty': 'No chat history',
    'export.invalidFormat': 'Unsupported export format'
  }
});

/** 消息表：lang -> { key: string } */
const messagesTable = {
  zh: Object.create(null),
  en: Object.create(null)
};

/** 当前语言（内存态）；模块加载时不访问任何浏览器 API */
let currentLang = DEFAULT_LANG;

/** 语言变更订阅者 */
const languageListeners = new Set();

/** focus / visibilitychange 监听是否已安装（仅首次 init 安装） */
let watchersInstalled = false;

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/**
 * 把任意语言标识归一化为 `zh` / `en`（注册场景允许 `zh-CN` 之类）。
 * @param {unknown} value
 * @returns {'zh'|'en'|null}
 */
function normalizeLang(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/_/g, '-');
  if (!normalized) return null;
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh';
  if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
  return null;
}

/** @returns {object|null} bridge 对象（可能尚未实现 getUiPrefs/setUiPrefs） */
function getBridgeApi() {
  const candidates = [bridgeModule && bridgeModule.default, bridgeModule && bridgeModule.bridge, bridgeModule];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') return candidate;
  }
  return null;
}

/**
 * 合并一个语言的字典。
 * @param {'zh'|'en'} lang
 * @param {string|undefined} ns 命名空间（`general` → key 前缀 `general.`）
 * @param {Record<string, unknown>} dict
 */
function mergeMessages(lang, ns, dict) {
  if (!messagesTable[lang] || !dict || typeof dict !== 'object' || Array.isArray(dict)) return;
  const prefix = typeof ns === 'string' ? ns.trim().replace(/\.+$/, '') : '';
  for (const rawKey of Object.keys(dict)) {
    const rawValue = dict[rawKey];
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue;
    let key = String(rawKey).trim();
    if (!key) continue;
    // `ns` 可省略；已自带前缀的 key 不重复追加，避免 general.general.xxx。
    if (prefix && key !== prefix && !key.startsWith(`${prefix}.`)) {
      key = `${prefix}.${key}`;
    }
    messagesTable[lang][key] = String(rawValue);
  }
}

/**
 * 查表（不触发任何默认值逻辑）。
 * @param {'zh'|'en'} lang
 * @param {string} key
 * @returns {string|undefined}
 */
function lookup(lang, key) {
  const table = messagesTable[lang];
  if (!table) return undefined;
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/**
 * `{name}` 插值；未提供的占位符保持原样，值 null/undefined 视为空串。
 * @param {string} template
 * @param {Record<string, unknown>|undefined} params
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

/** @returns {boolean} 当前语言或中文默认表中是否存在该 key */
function hasMessage(key) {
  return lookup(currentLang, key) !== undefined || lookup(DEFAULT_LANG, key) !== undefined;
}

/** 把当前语言同步到 `<html lang>`，无 document 时静默跳过 */
function syncDocumentLang() {
  if (typeof document === 'undefined' || !document) return;
  try {
    if (document.documentElement) document.documentElement.lang = currentLang;
  } catch (_) {
    /* 非标准 DOM 环境忽略 */
  }
}

/**
 * 根据浏览器语言推断默认语言：en 开头 → en，其余 → zh。
 * @returns {'zh'|'en'}
 */
function detectNavigatorLang() {
  try {
    if (typeof navigator !== 'undefined' && navigator) {
      const primary = typeof navigator.language === 'string' ? navigator.language : '';
      if (primary) return primary.trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
      const languages = Array.isArray(navigator.languages) ? navigator.languages : [];
      for (const item of languages) {
        if (typeof item === 'string' && item.trim()) {
          return item.trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
        }
      }
    }
  } catch (_) {
    /* 某些环境访问 navigator 会抛错，忽略 */
  }
  return DEFAULT_LANG;
}

/**
 * 从 bridge 读取持久化语言；失败/非法返回 null（由调用方决定回退策略）。
 * @returns {Promise<'zh'|'en'|null>}
 */
async function readPrefsLanguage() {
  const api = getBridgeApi();
  if (!api || typeof api.getUiPrefs !== 'function') return null;
  try {
    const prefs = await api.getUiPrefs();
    const lang = prefs && typeof prefs === 'object' ? prefs.uiLanguage : null;
    return SUPPORTED_LANGS.includes(lang) ? lang : null;
  } catch (_) {
    return null;
  }
}

/** 通知订阅者并派发 window 事件；单个回调异常不影响其它订阅者 */
function emitLanguageChanged(lang) {
  for (const listener of Array.from(languageListeners)) {
    try {
      listener(lang);
    } catch (_) {
      /* 订阅者异常隔离 */
    }
  }

  if (typeof window === 'undefined' || !window || typeof window.dispatchEvent !== 'function') return;
  try {
    const EventCtor =
      typeof window.CustomEvent === 'function'
        ? window.CustomEvent
        : typeof CustomEvent === 'function'
          ? CustomEvent
          : null;
    if (!EventCtor) return;
    window.dispatchEvent(new EventCtor(I18N_CHANGED_EVENT, { detail: { lang } }));
  } catch (_) {
    /* 事件派发失败不影响语言切换 */
  }
}

/** 对 document 应用一次翻译（无 document 时跳过） */
function applyI18nToDocument() {
  if (typeof document === 'undefined' || !document) return;
  applyI18n(document);
}

/**
 * 从 root（含自身）收集匹配 selector 的元素。
 * @param {ParentNode|Element|null|undefined} root
 * @param {string} selector
 * @returns {Element[]}
 */
function collectMatching(root, selector) {
  const result = [];
  if (!root) return result;

  try {
    if (typeof root.matches === 'function' && root.matches(selector)) {
      result.push(root);
    }
  } catch (_) {
    /* 非 Element 忽略 */
  }

  try {
    if (typeof root.querySelectorAll === 'function') {
      const list = root.querySelectorAll(selector);
      if (list) {
        for (let index = 0; index < list.length; index += 1) result.push(list[index]);
      }
    }
  } catch (_) {
    /* 非法 selector / 非 DOM 忽略 */
  }

  return result;
}

/** 读取元素属性；兼容真实 DOM 与测试桩 */
function readAttribute(element, name) {
  try {
    if (element && typeof element.getAttribute === 'function') return element.getAttribute(name);
    if (element && element.dataset && typeof element.dataset === 'object') {
      const camel = name.replace(/^data-/, '').replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
      return element.dataset[camel];
    }
  } catch (_) {
    /* 忽略 */
  }
  return null;
}

/** 写元素属性（用于 aria-label） */
function writeAttribute(element, name, value) {
  try {
    if (element && typeof element.setAttribute === 'function') {
      element.setAttribute(name, value);
      return;
    }
  } catch (_) {
    /* 忽略 */
  }
  try {
    if (element) element[name] = value;
  } catch (_) {
    /* 忽略 */
  }
}

/**
 * 把持久化语言变化重读到内存；仅在变化时更新 UI 与通知订阅者。
 * 注意：这里不写盘，避免 focus 事件造成回写循环。
 * @returns {Promise<void>}
 */
async function refreshLanguageFromPrefs() {
  const persisted = await readPrefsLanguage();
  if (!persisted || persisted === currentLang) return;

  currentLang = persisted;
  syncDocumentLang();
  applyI18nToDocument();
  emitLanguageChanged(currentLang);
}

/** 首次 init 时安装 focus / visibilitychange 监听（只安装一次） */
function installLanguageWatchers() {
  if (watchersInstalled) return;
  if (typeof window === 'undefined' || !window || typeof window.addEventListener !== 'function') return;
  watchersInstalled = true;

  const handleWake = () => {
    refreshLanguageFromPrefs().catch(() => {
      /* 静默：读取失败保持当前语言 */
    });
  };

  try {
    window.addEventListener('focus', handleWake);
  } catch (_) {
    /* 忽略 */
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    try {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') return;
        handleWake();
      });
    } catch (_) {
      /* 忽略 */
    }
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

/**
 * 注册消息。
 *
 * 支持三种调用形式：
 *   1. 计划契约：`registerMessages({ zh: {...}, en: {...} })`
 *   2. 命名空间：`registerMessages('zh', 'general', { title: '全局特效' })`
 *   3. 对象命名空间：`registerMessages({ lang: 'zh', ns: 'general', dict: {...} })`
 *
 * 重复注册同一个 key 时，后注册者覆盖（后加载模块优先）。
 * @param {unknown} first
 * @param {unknown} [second]
 * @param {unknown} [third]
 * @returns {void}
 */
export function registerMessages(first, second, third) {
  // 形式 2：registerMessages('zh', ns, dict) 或 registerMessages('zh', dict)
  if (typeof first === 'string') {
    const lang = normalizeLang(first);
    if (!lang) return;
    if (typeof second === 'string') {
      // registerMessages('zh', 'general', { title: '...' })
      if (third && typeof third === 'object' && !Array.isArray(third)) {
        mergeMessages(lang, second, third);
      }
      return;
    }
    // registerMessages('zh', { title: '...' })（无命名空间）
    if (second && typeof second === 'object' && !Array.isArray(second)) {
      mergeMessages(lang, undefined, second);
    }
    return;
  }

  if (!first || typeof first !== 'object' || Array.isArray(first)) return;

  // 形式 3：registerMessages({ lang, ns, dict })
  if (first.lang !== undefined) {
    const lang = normalizeLang(first.lang);
    if (!lang) return;
    const dict = first.dict ?? first.messages ?? first.table;
    if (dict && typeof dict === 'object') mergeMessages(lang, first.ns, dict);
    return;
  }

  // 形式 1：registerMessages({ zh: {...}, en: {...} })
  for (const lang of SUPPORTED_LANGS) {
    const dict = first[lang];
    if (dict && typeof dict === 'object' && !Array.isArray(dict)) {
      mergeMessages(lang, first.ns, dict);
    }
  }
}

/**
 * 翻译一个 key。
 *
 * 回退顺序：当前语言 → 调用方 fallback → 中文默认表 → key 本身。
 * 返回值永远是字符串，不出现 `undefined`。
 *
 * @param {string} key
 * @param {Record<string, string|number>} [params] `{name}` 插值参数
 * @param {string} [fallback] 当前语言缺失时的兜底文案
 * @returns {string}
 */
export function t(key, params, fallback) {
  if (typeof key !== 'string' || !key) return '';
  let value = lookup(currentLang, key);
  if (value === undefined && typeof fallback === 'string') value = fallback;
  if (value === undefined) value = lookup(DEFAULT_LANG, key);
  if (value === undefined) value = key;
  return interpolate(value, params);
}

/** @returns {'zh'|'en'} 当前语言 */
export function getLanguage() {
  return currentLang;
}

/** 短别名：与 getLanguage 等价 */
export const getLang = getLanguage;

/**
 * 切换语言并持久化到 `config.json.ui.uiLanguage`。
 *
 * 顺序（契约 C-I18N@1）：先切内存 + applyI18n + `<html lang>`，再 setUiPrefs。
 * 持久化失败返回 false，但保留本次 UI 语言（不回滚）。
 * 语言未变化时不写盘，直接返回 true。
 *
 * @param {'zh'|'en'} lang
 * @returns {Promise<boolean>}
 */
export async function setLanguage(lang) {
  if (!SUPPORTED_LANGS.includes(lang)) return false;

  if (lang === currentLang) {
    syncDocumentLang();
    return true;
  }

  currentLang = lang;
  syncDocumentLang();
  applyI18nToDocument();
  emitLanguageChanged(currentLang);

  const api = getBridgeApi();
  if (!api || typeof api.setUiPrefs !== 'function') return false;
  try {
    const ok = await api.setUiPrefs({ uiLanguage: lang });
    return ok === true;
  } catch (_) {
    return false;
  }
}

/** 短别名：与 setLanguage 等价 */
export const setLang = setLanguage;

/**
 * 初始化语言：读取 `bridge.getUiPrefs().uiLanguage`。
 *
 * 回退顺序：合法持久化值 → navigator.language（en 开头为 en，否则 zh）→ 默认 zh。
 * 同时同步 `<html lang>`、应用一次翻译，并仅在首次调用时安装
 * `window.focus` / `document.visibilitychange` 监听（聚焦时重读配置）。
 *
 * @returns {Promise<'zh'|'en'>}
 */
export async function initLanguage() {
  const persisted = await readPrefsLanguage();
  currentLang = persisted || detectNavigatorLang();

  syncDocumentLang();
  applyI18nToDocument();
  installLanguageWatchers();

  return currentLang;
}

/** 短别名：与 initLanguage 等价 */
export const initI18n = initLanguage;

/**
 * 订阅语言变化。
 * @param {(lang: 'zh'|'en') => void} callback
 * @returns {() => void} 取消订阅函数
 */
export function onLanguageChange(callback) {
  if (typeof callback !== 'function') return () => {};
  languageListeners.add(callback);
  return () => {
    languageListeners.delete(callback);
  };
}

/**
 * 应用 DOM 绑定：
 *   - `[data-i18n]`            → textContent
 *   - `[data-i18n-placeholder]`→ placeholder
 *   - `[data-i18n-title]`      → title
 *   - `[data-i18n-aria-label]` → aria-label
 *
 * 缺失 key 时保留元素原文本，不写入 key 或 `undefined`。
 * @param {ParentNode} [root] 默认 document；无 DOM 环境时为 no-op
 * @returns {void}
 */
export function applyI18n(root) {
  const scope = root || (typeof document !== 'undefined' ? document : null);
  if (!scope) return;

  const bindings = [
    { selector: '[data-i18n]', attribute: 'data-i18n', apply: (element, value) => { element.textContent = value; } },
    {
      selector: '[data-i18n-placeholder]',
      attribute: 'data-i18n-placeholder',
      apply: (element, value) => { element.placeholder = value; }
    },
    {
      selector: '[data-i18n-title]',
      attribute: 'data-i18n-title',
      apply: (element, value) => { element.title = value; }
    },
    {
      selector: '[data-i18n-aria-label]',
      attribute: 'data-i18n-aria-label',
      apply: (element, value) => writeAttribute(element, 'aria-label', value)
    }
  ];

  for (const binding of bindings) {
    for (const element of collectMatching(scope, binding.selector)) {
      const key = readAttribute(element, binding.attribute);
      if (typeof key !== 'string' || !key || !hasMessage(key)) continue;
      try {
        binding.apply(element, t(key));
      } catch (_) {
        /* 单个元素失败不影响其它绑定 */
      }
    }
  }
}

/**
 * 气泡前缀：中文全角冒号 `Moe：`；英文半角冒号 + 空格 `Moe: `。
 * @param {string} petName
 * @returns {string}
 */
export function getBubblePrefix(petName) {
  const name = String(petName === null || petName === undefined ? '' : petName).trim() || 'Moe';
  return currentLang === 'en' ? `${name}: ` : `${name}：`;
}

// 模块加载时合并内置 core 字典（幂等，重复导入不会重复追加）。
registerMessages(CORE_MESSAGES);

/** 默认导出：方便 `import i18n from './i18n/index.js'` 使用 */
const i18n = {
  registerMessages,
  t,
  getLanguage,
  getLang,
  setLanguage,
  setLang,
  initLanguage,
  initI18n,
  onLanguageChange,
  applyI18n,
  getBubblePrefix,
  SUPPORTED_LANGS,
  DEFAULT_LANG
};

export default i18n;