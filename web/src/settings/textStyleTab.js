/**
 * settings/textStyleTab.js —— 设置窗「文字样式」页（C-SETTINGS-NAV@1 整合版）
 *
 * 由 settings/main.js 懒加载：`createTextStyleTab(container, { bridge }) → { dispose() }`。
 * 原独立「文字样式」窗的控件与逻辑整体迁入本页，不再弹出独立窗口：
 *   - 文字样式：文字颜色 / 外色（描边）/ 字号(默认 18) / 描边宽度(0=无描边, 默认 0.4, 上限 4 且 ≤字号/8)
 *           / 字体下拉 / 实时预览（与主气泡同式）；
 *   - 关于：作者 GitHub / 检查更新（update/latest/error 三态）/ 打开发布页。
 *   - 导出聊天记录已迁至设置窗「对话与记忆」页（本页不再提供导出）。
 *
 * 契约：C-CHAT-PREFS@3（7 字段读写，本页只保存 5 个样式字段）、C-BUBBLE@3（同式描边纯函数）、
 *       C-FONT-LIST@1、C-APP-INFO@1（版本由设置窗 header 展示）、C-UPDATE-CHECK@1、
 *       C-EXTERNAL-LINK@1、C-BRIDGE@3、C-I18N@1。
 *
 * 安全/降级：不读 Key、不写独立配置、不打印正文；bridge/i18n 方法缺失或异常一律安全降级。
 *
 * 注意：设置窗 header/主题/语言/导航/关闭按钮由设置窗统一提供；本模块不渲染这些元素。
 * 样式类以 `tsa-`（text style appearance）为前缀，定义在 settings.css，避免与独立窗
 * textStyleWindow.css 的 `ts-*` 类互相污染。
 */

import { registerMessages, t, getLanguage, onLanguageChange } from '../i18n/index.js';
import { normalizeStrokeWidth } from '../chat/bubble.js';

/* ==========================================================================
 * 常量与默认值（与 C-CHAT-PREFS@3 / C-BUBBLE@3 一致）
 * ========================================================================== */

const FONT_SIZE_MIN = 12;
const FONT_SIZE_MAX = 48;
const DEFAULT_FONT_SIZE = 18;

const DEFAULT_TEXT_COLOR = '#ffffff';
const DEFAULT_STROKE_COLOR = '#000000';
const DEFAULT_FONT_FAMILY = 'Microsoft YaHei';
const DEFAULT_STROKE_WIDTH = 0.4;

const FONT_FAMILY_MAX = 64;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const FONT_DISALLOWED_RE = /[^A-Za-z0-9 \u4e00-\u9fff,'"-]/g;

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

/** 本页保存白名单：仅 5 个样式字段（不含 petName/systemPrompt） */
const SAVE_WHITELIST = Object.freeze([
  'bubbleTextColor',
  'bubbleStrokeColor',
  'bubbleFontFamily',
  'bubbleFontSize',
  'bubbleStrokeWidth'
]);

const AUTHOR_URL = 'https://github.com/Aerdgareo/MoeDesktopPet';
const RELEASE_URL = 'https://github.com/Aerdgareo/MoeDesktopPet/releases/latest';

const DEFAULT_DEBOUNCE_MS = 300;
const RESET_CONFIRM_TIMEOUT_MS = 5000;


/** 本模块 i18n 消息（key 前缀 textStyle.，与独立窗命名空间一致；独立窗不再被加载） */
const MESSAGES = {
  zh: {
    'textStyle.section.appearance': '文字样式',
    'textStyle.section.preview': '预览',
    'textStyle.field.textColor': '文字颜色',
    'textStyle.field.strokeColor': '外色（描边）',
    'textStyle.field.fontSize': '字号',
    'textStyle.field.fontFamily': '字体',
    'textStyle.strokeWidth': '描边宽度',
    'textStyle.previewSample': '{name}：这是文字样式预览',
    'textStyle.hint': '修改后自动保存',
    'textStyle.saveSaved': '已保存',
    'textStyle.saveFailed': '保存失败（仅本地预览生效）',
    'textStyle.resetDefault.label': '恢复默认',
    'textStyle.resetDefault.pending': '再次点击确认恢复默认',
    'textStyle.resetDefault.saving': '正在恢复默认…',
    'textStyle.resetDefault.done': '已恢复默认外观',
    'textStyle.resetDefault.failed': '恢复默认失败，已回滚',
    'textStyle.resetDefault.busy': '正在保存，请稍候',
    'textStyle.fontFallback': '未能读取系统字体，已使用默认字体列表',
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
    'textStyle.link.failed': '无法打开浏览器链接'
  },
  en: {
    'textStyle.section.appearance': 'Text Style',
    'textStyle.section.preview': 'Preview',
    'textStyle.field.textColor': 'Text color',
    'textStyle.field.strokeColor': 'Outline color',
    'textStyle.field.fontSize': 'Font size',
    'textStyle.field.fontFamily': 'Font family',
    'textStyle.strokeWidth': 'Outline width',
    'textStyle.previewSample': '{name}: This is a text style preview',
    'textStyle.hint': 'Changes are saved automatically',
    'textStyle.saveSaved': 'Saved',
    'textStyle.saveFailed': 'Save failed (preview only)',
    'textStyle.resetDefault.label': 'Reset to defaults',
    'textStyle.resetDefault.pending': 'Click again to confirm reset',
    'textStyle.resetDefault.saving': 'Restoring defaults…',
    'textStyle.resetDefault.done': 'Default appearance restored',
    'textStyle.resetDefault.failed': 'Failed to reset defaults; reverted',
    'textStyle.resetDefault.busy': 'Saving, please wait',
    'textStyle.fontFallback': 'Failed to read system fonts, using default list',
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
    'textStyle.link.failed': 'Failed to open browser link'
  }
};

registerMessages(MESSAGES);

/* ==========================================================================
 * 纯函数（可单测）
 * ========================================================================== */

function normalizeColor(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return COLOR_RE.test(raw) ? raw.toLowerCase() : fallback;
}

function normalizeFontSize(value, fallback = DEFAULT_FONT_SIZE) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  if (num < FONT_SIZE_MIN) return FONT_SIZE_MIN;
  if (num > FONT_SIZE_MAX) return FONT_SIZE_MAX;
  return num;
}

function normalizeFontFamily(value) {
  if (typeof value !== 'string') return DEFAULT_FONT_FAMILY;
  const filtered = value.replace(FONT_DISALLOWED_RE, '').trim();
  const chars = Array.from(filtered);
  const truncated = chars.length > FONT_FAMILY_MAX ? chars.slice(0, FONT_FAMILY_MAX).join('') : filtered;
  return truncated || DEFAULT_FONT_FAMILY;
}

/** 8 方向 ±1px + 1px 柔化外圈（与 C-BUBBLE@3 buildTextShadow 逐字一致） */
function buildTextShadow(strokeColor) {
  const offsets = [
    '1px 0 0', '-1px 0 0', '0 1px 0', '0 -1px 0',
    '1px 1px 0', '-1px 1px 0', '1px -1px 0', '-1px -1px 0'
  ];
  return offsets.map((offset) => `${offset} ${strokeColor}`).join(', ')
    + `, 0 0 1px ${strokeColor}`;
}


function toArray(list) {
  if (!list) return [];
  if (Array.isArray(list)) return list;
  try { return Array.prototype.slice.call(list); } catch (_) { return []; }
}


/* ==========================================================================
 * 工厂
 * ========================================================================== */

/**
 * 创建「文字样式」页控制器。
 *
 * @param {HTMLElement} container 文字样式页 section 容器（settings-panel）
 * @param {object} [deps]
 * @param {object} [deps.bridge] 统一桥
 * @param {object} [deps.document] document（测试注入；默认全局）
 * @param {number} [deps.debounceMs] 保存防抖（默认 300）
 * @returns {{dispose:Function, els:object, getCurrent:Function, getPersisted:Function, flushPendingSave:Function, checkForUpdates:Function, openAuthor:Function}}
 */
export function createTextStyleTab(container, deps = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('createTextStyleTab 需要 container 元素');
  }
  const bridgeObj = deps.bridge || null;
  const doc = deps.document || (typeof document !== 'undefined' ? document : null);
  const debounceMs = Number.isFinite(deps.debounceMs) ? deps.debounceMs : DEFAULT_DEBOUNCE_MS;

  if (!doc || typeof doc.createElement !== 'function') {
    throw new Error('createTextStyleTab 需要 document.createElement');
  }

  const cleanupFns = [];
  const staticTexts = []; // [node, key, fallback]
  const state = {
    persisted: {
      bubbleTextColor: DEFAULT_TEXT_COLOR,
      bubbleStrokeColor: DEFAULT_STROKE_COLOR,
      bubbleFontSize: DEFAULT_FONT_SIZE,
      bubbleFontFamily: DEFAULT_FONT_FAMILY,
      bubbleStrokeWidth: DEFAULT_STROKE_WIDTH
    },
    current: {
      bubbleTextColor: DEFAULT_TEXT_COLOR,
      bubbleStrokeColor: DEFAULT_STROKE_COLOR,
      bubbleFontSize: DEFAULT_FONT_SIZE,
      bubbleFontFamily: DEFAULT_FONT_FAMILY,
      bubbleStrokeWidth: DEFAULT_STROKE_WIDTH
    },
    petName: 'Moe',
    saveTimer: 0,
    saving: false,
    pendingAgain: false,
    checkingUpdate: false,
    lastUpdateResult: null,
    fontFallback: false,
    resetConfirm: false,
    resetTimer: 0,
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
    root.dataset.role = 'tsa-root';

    // —— 文字样式区 ——
    const appearanceBlock = el('div', 'tsa-block');
    appearanceBlock.appendChild(eli('h2', 'tsa-section-title', 'textStyle.section.appearance', '文字样式'));

    const colorField = el('div', 'tsa-field');
    colorField.appendChild(eli('label', 'tsa-field-label', 'textStyle.field.textColor', '文字颜色'));
    els.textColor = el('input', 'tsa-input-color');
    els.textColor.type = 'color';
    els.textColor.dataset.role = 'ts-text-color';
    els.textColor.value = DEFAULT_TEXT_COLOR;
    colorField.appendChild(els.textColor);

    const strokeColorField = el('div', 'tsa-field');
    strokeColorField.appendChild(eli('label', 'tsa-field-label', 'textStyle.field.strokeColor', '外色（描边）'));
    els.strokeColor = el('input', 'tsa-input-color');
    els.strokeColor.type = 'color';
    els.strokeColor.dataset.role = 'ts-stroke-color';
    els.strokeColor.value = DEFAULT_STROKE_COLOR;
    strokeColorField.appendChild(els.strokeColor);

    const fontSizeField = el('div', 'tsa-field');
    fontSizeField.appendChild(eli('label', 'tsa-field-label', 'textStyle.field.fontSize', '字号'));
    els.fontSize = el('input', 'tsa-range');
    els.fontSize.type = 'range';
    els.fontSize.min = String(FONT_SIZE_MIN);
    els.fontSize.max = String(FONT_SIZE_MAX);
    els.fontSize.step = '1';
    els.fontSize.dataset.role = 'ts-font-size';
    els.fontSize.value = String(DEFAULT_FONT_SIZE);
    els.fontSizeValue = el('output', 'tsa-range-value', `${DEFAULT_FONT_SIZE} px`);
    els.fontSizeValue.dataset.role = 'ts-font-size-value';
    fontSizeField.appendChild(els.fontSize);
    fontSizeField.appendChild(els.fontSizeValue);

    const strokeWidthField = el('div', 'tsa-field');
    strokeWidthField.appendChild(eli('label', 'tsa-field-label', 'textStyle.strokeWidth', '描边宽度'));
    els.strokeWidth = el('input', 'tsa-range');
    els.strokeWidth.type = 'range';
    els.strokeWidth.min = '0';
    els.strokeWidth.max = '4';
    els.strokeWidth.step = '0.1';
    els.strokeWidth.dataset.role = 'ts-stroke-width';
    els.strokeWidth.value = String(DEFAULT_STROKE_WIDTH);
    els.strokeWidthValue = el('output', 'tsa-range-value', `${DEFAULT_STROKE_WIDTH} px`);
    els.strokeWidthValue.dataset.role = 'ts-stroke-width-value';
    strokeWidthField.appendChild(els.strokeWidth);
    strokeWidthField.appendChild(els.strokeWidthValue);

    const fontFamilyField = el('div', 'tsa-field');
    fontFamilyField.appendChild(eli('label', 'tsa-field-label', 'textStyle.field.fontFamily', '字体'));
    els.fontFamily = el('select', 'tsa-select');
    els.fontFamily.dataset.role = 'ts-font-family';
    fontFamilyField.appendChild(els.fontFamily);

    els.fontHint = el('p', 'tsa-font-hint');
    els.fontHint.dataset.role = 'ts-font-hint';
    els.fontHint.hidden = true;

    appearanceBlock.appendChild(colorField);
    appearanceBlock.appendChild(strokeColorField);
    appearanceBlock.appendChild(fontSizeField);
    appearanceBlock.appendChild(strokeWidthField);
    appearanceBlock.appendChild(fontFamilyField);
    appearanceBlock.appendChild(els.fontHint);

    // 恢复默认：仅重置外观 5 字段（两步确认，二次点击执行）
    els.resetDefault = el('button', 'tsa-btn');
    els.resetDefault.type = 'button';
    els.resetDefault.dataset.role = 'ts-reset-default';
    els.resetDefault.textContent = tr('textStyle.resetDefault.label', undefined, '恢复默认');
    appearanceBlock.appendChild(els.resetDefault);

    // —— 预览区 ——
    const previewBlock = el('div', 'tsa-block');
    previewBlock.appendChild(eli('h2', 'tsa-section-title', 'textStyle.section.preview', '预览'));
    els.preview = el('div', 'tsa-preview');
    els.preview.dataset.role = 'ts-preview';
    els.previewText = el('span', 'tsa-preview-text', tr('textStyle.previewSample', { name: state.petName }, `${state.petName}：这是文字样式预览`));
    els.previewText.dataset.role = 'ts-preview-text';
    els.preview.appendChild(els.previewText);
    previewBlock.appendChild(els.preview);


    // —— 关于区 ——
    const aboutBlock = el('div', 'tsa-block');
    aboutBlock.appendChild(eli('h2', 'tsa-section-title', 'textStyle.about.title', '关于'));
    aboutBlock.appendChild(eli('p', 'tsa-about-desc', 'textStyle.about.description', '本应用为开源自托管的桌面宠物，代码托管在 GitHub。'));

    const aboutActions = el('div', 'tsa-actions tsa-actions--stack');
    els.openAuthor = el('button', 'tsa-btn');
    els.openAuthor.type = 'button';
    els.openAuthor.dataset.role = 'ts-open-author';
    els.openAuthor.textContent = tr('textStyle.about.author', undefined, '作者 GitHub');
    staticTexts.push([els.openAuthor, 'textStyle.about.author', '作者 GitHub']);

    els.checkUpdate = el('button', 'tsa-btn');
    els.checkUpdate.type = 'button';
    els.checkUpdate.dataset.role = 'ts-check-update';
    els.checkUpdate.textContent = tr('textStyle.update.check', undefined, '检查更新');
    staticTexts.push([els.checkUpdate, 'textStyle.update.check', '检查更新']);

    els.openRelease = el('button', 'tsa-btn tsa-btn--primary');
    els.openRelease.type = 'button';
    els.openRelease.dataset.role = 'ts-open-release';
    els.openRelease.textContent = tr('textStyle.update.openRelease', undefined, '打开发布页');
    staticTexts.push([els.openRelease, 'textStyle.update.openRelease', '打开发布页']);
    els.openRelease.hidden = true;
    els.openRelease.setAttribute('hidden', '');

    aboutActions.appendChild(els.openAuthor);
    aboutActions.appendChild(els.checkUpdate);
    aboutActions.appendChild(els.openRelease);

    els.updateStatus = el('div', 'tsa-update-status');
    els.updateStatus.dataset.role = 'ts-update-status';
    els.updateStatus.setAttribute('aria-live', 'polite');

    aboutBlock.appendChild(aboutActions);
    aboutBlock.appendChild(els.updateStatus);

    // —— 状态行 ——
    els.status = el('div', 'tsa-status');
    els.status.dataset.role = 'ts-status';
    els.status.setAttribute('aria-live', 'polite');

    root.appendChild(appearanceBlock);
    root.appendChild(previewBlock);

    root.appendChild(aboutBlock);
    root.appendChild(els.status);
    container.appendChild(root);
  }

  /* --------------------------- 状态与控件 --------------------------- */
  function setStatus(text, stateName) {
    if (!els.status) return;
    els.status.textContent = typeof text === 'string' ? text : '';
    if (stateName) els.status.setAttribute('data-state', stateName);
    else els.status.removeAttribute('data-state');
    if (stateName === 'error' && typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[textStyleTab] ${text}`);
    }
  }

  function readStrokeInput() {
    if (!els.strokeWidth) return state.current.bubbleStrokeWidth;
    const raw = Number(els.strokeWidth.value);
    return Number.isFinite(raw) ? raw : state.current.bubbleStrokeWidth;
  }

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

  function updateFontSizeLabel(fontSize) {
    if (els.fontSizeValue) els.fontSizeValue.textContent = `${fontSize} px`;
  }

  function updateStrokeWidthLabel(strokeWidth) {
    if (els.strokeWidthValue) els.strokeWidthValue.textContent = `${strokeWidth} px`;
  }

  /** 把给定外观值写入控件（不改变 state） */
  function applyValuesToControls(values) {
    if (!values) return;
    if (els.textColor) els.textColor.value = values.bubbleTextColor;
    if (els.strokeColor) els.strokeColor.value = values.bubbleStrokeColor;
    if (els.fontSize) els.fontSize.value = String(values.bubbleFontSize);
    if (els.strokeWidth) els.strokeWidth.value = String(values.bubbleStrokeWidth);
    if (els.fontFamily) els.fontFamily.value = values.bubbleFontFamily;
    updateFontSizeLabel(values.bubbleFontSize);
    updateStrokeWidthLabel(values.bubbleStrokeWidth);
  }

  function applyControlsFromState() {
    applyValuesToControls(state.persisted);
  }

  /** 预览（与 C-BUBBLE@3 同式：0 = 无描边+无阴影；任何 >0（含默认 0.4）都保留文字阴影） */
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
    } catch (_) { /* 忽略 */ }

    if (refreshSample && els.previewText) {
      els.previewText.textContent = tr(
        'textStyle.previewSample',
        { name: state.petName },
        `${state.petName}：这是文字样式预览`
      );
    }
  }

  function syncFromControls() {
    state.current = readControls();
    updateFontSizeLabel(state.current.bubbleFontSize);
    updateStrokeWidthLabel(state.current.bubbleStrokeWidth);
    applyPreview(false);
  }

  function handleFontSizeInput() {
    const fontSize = normalizeFontSize(els.fontSize && els.fontSize.value, state.current.bubbleFontSize);
    const effective = normalizeStrokeWidth(readStrokeInput(), fontSize);
    if (els.strokeWidth) els.strokeWidth.value = String(effective);
    updateFontSizeLabel(fontSize);
    updateStrokeWidthLabel(effective);
    state.current = readControls();
    applyPreview(false);
    scheduleSave();
  }

  function handleStrokeWidthInput() {
    const fontSize = normalizeFontSize(els.fontSize && els.fontSize.value, state.current.bubbleFontSize);
    const effective = normalizeStrokeWidth(readStrokeInput(), fontSize);
    if (els.strokeWidth) els.strokeWidth.value = String(effective);
    updateStrokeWidthLabel(effective);
    state.current = readControls();
    applyPreview(false);
    scheduleSave();
  }

  function populateFontOptions(fonts, currentFont) {
    if (!els.fontFamily) return;
    const list = Array.isArray(fonts) ? fonts.filter((f) => typeof f === 'string' && f.trim()) : [];
    const cur = normalizeFontFamily(currentFont);
    const lower = list.map((f) => f.toLowerCase());
    if (!lower.includes(cur.toLowerCase())) list.unshift(cur);
    els.fontFamily.textContent = '';
    list.forEach((font) => {
      const opt = el('option', undefined, font);
      opt.value = font;
      els.fontFamily.appendChild(opt);
    });
    els.fontFamily.value = cur;
  }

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

  /* --------------------------- 保存 --------------------------- */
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

  async function flush() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    if (state.destroyed) return;
    if (state.saving) {
      state.pendingAgain = true;
      return;
    }
    state.current = readControls();
    const patch = buildDiffPatch();
    if (!patch) return;

    state.saving = true;
    let ok = false;
    try {
      if (bridgeObj && typeof bridgeObj.setChatPrefs === 'function') {
        ok = (await bridgeObj.setChatPrefs(patch)) === true;
      }
    } catch (_) {
      ok = false;
    }
    state.saving = false;
    if (state.destroyed) return;

    if (ok) {
      Object.assign(state.persisted, patch);
      setStatus(tr('textStyle.saveSaved', undefined, '已保存'), 'ok');
    } else {
      setStatus(tr('textStyle.saveFailed', undefined, '保存失败（仅本地预览生效）'), 'error');
    }
    if (state.pendingAgain) {
      state.pendingAgain = false;
      scheduleSave();
    }
  }

  /* --------------------------- 恢复默认（仅外观 5 字段） --------------------------- */

  /**
   * 构造默认外观 5 字段：颜色/字号/描边取模块默认常量；
   * 字体优先取 bridge.DEFAULT_CHAT_PREFS.bubbleFontFamily，缺失回退模块默认常量。
   * @returns {{bubbleTextColor:string,bubbleStrokeColor:string,bubbleFontSize:number,bubbleStrokeWidth:number,bubbleFontFamily:string}}
   */
  function buildDefaultAppearance() {
    const bridgeDefaults = bridgeObj
      && bridgeObj.DEFAULT_CHAT_PREFS
      && typeof bridgeObj.DEFAULT_CHAT_PREFS === 'object'
      ? bridgeObj.DEFAULT_CHAT_PREFS
      : null;
    const fontFamily = bridgeDefaults && typeof bridgeDefaults.bubbleFontFamily === 'string'
      ? bridgeDefaults.bubbleFontFamily
      : DEFAULT_FONT_FAMILY;
    return {
      bubbleTextColor: DEFAULT_TEXT_COLOR,
      bubbleStrokeColor: DEFAULT_STROKE_COLOR,
      bubbleFontSize: DEFAULT_FONT_SIZE,
      bubbleStrokeWidth: DEFAULT_STROKE_WIDTH,
      bubbleFontFamily: normalizeFontFamily(fontFamily)
    };
  }

  /** 恢复默认按钮文案（确认态切换） */
  function refreshResetLabel() {
    if (!els.resetDefault) return;
    els.resetDefault.textContent = state.resetConfirm
      ? tr('textStyle.resetDefault.pending', undefined, '再次点击确认恢复默认')
      : tr('textStyle.resetDefault.label', undefined, '恢复默认');
  }

  function clearResetTimer() {
    if (state.resetTimer) {
      clearTimeout(state.resetTimer);
      state.resetTimer = 0;
    }
  }

  /**
   * 恢复默认（两步确认）：
   *  首次点击仅进入确认态并在超时后复位；第二次点击才执行，
   *  patch 仅含 5 个外观字段（绝不包含 LLM / ui / petName / systemPrompt / 记忆键）。
   */
  async function handleResetDefault() {
    if (state.destroyed) return;

    // 第一次点击：进入确认态
    if (!state.resetConfirm) {
      state.resetConfirm = true;
      refreshResetLabel();
      setStatus(tr('textStyle.resetDefault.pending', undefined, '再次点击确认恢复默认'), 'info');
      clearResetTimer();
      state.resetTimer = setTimeout(() => {
        state.resetTimer = 0;
        state.resetConfirm = false;
        if (!state.destroyed) refreshResetLabel();
      }, RESET_CONFIRM_TIMEOUT_MS);
      return;
    }

    // 第二次点击：执行恢复
    clearResetTimer();
    state.resetConfirm = false;
    refreshResetLabel();

    if (state.saving) {
      setStatus(tr('textStyle.resetDefault.busy', undefined, '正在保存，请稍候'), 'info');
      return;
    }

    const defaults = buildDefaultAppearance();
    const previous = { current: { ...state.current }, persisted: { ...state.persisted } };

    // 停止待执行的差量保存，避免与本次整组保存相互覆盖
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }

    // 乐观应用默认值
    state.current = { ...defaults };
    state.persisted = { ...defaults };
    applyValuesToControls(state.current);
    applyPreview(true);
    setStatus(tr('textStyle.resetDefault.saving', undefined, '正在恢复默认…'), 'info');

    state.saving = true;
    let ok = false;
    try {
      if (bridgeObj && typeof bridgeObj.setChatPrefs === 'function') {
        // 仅提交 5 个外观字段
        ok = (await bridgeObj.setChatPrefs({ ...defaults })) === true;
      }
    } catch (_) {
      ok = false;
    }
    state.saving = false;
    if (state.destroyed) return;

    if (ok) {
      state.current = { ...defaults };
      state.persisted = { ...defaults };
      applyValuesToControls(state.current);
      applyPreview(true);
      setStatus(tr('textStyle.resetDefault.done', undefined, '已恢复默认外观'), 'ok');
      return;
    }

    // 失败：回滚 UI 与持久状态
    state.current = { ...previous.current };
    state.persisted = { ...previous.persisted };
    applyValuesToControls(state.current);
    applyPreview(true);
    setStatus(tr('textStyle.resetDefault.failed', undefined, '恢复默认失败，已回滚'), 'error');
  }

  /* --------------------------- 更新 / 外链 --------------------------- */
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

  function renderUpdateResult(result) {
    state.lastUpdateResult = result && typeof result === 'object' ? result : null;
    const status = result && typeof result === 'object' ? result.status : 'error';
    if (status === 'update') {
      const latest = typeof result.latestVersion === 'string' ? result.latestVersion : '';
      setUpdateStatus(tr('textStyle.update.available', { version: latest }, `有新版本 v${latest}`), 'ok');
      setReleaseVisible(true);
    } else if (status === 'latest') {
      setUpdateStatus(tr('textStyle.update.latest', undefined, '已是最新'), 'ok');
      setReleaseVisible(false);
    } else {
      setUpdateStatus(tr('textStyle.update.error', undefined, '网络失败'), 'error');
      setReleaseVisible(false);
    }
  }

  async function handleCheckUpdate() {
    if (state.destroyed || state.checkingUpdate) return;
    state.checkingUpdate = true;
    if (els.checkUpdate) els.checkUpdate.disabled = true;
    setUpdateStatus(tr('textStyle.update.checking', undefined, '检查中…'));
    setReleaseVisible(false);

    let result = null;
    try {
      if (bridgeObj && typeof bridgeObj.checkLatestRelease === 'function') {
        result = await bridgeObj.checkLatestRelease();
      }
    } catch (_) {
      result = null;
    }
    state.checkingUpdate = false;
    if (els.checkUpdate) els.checkUpdate.disabled = false;
    if (state.destroyed) return;
    renderUpdateResult(result);
  }

  async function openExternal(url) {
    let ok = false;
    try {
      if (bridgeObj && typeof bridgeObj.openExternalUrl === 'function') {
        ok = (await bridgeObj.openExternalUrl(url)) === true;
      }
    } catch (_) {
      ok = false;
    }
    if (state.destroyed) return;
    if (ok) setStatus(tr('textStyle.link.opened', undefined, '已在浏览器打开'), 'ok');
    else setStatus(tr('textStyle.link.failed', undefined, '无法打开浏览器链接'), 'error');
  }

  async function handleOpenAuthor() { await openExternal(AUTHOR_URL); }
  async function handleOpenRelease() { await openExternal(RELEASE_URL); }

  /* --------------------------- 数据加载 / 语言 --------------------------- */
  async function loadPrefs() {
    let prefs = null;
    try {
      if (bridgeObj && typeof bridgeObj.getChatPrefs === 'function') {
        prefs = await bridgeObj.getChatPrefs();
      }
    } catch (_) {
      prefs = null;
    }
    if (state.destroyed) return;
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

  async function loadFonts() {
    let fonts = DEFAULT_FONT_LIST.slice();
    let fallback = true;
    try {
      if (bridgeObj && typeof bridgeObj.listSystemFonts === 'function') {
        const res = await bridgeObj.listSystemFonts();
        if (res && typeof res === 'object' && Array.isArray(res.fonts) && res.fonts.length) {
          fonts = res.fonts.slice();
          fallback = res.fallback === true;
        }
      }
    } catch (_) {
      fonts = DEFAULT_FONT_LIST.slice();
      fallback = true;
    }
    if (state.destroyed) return;
    state.fontFallback = fallback;
    populateFontOptions(fonts, state.persisted.bubbleFontFamily);
    renderFontHint();
  }

  function renderFontHint() {
    if (!els.fontHint) return;
    if (state.fontFallback) {
      els.fontHint.textContent = tr('textStyle.fontFallback', undefined, '未能读取系统字体，已使用默认字体列表');
      els.fontHint.hidden = false;
    } else {
      els.fontHint.textContent = '';
      els.fontHint.hidden = true;
    }
  }

  function renderStaticTexts() {
    staticTexts.forEach(([node, key, fallback]) => {
      if (node) node.textContent = tr(key, undefined, fallback);
    });
  }

  /** 语言变化：重绘静态文案、字体提示、预览样例、更新状态 */
  function onLanguageChanged() {
    if (state.destroyed) return;
    renderStaticTexts();
    renderFontHint();
    refreshResetLabel();
    applyPreview(true);
    if (state.lastUpdateResult) renderUpdateResult(state.lastUpdateResult);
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

    const onGeneric = () => { syncFromControls(); scheduleSave(); };
    on(els.textColor, 'input', onGeneric);
    on(els.strokeColor, 'input', onGeneric);
    on(els.fontFamily, 'change', onGeneric);
    on(els.fontSize, 'input', handleFontSizeInput);
    on(els.strokeWidth, 'input', handleStrokeWidthInput);
    on(els.resetDefault, 'click', (ev) => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      void handleResetDefault();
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
  }

  function subscribeLanguage() {
    try {
      const unsub = onLanguageChange(() => onLanguageChanged());
      unsubscribeLanguage = typeof unsub === 'function' ? unsub : () => {};
    } catch (_) {
      unsubscribeLanguage = () => {};
    }
  }

  /* --------------------------- 生命周期 --------------------------- */
  buildDom();
  bindEvents();
  subscribeLanguage();
  setStatus(tr('textStyle.hint', undefined, '修改后自动保存'));
  void loadPrefs().then(() => loadFonts()).then(() => {
    if (!state.destroyed) applyPreview(true);
  });

  function dispose() {
    if (state.destroyed) return;
    state.destroyed = true;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    clearResetTimer();
    try { unsubscribeLanguage(); } catch (_) { /* 忽略 */ }
    unsubscribeLanguage = () => {};

    cleanupFns.splice(0).forEach((fn) => {
      try { fn(); } catch (_) { /* 忽略 */ }
    });
  }

  return {
    dispose,
    els,
    getCurrent: () => ({ ...state.current }),
    getPersisted: () => ({ ...state.persisted }),
    flushPendingSave: flush,
    resetToDefaults: handleResetDefault,
    checkForUpdates: handleCheckUpdate,
    openAuthor: handleOpenAuthor,
    openRelease: handleOpenRelease,
    getLanguage: () => { try { return getLanguage(); } catch (_) { return 'zh'; } }
  };
}

export default createTextStyleTab;