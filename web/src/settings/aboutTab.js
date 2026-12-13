/**
 * settings/aboutTab.js —— 设置窗「关于」页
 *
 * 由 settings/main.js 懒加载：`createAboutTab(container, { bridge }) → { dispose() }`。
 * 本页从原「文字样式」页的关于区拆出，独立为导航大标签，展示：
 *   - 应用版本（优先 deps.appVersion / bridge.getAppVersion()，失败回退 2.0.0）；
 *   - 作者 GitHub（外链）；
 *   - 检查更新（C-UPDATE-CHECK@1，update / latest / error 三态）与「打开发布页」；
 *   - 许可简述（GPL-3.0-or-later，第三方组件见 THIRD-PARTY-NOTICES）。
 *
 * 契约：C-APP-INFO@1、C-UPDATE-CHECK@1、C-EXTERNAL-LINK@1、C-BRIDGE@3、C-I18N@1。
 *
 * 安全/降级：不读 Key、不写独立配置；bridge 方法缺失或异常一律安全降级，不抛错。
 * 样式复用 settings.css 既有的 `tsa-*` 类（与文字样式页同卡片/按钮/状态样式），不新增样式表。
 */

import { registerMessages, t, getLanguage, onLanguageChange } from '../i18n/index.js';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 作者仓库地址（外链白名单：https://github.com/ 前缀） */
const AUTHOR_URL = 'https://github.com/Aerdgareo/MoeDesktopPet';
/** 最新发布页地址 */
const RELEASE_URL = 'https://github.com/Aerdgareo/MoeDesktopPet/releases/latest';

/** 版本读取失败/不可用时的回退值 */
const FALLBACK_APP_VERSION = '2.0.0';

/** 本页 i18n 消息（key 前缀 about.） */
const MESSAGES = {
  zh: {
    'about.title': '关于',
    'about.versionLine': 'MoeDesktopPet v{version}',
    'about.description': '开源自托管的桌面宠物，代码托管在 GitHub。',
    'about.authorGitHub': '作者 GitHub',
    'about.checkUpdate': '检查更新',
    'about.checking': '检查中…',
    'about.updateAvailable': '有新版本 v{version}',
    'about.latest': '已是最新',
    'about.error': '网络失败',
    'about.openRelease': '打开发布页',
    'about.licenseTitle': '许可',
    'about.licenseDesc': '本项目以 GPL-3.0-or-later（GNU General Public License v3.0 or later）授权；第三方组件许可见 THIRD-PARTY-NOTICES。',
    'about.linkOpened': '已在浏览器打开',
    'about.linkFailed': '无法打开浏览器链接'
  },
  en: {
    'about.title': 'About',
    'about.versionLine': 'MoeDesktopPet v{version}',
    'about.description': 'An open-source, self-hosted desktop pet; the code is hosted on GitHub.',
    'about.authorGitHub': "Author's GitHub",
    'about.checkUpdate': 'Check for updates',
    'about.checking': 'Checking…',
    'about.updateAvailable': 'New version available v{version}',
    'about.latest': 'Up to date',
    'about.error': 'Network failed',
    'about.openRelease': 'Open releases',
    'about.licenseTitle': 'License',
    'about.licenseDesc': 'This project is licensed under GPL-3.0-or-later (GNU General Public License v3.0 or later); see THIRD-PARTY-NOTICES for third-party component licenses.',
    'about.linkOpened': 'Opened in browser',
    'about.linkFailed': 'Failed to open browser link'
  }
};

registerMessages(MESSAGES);

/* ==========================================================================
 * 工具
 * ========================================================================== */

/**
 * 归一应用版本：去掉前导 v，非字符串/空串返回 null。
 * @param {*} value
 * @returns {string|null}
 */
function normalizeVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^v/i, '');
  return trimmed || null;
}

/* ==========================================================================
 * 工厂
 * ========================================================================== */

/**
 * 创建「关于」页控制器。
 *
 * @param {HTMLElement} container 关于页 section 容器（settings-panel）
 * @param {object} [deps]
 * @param {object} [deps.bridge] 统一桥
 * @param {string} [deps.appVersion] 预置版本号（优先于 bridge 读取；供测试/外壳注入）
 * @param {object} [deps.document] document（测试注入；默认全局）
 * @returns {{dispose:Function, els:object, checkForUpdates:Function, openAuthor:Function, openRelease:Function, getVersion:Function}}
 */
export function createAboutTab(container, deps = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('createAboutTab 需要 container 元素');
  }
  const bridgeObj = deps.bridge || null;
  const doc = deps.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('createAboutTab 需要 document.createElement');
  }

  const cleanupFns = [];
  const staticTexts = []; // [node, key, fallback]
  const state = {
    version: normalizeVersion(deps.appVersion) || FALLBACK_APP_VERSION,
    checking: false,
    lastUpdateResult: null,
    destroyed: false
  };

  let unsubscribeLanguage = () => {};

  /** 防御式翻译 */
  function tr(key, params, fallback) {
    try {
      const value = t(key, params, fallback);
      if (typeof value === 'string' && value) return value;
    } catch (_) { /* 回退 */ }
    return typeof fallback === 'string' ? fallback : key;
  }

  /* --------------------------- DOM 构建 --------------------------- */
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  /** 绑定 i18n 静态文案的元素（语言切换时重绘） */
  const eli = (tag, className, key, fallback) => {
    const node = el(tag, className, tr(key, undefined, fallback));
    staticTexts.push([node, key, fallback]);
    return node;
  };

  const els = {};

  function buildDom() {
    container.textContent = '';
    const root = el('div', 'tsa-root');
    root.dataset.role = 'about-root';

    // —— 版本 / 作者 / 检查更新 ——
    const aboutBlock = el('div', 'tsa-block');
    aboutBlock.appendChild(eli('h2', 'tsa-section-title', 'about.title', '关于'));
    aboutBlock.appendChild(eli('p', 'tsa-about-desc', 'about.description', '开源自托管的桌面宠物，代码托管在 GitHub。'));

    els.version = el('p', 'tsa-about-desc');
    els.version.dataset.role = 'about-version';
    aboutBlock.appendChild(els.version);

    const aboutActions = el('div', 'tsa-actions tsa-actions--stack');
    els.openAuthor = el('button', 'tsa-btn');
    els.openAuthor.type = 'button';
    els.openAuthor.dataset.role = 'about-open-author';
    els.openAuthor.textContent = tr('about.authorGitHub', undefined, '作者 GitHub');
    staticTexts.push([els.openAuthor, 'about.authorGitHub', '作者 GitHub']);

    els.checkUpdate = el('button', 'tsa-btn');
    els.checkUpdate.type = 'button';
    els.checkUpdate.dataset.role = 'about-check-update';
    els.checkUpdate.textContent = tr('about.checkUpdate', undefined, '检查更新');
    staticTexts.push([els.checkUpdate, 'about.checkUpdate', '检查更新']);

    els.openRelease = el('button', 'tsa-btn tsa-btn--primary');
    els.openRelease.type = 'button';
    els.openRelease.dataset.role = 'about-open-release';
    els.openRelease.textContent = tr('about.openRelease', undefined, '打开发布页');
    staticTexts.push([els.openRelease, 'about.openRelease', '打开发布页']);
    els.openRelease.hidden = true;
    els.openRelease.setAttribute('hidden', '');

    aboutActions.appendChild(els.openAuthor);
    aboutActions.appendChild(els.checkUpdate);
    aboutActions.appendChild(els.openRelease);

    els.updateStatus = el('div', 'tsa-update-status');
    els.updateStatus.dataset.role = 'about-update-status';
    els.updateStatus.setAttribute('aria-live', 'polite');

    aboutBlock.appendChild(aboutActions);
    aboutBlock.appendChild(els.updateStatus);

    // —— 许可 ——
    const licenseBlock = el('div', 'tsa-block');
    licenseBlock.appendChild(eli('h2', 'tsa-section-title', 'about.licenseTitle', '许可'));
    licenseBlock.appendChild(eli('p', 'tsa-about-desc', 'about.licenseDesc',
      '本项目以 GPL-3.0-or-later 授权；第三方组件许可见 THIRD-PARTY-NOTICES。'));

    // —— 外链反馈状态行 ——
    els.linkStatus = el('div', 'tsa-status');
    els.linkStatus.dataset.role = 'about-link-status';
    els.linkStatus.setAttribute('aria-live', 'polite');

    root.appendChild(aboutBlock);
    root.appendChild(licenseBlock);
    root.appendChild(els.linkStatus);
    container.appendChild(root);

    renderVersion();
  }

  /* --------------------------- 版本 --------------------------- */
  function renderVersion() {
    if (!els.version) return;
    els.version.textContent = tr(
      'about.versionLine',
      { version: state.version },
      `MoeDesktopPet v${state.version}`
    );
  }

  /**
   * 读取应用版本：deps.appVersion 优先；否则 bridge.getAppVersion()。
   * 缺失 / 异常 / 非法 → 回退 2.0.0。
   * @returns {Promise<void>}
   */
  async function loadVersion() {
    if (state.destroyed) return;
    const provided = normalizeVersion(deps.appVersion);
    if (provided) {
      state.version = provided;
      renderVersion();
      return;
    }

    let version = FALLBACK_APP_VERSION;
    try {
      if (bridgeObj && typeof bridgeObj.getAppVersion === 'function') {
        const value = await bridgeObj.getAppVersion();
        version = normalizeVersion(value) || FALLBACK_APP_VERSION;
      }
    } catch (err) {
      console.warn('[aboutTab] 读取应用版本失败，回退 2.0.0:', err && err.message ? err.message : err);
    }
    if (state.destroyed) return;
    state.version = version;
    renderVersion();
  }

  /* --------------------------- 状态行 --------------------------- */
  function setLinkStatus(text, stateName) {
    if (!els.linkStatus) return;
    els.linkStatus.textContent = typeof text === 'string' ? text : '';
    if (stateName) els.linkStatus.setAttribute('data-state', stateName);
    else els.linkStatus.removeAttribute('data-state');
  }

  function setUpdateStatus(text, stateName) {
    if (!els.updateStatus) return;
    els.updateStatus.textContent = typeof text === 'string' ? text : '';
    if (stateName) els.updateStatus.setAttribute('data-state', stateName);
    else els.updateStatus.removeAttribute('data-state');
  }

  function setReleaseVisible(show) {
    if (!els.openRelease) return;
    if (show) els.openRelease.removeAttribute('hidden');
    else els.openRelease.setAttribute('hidden', '');
  }

  /* --------------------------- 更新检查 / 外链 --------------------------- */
  /** 三态渲染：update 显示发布页按钮；latest / error 隐藏发布页按钮 */
  function renderUpdateResult(result) {
    // 归一为对象，保证 error 态在语言切换时可被重绘（null/异常 → { status:'error' }）
    const normalized = result && typeof result === 'object' ? result : { status: 'error' };
    state.lastUpdateResult = normalized;
    const status = normalized.status;
    if (status === 'update') {
      const latest = normalizeVersion(normalized.latestVersion) || '';
      setUpdateStatus(tr('about.updateAvailable', { version: latest }, `有新版本 v${latest}`), 'ok');
      setReleaseVisible(true);
    } else if (status === 'latest') {
      setUpdateStatus(tr('about.latest', undefined, '已是最新'), 'ok');
      setReleaseVisible(false);
    } else {
      setUpdateStatus(tr('about.error', undefined, '网络失败'), 'error');
      setReleaseVisible(false);
    }
  }

  /** 检查更新：bridge.checkLatestRelease 永远三态（缺失/异常 → error） */
  async function handleCheckUpdate() {
    if (state.destroyed || state.checking) return;
    state.checking = true;
    if (els.checkUpdate) els.checkUpdate.disabled = true;
    setUpdateStatus(tr('about.checking', undefined, '检查中…'));
    setReleaseVisible(false);

    let result = null;
    try {
      if (bridgeObj && typeof bridgeObj.checkLatestRelease === 'function') {
        result = await bridgeObj.checkLatestRelease();
      }
    } catch (err) {
      console.warn('[aboutTab] 检查更新失败:', err && err.message ? err.message : err);
      result = null;
    }
    state.checking = false;
    if (els.checkUpdate) els.checkUpdate.disabled = false;
    if (state.destroyed) return;
    renderUpdateResult(result);
  }

  /** 用系统浏览器打开白名单外链，并在状态行反馈结果 */
  async function openExternal(url) {
    let ok = false;
    try {
      if (bridgeObj && typeof bridgeObj.openExternalUrl === 'function') {
        ok = (await bridgeObj.openExternalUrl(url)) === true;
      }
    } catch (err) {
      console.warn('[aboutTab] 打开外链失败:', err && err.message ? err.message : err);
      ok = false;
    }
    if (state.destroyed) return;
    if (ok) setLinkStatus(tr('about.linkOpened', undefined, '已在浏览器打开'), 'ok');
    else setLinkStatus(tr('about.linkFailed', undefined, '无法打开浏览器链接'), 'error');
  }

  async function handleOpenAuthor() { await openExternal(AUTHOR_URL); }
  async function handleOpenRelease() { await openExternal(RELEASE_URL); }

  /* --------------------------- 语言 --------------------------- */
  function renderStaticTexts() {
    staticTexts.forEach(([node, key, fallback]) => {
      if (node) node.textContent = tr(key, undefined, fallback);
    });
  }

  /** 语言变化：重绘静态文案、版本行与已产生的更新状态 */
  function onLanguageChanged() {
    if (state.destroyed) return;
    renderStaticTexts();
    renderVersion();
    if (state.lastUpdateResult) renderUpdateResult(state.lastUpdateResult);
  }

  function subscribeLanguage() {
    try {
      const unsub = onLanguageChange(() => onLanguageChanged());
      unsubscribeLanguage = typeof unsub === 'function' ? unsub : () => {};
    } catch (_) {
      unsubscribeLanguage = () => {};
    }
  }

  /* --------------------------- 事件绑定 --------------------------- */
  function bindEvents() {
    const on = (node, type, handler) => {
      if (!node || typeof node.addEventListener !== 'function') return;
      node.addEventListener(type, handler);
      cleanupFns.push(() => {
        try { if (typeof node.removeEventListener === 'function') node.removeEventListener(type, handler); } catch (_) { /* 忽略 */ }
      });
    };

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
  }

  /* --------------------------- 生命周期 --------------------------- */
  buildDom();
  bindEvents();
  subscribeLanguage();
  void loadVersion();

  function dispose() {
    if (state.destroyed) return;
    state.destroyed = true;
    try { unsubscribeLanguage(); } catch (_) { /* 忽略 */ }
    unsubscribeLanguage = () => {};
    cleanupFns.splice(0).forEach((fn) => {
      try { fn(); } catch (_) { /* 忽略 */ }
    });
  }

  return {
    dispose,
    els,
    checkForUpdates: handleCheckUpdate,
    openAuthor: handleOpenAuthor,
    openRelease: handleOpenRelease,
    getVersion: () => state.version,
    getLanguage: () => { try { return getLanguage(); } catch (_) { return 'zh'; } }
  };
}

export default createAboutTab;