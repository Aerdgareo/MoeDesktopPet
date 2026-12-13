/**
 * settings/main.js —— 独立设置窗口页面壳（C-SETTINGS-PAGE@1）
 *
 * 职责：
 *  1. 绑定表头页签（通用 / 文字样式 / 番茄钟 / 大模型 / 对话与记忆 / 关于）切换，
 *     切换不重建窗口、不重置其它页签内容；
 *  2. 「通用」页签内联构建：复用 ui/settingsPanel.js 及 ui/*Panel.js 区块，经
 *     remoteAdapters.js 把区块对 modelLoader / rain / effects / instances 的调用
 *     转译为 C-WINDOW-BUS@1 命令与 PetState 快照读取；
 *  3. 「番茄钟」「大模型」「对话与记忆」页签：动态 import 对应模块并按 C-SETTINGS-PAGE@1 导出契约
 *     `createXxxTab(container, { bridge }) → { dispose() }` 挂载；模块缺失/加载失败时
 *     仅该页签显示「暂不可用」，不影响其它页签（R4.3）；
 *  4. 关闭窗口时对已创建页签调用 dispose()，清理订阅与定时器。
 *
 * 安全约束：本页不写任何密钥到 localStorage；LLM 页签的 Key 输入由 llmTab 负责。
 */

import { bridge } from '../bridge.js';
import {
  registerMessages,
  t,
  initI18n,
  setLang,
  getLang,
  onLanguageChange,
  applyI18n
} from '../i18n/index.js';
import {
  createRemoteAdapters,
  normalizePetState,
  normalizeRain,
  normalizeEffects
} from './remoteAdapters.js';
import { installGlobalErrorLogger } from '../ui/errorLog.js';

// 全局前端异常落盘（C-FRONTEND-LOG@1）：设置窗独立进程/页面，单独安装
installGlobalErrorLogger(bridge, 'settings');

/** 页签配置：动态页签声明模块路径与导出名（通用页签内联实现，无 module） */
const TAB_CONFIG = {
  general: { label: '通用' },
  // 文字样式页：原独立「文字样式」窗整合至此（懒加载 textStyleTab.js）
  appearance: { label: '文字样式', module: './textStyleTab.js', exportName: 'createTextStyleTab' },
  pomodoro: { label: '番茄钟', module: './pomodoroTab.js', exportName: 'createPomodoroTab' },
  llm: { label: '大模型', module: './llmTab.js', exportName: 'createLlmTab' },
  // 对话与记忆页：模块由 T8 交付；此处仅按 C-MEMORY-PAGE@1 契约挂载，
  // 模块缺失/加载失败时由 mountLazyTab 统一显示「暂不可用」降级。
  memory: { label: '对话与记忆', module: './memoryTab.js', exportName: 'createMemoryTab' },
  // 关于页：应用版本 / 作者 GitHub / 检查更新 / 许可（懒加载 aboutTab.js）
  about: { label: '关于', module: './aboutTab.js', exportName: 'createAboutTab' }
};

/* ============================================================
 * 设置窗 i18n（C-I18N@1）：注册 settings.* 键
 *  - 静态文案走 settings.html 的 data-i18n / data-i18n-title 等；
 *  - 动态文案（失败提示/未就绪条/降级提示/版本前缀）由本文件按当前语言渲染；
 *  - 语言真源始终是 config.json.ui.uiLanguage（经 i18n 的 getUiPrefs/setUiPrefs）。
 * ============================================================ */

const SETTINGS_MESSAGES = {
  zh: {
    'settings.windowTitle': 'MoeDesktopPet · 设置',
    'settings.brandTitle': 'MoeDesktopPet 设置',
    'settings.versionTitle': '应用版本',
    'settings.navLabel': '设置分类',
    'settings.nav.general': '通用',
    'settings.nav.appearance': '文字样式',
    'settings.nav.pomodoro': '番茄钟',
    'settings.nav.llm': '大模型',
    'settings.nav.memory': '对话与记忆',
    'settings.nav.about': '关于',
    'settings.theme.groupLabel': '主题切换',
    'settings.theme.dark': '暗色',
    'settings.theme.beige': '米色',
    'settings.theme.darkTitle': '暗色主题',
    'settings.theme.beigeTitle': '米色主题',
    'settings.theme.saveFailed': '主题保存失败（仅本次生效）',
    'settings.language.groupLabel': '语言切换',
    'settings.language.zhTitle': '中文',
    'settings.language.enTitle': 'English',
    'settings.language.saveFailed': '语言已切换，但保存失败（仅本次生效）',
    'settings.startupHint.label': '不再显示启动提示',
    'settings.startupHint.saveFailed': '启动提示偏好保存失败，请稍后重试',
    'settings.doubleClick.label': '双击角色打开聊天输入框',
    'settings.doubleClick.saveFailed': '双击打开开关保存失败，请稍后重试',
    'settings.showSettingsFab.label': '常驻显示设置按钮',
    'settings.showSettingsFab.saveFailed': '设置按钮开关保存失败，请稍后重试',
    'settings.tabUnavailable': '（该页签暂不可用）',
    'settings.readyBanner': '桌宠未就绪，控制暂不可用',
    'settings.statusUnready': '桌宠未就绪'
  },
  en: {
    'settings.windowTitle': 'MoeDesktopPet · Settings',
    'settings.brandTitle': 'MoeDesktopPet Settings',
    'settings.versionTitle': 'App version',
    'settings.navLabel': 'Settings sections',
    'settings.nav.general': 'General',
    'settings.nav.appearance': 'Text Style',
    'settings.nav.pomodoro': 'Pomodoro',
    'settings.nav.llm': 'LLM',
    'settings.nav.memory': 'Chat & Memory',
    'settings.nav.about': 'About',
    'settings.theme.groupLabel': 'Theme',
    'settings.theme.dark': 'Dark',
    'settings.theme.beige': 'Beige',
    'settings.theme.darkTitle': 'Dark theme',
    'settings.theme.beigeTitle': 'Beige theme',
    'settings.theme.saveFailed': 'Theme not saved (applies this time only)',
    'settings.language.groupLabel': 'Language',
    'settings.language.zhTitle': '中文',
    'settings.language.enTitle': 'English',
    'settings.language.saveFailed': 'Language switched, but saving failed (applies this time only)',
    'settings.startupHint.label': "Don't show startup tip again",
    'settings.startupHint.saveFailed': 'Failed to save startup tip preference, please retry',
    'settings.doubleClick.label': 'Open chat input on double-click',
    'settings.doubleClick.saveFailed': 'Failed to save double-click preference, please retry',
    'settings.showSettingsFab.label': 'Always show settings button',
    'settings.showSettingsFab.saveFailed': 'Failed to save settings button preference, please retry',
    'settings.tabUnavailable': '(This tab is unavailable)',
    'settings.readyBanner': 'Pet is not ready; controls are disabled',
    'settings.statusUnready': 'Pet not ready'
  }
};

registerMessages(SETTINGS_MESSAGES);

/** 版本号读取失败时的回退值（C-APP-INFO@1） */
const FALLBACK_APP_VERSION = '1.1.0';
/** 支持的语言白名单（与 i18n/SUPPORTED_LANGS 一致） */
const LANGUAGE_CHOICES = ['zh', 'en'];
/** 当前已加载的版本号（用于语言切换时重绘前缀） */
let currentAppVersion = FALLBACK_APP_VERSION;

/** 已挂载页签记录：key → { ctrl, promise }（保证每个页签模块只创建一次） */
const mountedTabs = new Map();

/** 当前激活页签 key */
let activeTabKey = null;

/* ============================================================
 * 主题（C-THEME@1.3 / 1.4 / 1.6）
 *  - 初始读取后端主题（bridge.getTheme，缺失/失败回退 dark，不写盘）；
 *  - 切换时先本地即时应用，再 bridge.setTheme 持久化；返回 false 仅提示不回滚；
 *  - 主题仅作用于设置窗口（documentElement[data-theme]），主窗口不参与。
 * ============================================================ */

/** 合法主题白名单（区分大小写） */
const THEME_CHOICES = new Set(['dark', 'beige']);

/** 当前已应用主题（用于避免重复点击与失败提示判断） */
let currentTheme = 'dark';

/** 各提示条的自动隐藏计时器（node → timer） */
const hintTimers = new Map();
/** 提示条当前文案 key（node → i18n key），语言切换时按新语言重绘 */
const hintKeys = new Map();

/**
 * 在指定提示节点显示一条 i18n 文案，3s 后自动隐藏。
 * @param {Element|null} node 提示节点
 * @param {string} key i18n 键
 */
function showHint(node, key) {
  if (!node) return;
  node.textContent = t(key);
  node.hidden = false;
  hintKeys.set(node, key);
  const timer = hintTimers.get(node);
  if (timer) clearTimeout(timer);
  hintTimers.set(node, setTimeout(() => {
    node.hidden = true;
    node.textContent = '';
    hintTimers.delete(node);
    hintKeys.delete(node);
  }, 3000));
}

/**
 * 把主题应用到 DOM：设置 data-theme、colorScheme，并同步按钮高亮/aria-pressed。
 * @param {string} theme 期望主题（非法值回退 dark）
 * @returns {'dark'|'beige'} 实际应用的主题
 */
function applyThemeToDom(theme) {
  const t = THEME_CHOICES.has(theme) ? theme : 'dark';
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t === 'beige' ? 'light' : 'dark';

  const btns = document.querySelectorAll('[data-role="theme-toggle"][data-theme-choice]');
  Array.prototype.forEach.call(btns, (btn) => {
    const on = btn.dataset.themeChoice === t;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  currentTheme = t;
  return t;
}

/** 在 header hint 显示「主题保存失败（仅本次生效）」，3s 后自动恢复 */
function showThemeSaveError() {
  showHint(document.querySelector('[data-role="theme-hint"]'), 'settings.theme.saveFailed');
}

/**
 * 初始化主题：读取后端主题并应用。缺失/失败一律回退 dark，且不向 config.json 写默认值。
 * @returns {Promise<void>}
 */
async function initTheme() {
  let theme = 'dark';
  try {
    if (bridge && typeof bridge.getTheme === 'function') {
      const value = await bridge.getTheme();
      if (THEME_CHOICES.has(value)) theme = value;
    }
  } catch (err) {
    console.warn('[settings] 读取主题失败，回退 dark:', err && err.message ? err.message : err);
    theme = 'dark';
  }
  applyThemeToDom(theme);
}

/**
 * 切换主题：先本地即时生效，再持久化；持久化失败仅提示、不回滚视觉。
 * @param {string} theme 'dark' | 'beige'
 * @returns {Promise<void>}
 */
async function selectTheme(theme) {
  if (!THEME_CHOICES.has(theme)) return;

  // 1) 立即应用（AC5.1 当次渲染内生效）
  applyThemeToDom(theme);

  // 2) 持久化：缺失方法或返回 false 均视为保存失败（AC5.4）
  let saved = false;
  try {
    if (bridge && typeof bridge.setTheme === 'function') {
      saved = await bridge.setTheme(theme);
    }
  } catch (err) {
    console.warn('[settings] 写入主题失败:', err && err.message ? err.message : err);
    saved = false;
  }
  if (saved === false) showThemeSaveError();
}

/** 绑定主题切换按钮点击事件 */
function bindThemeToggles() {
  const btns = document.querySelectorAll('[data-role="theme-toggle"][data-theme-choice]');
  Array.prototype.forEach.call(btns, (btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.themeChoice;
      if (!THEME_CHOICES.has(choice)) return;
      if (choice === currentTheme) return; // 已处于该主题，无需重复写盘
      selectTheme(choice);
    });
  });
}

/* ============================================================
 * 语言切换（C-I18N@1）
 *  - 先本地即时应用（applyI18n + 按钮高亮），再经 i18n.setLang 持久化；
 *  - 持久化失败仅提示、不回滚视觉；
 *  - 语言变化后重绘动态文案（版本前缀/失败提示/未就绪条/降级提示）。
 * ============================================================ */

/**
 * 把当前语言同步到按钮高亮与 `<html lang>`。
 * @param {string} lang 'zh' | 'en'
 * @returns {'zh'|'en'} 实际应用语言
 */
function applyLanguageToDom(lang) {
  const l = LANGUAGE_CHOICES.indexOf(lang) !== -1 ? lang : 'zh';
  const btns = document.querySelectorAll('[data-language-choice]');
  Array.prototype.forEach.call(btns, (btn) => {
    const on = btn.dataset.languageChoice === l;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  if (document.documentElement) document.documentElement.lang = l;
  return l;
}

/**
 * 切换语言：本地立即生效 + 持久化；失败仅提示不回滚。
 * @param {string} lang
 * @returns {Promise<void>}
 */
async function selectLanguage(lang) {
  if (LANGUAGE_CHOICES.indexOf(lang) === -1) return;
  if (lang === getLang()) {
    applyLanguageToDom(lang);
    return;
  }

  applyLanguageToDom(lang);
  let saved = false;
  try {
    saved = await setLang(lang);
  } catch (err) {
    console.warn('[settings] 写入语言偏好失败:', err && err.message ? err.message : err);
    saved = false;
  }
  if (saved === false) {
    showHint(document.querySelector('[data-role="language-hint"]'), 'settings.language.saveFailed');
  }
}

/** 绑定语言切换按钮 */
function bindLanguageToggles() {
  const btns = document.querySelectorAll('[data-language-choice]');
  Array.prototype.forEach.call(btns, (btn) => {
    btn.addEventListener('click', () => selectLanguage(btn.dataset.languageChoice));
  });
}

/**
 * 初始化语言：读取配置后首次应用翻译，并高亮当前语言。
 * @returns {Promise<void>}
 */
async function initLanguageUi() {
  let lang = 'zh';
  try {
    lang = await initI18n();
  } catch (err) {
    console.warn('[settings] 初始化语言失败，回退中文:', err && err.message ? err.message : err);
    lang = 'zh';
  }
  applyLanguageToDom(lang);
  applyI18n(document);
}

/** 版本号文本重绘（语言切换时前缀可能变化） */
function renderAppVersion() {
  const node = document.querySelector('[data-role="app-version"]');
  if (!node) return;
  const prefix = t('settings.versionPrefix', undefined, 'v');
  node.textContent = `${prefix}${currentAppVersion}`;
}

/**
 * 读取真实应用版本并回填；缺失/失败回退 1.1.0（不硬编码 1.0）。
 * @returns {Promise<void>}
 */
async function initAppVersion() {
  let version = FALLBACK_APP_VERSION;
  try {
    if (bridge && typeof bridge.getAppVersion === 'function') {
      const value = await bridge.getAppVersion();
      if (typeof value === 'string' && value.trim()) version = value.trim();
    }
  } catch (err) {
    console.warn('[settings] 读取应用版本失败，回退 1.1.0:', err && err.message ? err.message : err);
  }
  currentAppVersion = String(version).replace(/^v/i, '') || FALLBACK_APP_VERSION;
  renderAppVersion();
}

/**
 * 初始化「不再显示启动提示」开关：读取 ui prefs，变更时写回。
 * 外壳不支持 ui prefs 时禁用控件（不报错）。
 * @returns {Promise<void>}
 */
async function initStartupHintToggle() {
  const input = document.querySelector('[data-role="startup-hint-toggle"]');
  if (!input) return;

  const canPrefs = !!bridge
    && typeof bridge.getUiPrefs === 'function'
    && typeof bridge.setUiPrefs === 'function';
  if (!canPrefs) {
    input.disabled = true;
    return;
  }

  try {
    const prefs = await bridge.getUiPrefs();
    input.checked = !!(prefs && prefs.chatStartupHintDismissed === true);
  } catch (err) {
    console.warn('[settings] 读取 UI 偏好失败，启动提示开关保持默认:', err && err.message ? err.message : err);
    input.checked = false;
  }

  input.addEventListener('change', async () => {
    const next = input.checked === true;
    let saved = false;
    try {
      saved = await bridge.setUiPrefs({ chatStartupHintDismissed: next });
    } catch (err) {
      console.warn('[settings] 保存启动提示偏好失败:', err && err.message ? err.message : err);
      saved = false;
    }
    if (saved === false) {
      // 保存失败回退控件视觉，并提示（不回滚其它状态）
      input.checked = !next;
      showHint(document.querySelector('[data-role="ui-pref-hint"]'), 'settings.startupHint.saveFailed');
    }
  });
}

/**
 * 初始化「双击角色打开聊天输入框」开关（C-UI-PREFS@2 / C-SETTINGS-NAV@1）。
 *  - 读取 getUiPrefs().chatOpenOnDoubleClick，缺失/非法一律按默认 true 呈现；
 *  - 变更调用 setUiPrefs({ chatOpenOnDoubleClick })；
 *  - 保存失败回滚视觉并复用 showHint 提示；
 *  - 外壳不支持 ui prefs 时禁用控件（不报错）。
 * @returns {Promise<void>}
 */
async function initDoubleClickToggle() {
  const input = document.querySelector('[data-role="chat-double-click-toggle"]');
  if (!input) return;

  const canPrefs = !!bridge
    && typeof bridge.getUiPrefs === 'function'
    && typeof bridge.setUiPrefs === 'function';
  if (!canPrefs) {
    input.disabled = true;
    return;
  }

  try {
    const prefs = await bridge.getUiPrefs();
    // 仅显式 false 关闭；缺失/非法保持默认 true（C-UI-PREFS@2 归一化）
    input.checked = !(prefs && prefs.chatOpenOnDoubleClick === false);
  } catch (err) {
    console.warn('[settings] 读取 UI 偏好失败，双击开关保持默认:', err && err.message ? err.message : err);
    input.checked = true;
  }

  input.addEventListener('change', async () => {
    const next = input.checked === true;
    let saved = false;
    try {
      saved = await bridge.setUiPrefs({ chatOpenOnDoubleClick: next });
    } catch (err) {
      console.warn('[settings] 保存双击开关偏好失败:', err && err.message ? err.message : err);
      saved = false;
    }
    if (saved === false) {
      // 保存失败回退控件视觉，避免界面与落盘状态不一致
      input.checked = !next;
      showHint(document.querySelector('[data-role="double-click-hint"]'), 'settings.doubleClick.saveFailed');
    }
  });
}

/**
 * 确保页脚存在「常驻显示设置按钮」开关节点；缺失时按既有页脚结构动态创建。
 * 本任务仅允许修改 JS，故不改 settings.html，节点在运行时按既有样式类补齐。
 * @returns {HTMLInputElement|null} 非 DOM 环境 / 无页脚 → null
 */
function ensureShowSettingsFabToggleDom() {
  if (typeof document === 'undefined') return null;

  let input = document.querySelector('[data-role="settings-fab-toggle"]');
  if (input) return input;

  const footer = document.querySelector('.settings-footer');
  if (!footer) return null;

  const label = document.createElement('label');
  label.className = 'settings-footer__item';
  label.setAttribute('data-role', 'settings-fab-label');

  input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('data-role', 'settings-fab-toggle');

  const text = document.createElement('span');
  text.setAttribute('data-i18n', 'settings.showSettingsFab.label');
  text.textContent = t('settings.showSettingsFab.label');

  label.appendChild(input);
  label.appendChild(text);
  footer.appendChild(label);

  const hint = document.createElement('span');
  hint.className = 'settings-footer__hint';
  hint.setAttribute('data-role', 'settings-fab-hint');
  hint.hidden = true;
  footer.appendChild(hint);

  return input;
}

/**
 * 通知主窗即时刷新齿轮 FAB 显隐（C-WINDOW-BUS 设置命令）。
 * 无 sendSettingsCommand 能力时静默：持久化已由 setUiPrefs 完成，重启后仍按偏好显示。
 * @param {boolean} visible
 */
function notifySettingsFabVisibility(visible) {
  if (!bridge || typeof bridge.sendSettingsCommand !== 'function') return;
  try {
    Promise.resolve(bridge.sendSettingsCommand('set-show-settings-fab', { visible: visible === true }))
      .catch((err) => {
        console.warn('[settings] 通知主窗刷新设置按钮失败:', err && err.message ? err.message : err);
      });
  } catch (err) {
    console.warn('[settings] 通知主窗刷新设置按钮失败:', err && err.message ? err.message : err);
  }
}

/**
 * 初始化「常驻显示设置按钮」开关（ui.showSettingsFab）。
 *  - 读取 getUiPrefs().showSettingsFab，仅显式 true 显示，缺失/非法/失败均按默认 false（默认隐藏）；
 *  - 变更调用 setUiPrefs({ showSettingsFab }) 持久化，成功后通知主窗即时显隐；
 *  - 保存失败回滚控件视觉并提示；
 *  - 外壳不支持 ui prefs 时禁用控件（不报错）。
 * @returns {Promise<void>}
 */
async function initShowSettingsFabToggle() {
  const input = ensureShowSettingsFabToggleDom();
  if (!input) return;

  const canPrefs = !!bridge
    && typeof bridge.getUiPrefs === 'function'
    && typeof bridge.setUiPrefs === 'function';
  if (!canPrefs) {
    input.disabled = true;
    return;
  }

  try {
    const prefs = await bridge.getUiPrefs();
    // 仅显式 true 显示齿轮；缺失/非法默认 false（默认隐藏）
    input.checked = !!(prefs && prefs.showSettingsFab === true);
  } catch (err) {
    console.warn('[settings] 读取 UI 偏好失败，设置按钮开关保持默认:', err && err.message ? err.message : err);
    input.checked = false;
  }

  input.addEventListener('change', async () => {
    const next = input.checked === true;
    let saved = false;
    try {
      saved = await bridge.setUiPrefs({ showSettingsFab: next });
    } catch (err) {
      console.warn('[settings] 保存设置按钮开关偏好失败:', err && err.message ? err.message : err);
      saved = false;
    }
    if (saved === false) {
      // 保存失败回滚视觉，避免界面与落盘状态不一致
      input.checked = !next;
      showHint(document.querySelector('[data-role="settings-fab-hint"]'), 'settings.showSettingsFab.saveFailed');
      return;
    }
    // 持久化成功 → 即时通知主窗刷新 FAB 显隐（秒级生效）
    notifySettingsFabVisibility(next);
  });
}

/** 语言变化后重绘非 data-i18n 的动态文案（提示/版本/降级/未就绪条） */
function refreshLocalizedChrome() {
  hintKeys.forEach((key, node) => {
    if (!node.hidden) node.textContent = t(key);
  });
  renderAppVersion();

  Array.prototype.forEach.call(document.querySelectorAll('.settings-panel__unavailable'), (tip) => {
    tip.textContent = t('settings.tabUnavailable');
  });
  Array.prototype.forEach.call(document.querySelectorAll('.settings-ready-banner'), (banner) => {
    if (!banner.hidden) banner.textContent = t('settings.readyBanner');
  });
}

/** 取根容器（缺失则视为页面结构异常） */
function getAppRoot() {
  return document.getElementById('settings-app');
}

/** 取全部页签按钮：左侧竖导航中的 [data-tab]（C-LAYOUT@1.1） */
function getTabButtons() {
  return Array.prototype.slice.call(document.querySelectorAll('.settings-sidebar [data-tab]'));
}

/** 取某页签对应的 section 容器 */
function getTabSection(key) {
  return document.querySelector(`[data-tab-panel="${key}"]`);
}

/** 在页签容器内展示「暂不可用」降级提示（R4.3） */
function showUnavailable(section) {
  if (!section) return;
  section.textContent = '';
  const tip = document.createElement('div');
  tip.className = 'settings-panel__unavailable';
  tip.textContent = t('settings.tabUnavailable');
  section.appendChild(tip);
}

/**
 * 切换页签：更新按钮高亮与 section 显隐，并确保目标页签已挂载。
 * @param {string} key
 */
function setActiveTab(key) {
  if (!Object.prototype.hasOwnProperty.call(TAB_CONFIG, key)) return;
  activeTabKey = key;

  getTabButtons().forEach((btn) => {
    const on = btn.dataset.tab === key;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  Array.prototype.forEach.call(document.querySelectorAll('[data-tab-panel]'), (section) => {
    if (section.dataset.tabPanel === key) section.removeAttribute('hidden');
    else section.setAttribute('hidden', '');
  });

  ensureMounted(key);
}

/**
 * 确保某页签已挂载（首次访问时创建；后续仅复用，不重建以保留已填内容）。
 * @param {string} key
 * @returns {Promise<object|null>}
 */
function ensureMounted(key) {
  if (mountedTabs.has(key)) return mountedTabs.get(key).promise;
  const section = getTabSection(key);
  if (!section) return Promise.resolve(null);

  const entry = { ctrl: null, promise: null };
  mountedTabs.set(key, entry);

  const mounting = key === 'general'
    ? mountGeneralTab(section)
    : mountLazyTab(key, section);

  entry.promise = mounting
    .then((ctrl) => {
      entry.ctrl = ctrl;
      return ctrl;
    })
    .catch((err) => {
      console.warn(`[settings] 挂载页签「${key}」失败，已降级:`, err && err.message ? err.message : err);
      showUnavailable(section);
      return null;
    });
  return entry.promise;
}

/**
 * 动态挂载一个页签模块（番茄钟 / 大模型）。
 * 模块导出契约：`createXxxTab(container, { bridge }) → { dispose() }`。
 *
 * @param {string} key
 * @param {HTMLElement} section
 * @returns {Promise<{dispose:Function}|null>}
 */
async function mountLazyTab(key, section) {
  const conf = TAB_CONFIG[key];
  if (!conf || !conf.module) {
    showUnavailable(section);
    return null;
  }

  let mod = null;
  try {
    mod = await import(conf.module);
  } catch (err) {
    console.warn(`[settings] 动态加载「${key}」页签模块失败，已降级:`, err && err.message ? err.message : err);
    showUnavailable(section);
    return null;
  }

  const factory = mod && (typeof mod[conf.exportName] === 'function' ? mod[conf.exportName] : mod.default);
  if (typeof factory !== 'function') {
    console.warn(`[settings] 「${key}」页签缺少 ${conf.exportName} 导出，已降级`);
    showUnavailable(section);
    return null;
  }

  let ctrl = null;
  try {
    ctrl = factory(section, { bridge });
  } catch (err) {
    console.warn(`[settings] 创建「${key}」页签失败，已降级:`, err && err.message ? err.message : err);
    showUnavailable(section);
    return null;
  }

  // 统一为 { dispose() }：模块返回非法时尽量兜底（若含 destroy 则转发）
  if (ctrl && typeof ctrl.dispose === 'function') return ctrl;
  return {
    dispose() {
      if (ctrl && typeof ctrl.destroy === 'function') {
        try { ctrl.destroy(); } catch (_) { /* 忽略销毁异常 */ }
      }
    }
  };
}

/**
 * 内联构建「通用」页签：复用 settingsPanel + remote 适配器。
 *
 * @param {HTMLElement} section
 * @returns {Promise<{dispose:Function}>}
 */
async function mountGeneralTab(section) {
  // 动态 import settingsPanel：模块加载失败仅关闭通用页签，不拖垮整页（R4.3）
  let createSettingsPanel = null;
  try {
    const mod = await import('../ui/settingsPanel.js');
    createSettingsPanel = mod && (mod.createSettingsPanel || mod.default);
  } catch (err) {
    console.warn('[settings] 加载设置面板模块失败，通用页签降级:', err && err.message ? err.message : err);
    showUnavailable(section);
    return { dispose() { /* 无内容 */ } };
  }
  if (typeof createSettingsPanel !== 'function') {
    showUnavailable(section);
    return { dispose() { /* 无内容 */ } };
  }

  // 远程适配器：桥缺失时内部全部安全降级
  const adapters = createRemoteAdapters({ bridge });

  // 首次读取快照（后端未就绪时为 null → ready=false，页面禁用控制）
  const initialState = normalizePetState(await safeGetPetState());
  adapters.updateState(initialState);

  const panel = createSettingsPanel({
    // —— 普通网页嵌入模式：不挂 body、不建悬浮齿轮、不启用拖拽 ——
    embedded: true,
    modelLoader: adapters.modelLoader,
    bridge: adapters.bridge,
    models: initialState.models,
    currentModelUrl: initialState.currentModelUrl,
    scalePercent: initialState.scalePercent,
    penetrateSupported: initialState.penetrateSupported,
    instances: initialState.instances,
    instanceLimit: initialState.instanceLimit,
    rain: adapters.rain,
    effects: adapters.effects,

    // —— 控件回调 → C-WINDOW-BUS@1 命令 ——
    // instanceId：「显示模型」里选中的实例 id（第三参，可能为空）
    // → 让主窗口只替换该实例的模型，避免固定改动第一个实例
    onSwitchModel(url, _model, instanceId) {
      const payload = { url: String(url) };
      if (instanceId) payload.instanceId = String(instanceId);
      adapters.send('switch-model', payload);
    },
    onImportModel() {
      adapters.send('import-model', {});
    },
    onDeleteModel(model) {
      adapters.send('delete-model', { model: model || {} });
    },
    async onRefreshModels() {
      const pickUrls = () => (adapters.getState().models || []).map((m) => (m && m.url) || '').join('\n');
      const before = pickUrls();
      adapters.send('refresh-models', {});
      // 总线是 fire-and-forget：轮询快照直到模型清单变化（最长 3s，内容未变也正常返回）
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (pickUrls() !== before) break;
      }
      return true;
    },
    onQuit() {
      adapters.send('quit', {});
    },
    onInteractiveModeChange(auto) {
      adapters.send('set-interactive', { auto: !!auto });
    },
    onAlwaysOnTopChange(value) {
      adapters.send('set-always-on-top', { value: !!value });
    },
    onScaleChange() {
      /* 缩放命令已由 adapters.modelLoader.setScalePercent 下发，此处不重复 */
    },
    onAddInstance(url) {
      adapters.send('add-instance', { url: String(url) });
    },
    onRemoveInstance(id) {
      adapters.send('remove-instance', { id: String(id) });
    },
    onSelectInstance(id) {
      adapters.send('select-instance', { id: String(id) });
    },
    onRainChange() {
      /* 雨效写入命令已由 adapters.rain.setRain* 下发，此处不重复 */
    },
    onEffectsChange() {
      /* 特效写入命令已由 adapters.effects.setEffects* 下发，此处不重复 */
    },
    onImportRootChanged() {
      // 导入根目录变化后模型清单可能改变：请求主窗口刷新并重报快照
      adapters.send('refresh-models', {});
    }
  });

  // 提示条（桌宠未就绪时展示）+ 面板挂载
  const banner = document.createElement('div');
  banner.className = 'settings-ready-banner';
  banner.hidden = true;
  section.appendChild(banner);
  section.appendChild(panel.element);

  // 应用一次初始状态（含 ready 态）
  applyStateToPanel(section, banner, panel, adapters, initialState);

  // 订阅主窗口状态快照变化（最终一致回显）
  let unsubscribe = () => {};
  if (typeof bridge.onPetStateChanged === 'function') {
    try {
      unsubscribe = bridge.onPetStateChanged((state) => {
        applyStateToPanel(section, banner, panel, adapters, state || {});
      });
    } catch (err) {
      console.warn('[settings] 订阅 PetState 变化失败:', err && err.message ? err.message : err);
    }
  }

  // 兜底：若订阅不可用，定时轮询拉取一次最新快照（低频，避免频繁 IPC）
  const fallbackTimer = typeof bridge.onPetStateChanged === 'function'
    ? 0
    : setInterval(() => {
      safeGetPetState().then((state) => {
        if (state) applyStateToPanel(section, banner, panel, adapters, state);
      });
    }, 2000);

  return {
    dispose() {
      if (fallbackTimer) clearInterval(fallbackTimer);
      try { unsubscribe(); } catch (_) { /* 忽略取消订阅异常 */ }
      try { panel.destroy(); } catch (_) { /* 忽略销毁异常 */ }
    }
  };
}

/** 安全读取 PetState：任何异常/不支持均返回 null（页面据此展示未就绪态） */
async function safeGetPetState() {
  if (typeof bridge.getPetState !== 'function') return null;
  try {
    const state = await bridge.getPetState();
    return state && typeof state === 'object' ? state : null;
  } catch (err) {
    console.warn('[settings] 读取 PetState 失败:', err && err.message ? err.message : err);
    return null;
  }
}

/**
 * 把 PetState 快照回显到设置面板（各 setter 独立 try/catch，单点失败不影响其余）。
 *
 * @param {HTMLElement} section 通用页签容器
 * @param {HTMLElement} banner 未就绪提示条
 * @param {object} panel settingsPanel 返回的控制对象
 * @param {object} adapters remote 适配器（同步 rain/effects 镜像）
 * @param {object} rawState 原始 PetState
 */
function applyStateToPanel(section, banner, panel, adapters, rawState) {
  const state = adapters.updateState(rawState);
  const ready = state.ready !== false;

  // 未就绪提示与整块禁用
  try {
    banner.hidden = ready;
    if (!ready) banner.textContent = t('settings.readyBanner');
    panel.element.dataset.ready = ready ? '1' : '0';
  } catch (_) {
    /* 忽略 */
  }

  const safe = (fn) => {
    try { fn(); } catch (err) {
      console.warn('[settings] 同步状态到面板失败:', err && err.message ? err.message : err);
    }
  };

  safe(() => panel.setModels(state.models, state.currentModelUrl));
  safe(() => panel.setCurrentModel(state.currentModelUrl, state.currentModelName, state.currentKind));
  safe(() => panel.setScaleValue(state.scalePercent));
  safe(() => panel.setAlwaysOnTopChecked(state.alwaysOnTop));
  safe(() => panel.setPenetrateChecked(state.interactiveAuto));
  safe(() => panel.setInstances(state.instances, state.activeInstanceId));
  safe(() => panel.setInstanceLimit(state.instanceLimit));
  safe(() => panel.setRainConfig(normalizeRain(state.rain)));
  safe(() => panel.setEffectsConfig(normalizeEffects(state.effects)));
  // 状态行最后设置，避免被 setCurrentModel 的提示覆盖
  safe(() => panel.setStatus(ready ? (state.status || '') : t('settings.statusUnready')));
}

/** 关闭窗口前统一释放所有页签资源 */
function disposeAll() {
  mountedTabs.forEach((entry) => {
    const ctrl = entry && entry.ctrl;
    if (!ctrl) return;
    try {
      if (typeof ctrl.dispose === 'function') ctrl.dispose();
      else if (typeof ctrl.destroy === 'function') ctrl.destroy();
    } catch (err) {
      console.warn('[settings] 释放页签资源失败:', err && err.message ? err.message : err);
    }
  });
  mountedTabs.clear();
}

/** 引导：先初始化主题，再绑定页签点击、默认激活通用页签、注册卸载清理 */
async function bootstrap() {
  if (!getAppRoot()) {
    console.warn('[settings] 缺少 #settings-app 根容器，设置页无法初始化');
    return;
  }

  // 主题初始化须在绑定页签前完成（C-THEME@1.6）
  await initTheme();
  bindThemeToggles();

  // 语言初始化：先应用当前语言，再绑定切换入口（保证首帧文案正确）
  await initLanguageUi();
  bindLanguageToggles();
  // 语言变化：重绘静态绑定 + 动态文案（版本/提示/未就绪条）
  onLanguageChange((lang) => {
    applyLanguageToDom(lang);
    applyI18n(document);
    refreshLocalizedChrome();
  });

  // 真实版本号（bridge.getAppVersion 优先，失败回退 1.1.0）
  await initAppVersion();
  // 启动提示开关（读/写 ui prefs.chatStartupHintDismissed）
  await initStartupHintToggle();
  // 双击打开聊天输入框开关（读/写 ui prefs.chatOpenOnDoubleClick，默认 true）
  await initDoubleClickToggle();
  // 常驻显示设置按钮开关（读/写 ui prefs.showSettingsFab，默认 false；变更即时联动主窗 FAB）
  await initShowSettingsFabToggle();

  getTabButtons().forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  window.addEventListener('beforeunload', disposeAll);

  // 默认打开「通用」页签
  setActiveTab('general');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}