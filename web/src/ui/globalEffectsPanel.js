/**
 * globalEffectsPanel.js —— 「全局特效」设置区块（R2 / C-GLOBAL-EFFECTS-PANEL@2）
 *
 * 职责：把原有「全屏下雨」与「其他全屏特效」两个区块合并为单一入口：
 *   - 一个总开关 + 一个类型选择（雨 / 无 / 雪 / 樱花 / 群星 / 音符）；
 *   - 雨类型下展示雨量四档与雨声音效，其余类型隐藏；
 *   - 保持「雨与氛围特效互斥」：任一时刻最多一种生效。
 *
 * 设计约束：
 *  - 独立模块（不在 settingsPanel.js 内实现），由设置面板创建后挂载；
 *  - 数据真源为既有 rain / effects 代理的内存运行态（C-RAIN-VISUAL@1 及既有特效接口），
 *    本模块只调用代理的 get/set 方法，**禁止**直接读写 localStorage；
 *  - 变更传播顺序遵循既有 remoteAdapters 约定：先写代理（乐观镜像）→ onChange → 重新渲染；
 *  - 缺失代理或其方法 → 对应控件禁用并在状态行提示，**不抛错**。
 *
 * DOM 契约（稳定，供验证按选择器定位）：
 *   [data-role="global-effects-section"]  根元素（class="pet-section pet-global-effects-section"）
 *   [data-role="global-effects-toggle"]   总开关 checkbox（文案「全局特效」）
 *   [data-role="global-effects-kind"]     类型 select（value：rain|none|snow|sakura|stars|notes）
 *   [data-role="global-effects-level"]    雨量 select（light|moderate|heavy|thunder）
 *   [data-role="global-effects-sound"]    雨声 checkbox
 *   [data-role="global-effects-status"]   状态行
 *
 * 主题：仅使用 .pet-* 通用类（颜色由父级 --pet-* 变量提供）与本模块前缀类做布局/折叠，
 *       不硬编码正文颜色，dark / beige 两主题均可读。
 */

// 入口注册本模块的 general.* 消息（幂等；i18n 核心缺失时由调用方回退中文）。
import './i18n.general.js';

const STYLE_ID = 'pet-global-effects-style';

const TEXT_TITLE = '全局特效';
const TEXT_KIND = '特效类型';
const TEXT_LEVEL = '雨量';
const TEXT_SOUND = '雨声音效';
const TEXT_HINT = '全局特效与下雨互斥：同一时刻只生效一种氛围特效';
const TEXT_UNAVAILABLE_ALL = '全局特效模块不可用';
const TEXT_UNAVAILABLE_RAIN = '雨效模块不可用';
const TEXT_UNAVAILABLE_EFFECTS = '特效模块不可用';
const TEXT_FAIL_PREFIX = '特效操作失败：';

/* ------------------------------------------------------------------ *
 * i18n 消费（C-I18N@1）：对 i18n 核心做动态/防御访问。
 *  - 静态依赖只有 './i18n.general.js'（注册消息），核心模块由它提供；
 *  - 这里用动态 import 取 API，失败时全部回退中文常量，绝不阻塞控件渲染。
 * ------------------------------------------------------------------ */
let i18nApi = null;
let i18nLoading = null;

/** 懒加载 i18n 核心 API（仅一次；失败缓存空结果，不反复重试）。 */
function loadI18n() {
  if (i18nLoading) return i18nLoading;
  i18nLoading = import('../i18n/index.js')
    .then((mod) => {
      i18nApi = mod && typeof mod === 'object' ? mod : null;
      return i18nApi;
    })
    .catch((err) => {
      console.warn(
        '[globalEffectsPanel] i18n 模块不可用，保留中文回退:',
        err && err.message ? err.message : err
      );
      i18nApi = null;
      return null;
    });
  return i18nLoading;
}

/** `{name}` 占位替换（回退文案使用；i18n 核心会自行处理其参数）。 */
function interpolateParams(text, params) {
  if (!params || typeof params !== 'object') return text == null ? '' : String(text);
  return String(text == null ? '' : text).replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
  ));
}

/**
 * 同步取词：核心未就绪 / 缺失 key / 抛错时回退中文 fallback。
 * 永不返回 undefined，也不向 UI 抛错。
 */
function tt(key, fallback, params) {
  const api = i18nApi;
  if (api && typeof api.t === 'function') {
    try {
      const value = api.t(key, params);
      if (typeof value === 'string' && value && value !== key) return value;
    } catch (err) {
      console.warn('[globalEffectsPanel] i18n 取词失败:', key, err);
    }
  }
  return interpolateParams(fallback, params);
}

/** 对已创建子树应用 data-i18n 属性（核心缺失时安全跳过）。 */
function applyI18nTo(rootEl) {
  if (!rootEl || !i18nApi || typeof i18nApi.applyI18n !== 'function') return;
  try {
    i18nApi.applyI18n(rootEl);
  } catch (err) {
    console.warn('[globalEffectsPanel] applyI18n 失败:', err);
  }
}

/**
 * 全局类型枚举：value 顺序固定为 rain|none|snow|sakura|stars|notes。
 * rain 映射到 rain 代理；其余映射到 effects 代理（none 表示两者皆关）。
 *
 * @typedef {'rain'|'none'|'snow'|'sakura'|'stars'|'notes'} GlobalKind
 * @typedef {'light'|'moderate'|'heavy'|'thunder'} RainLevel
 * @typedef {'none'|'snow'|'sakura'|'stars'|'notes'} EffectKind
 */
const GLOBAL_KINDS = Object.freeze([
  { value: 'rain', text: '雨', key: 'general.effects.rain' },
  { value: 'none', text: '无', key: 'general.effects.none' },
  { value: 'snow', text: '雪', key: 'general.effects.snow' },
  { value: 'sakura', text: '樱花', key: 'general.effects.sakura' },
  { value: 'stars', text: '群星', key: 'general.effects.stars' },
  { value: 'notes', text: '音符', key: 'general.effects.notes' }
]);

/** effects 代理支持的「非雨」类型（不含 rain；none 表示无特效）。 */
const EFFECT_KINDS = Object.freeze(['none', 'snow', 'sakura', 'stars', 'notes']);

/** 雨量四档（值与 rain 代理一致，顺序即下拉顺序）。 */
const RAIN_LEVELS = Object.freeze([
  { value: 'light', text: '小雨', key: 'general.effects.level.light' },
  { value: 'moderate', text: '中雨', key: 'general.effects.level.moderate' },
  { value: 'heavy', text: '大雨', key: 'general.effects.level.heavy' },
  { value: 'thunder', text: '雷雨', key: 'general.effects.level.thunder' }
]);

const DEFAULT_LEVEL = 'moderate';
/** 记忆类型初值：无持久化记录时回退「雨」。 */
const DEFAULT_MEMORY_KIND = 'rain';

/**
 * 「用户类型选择」持久化键：区分六种类型（含 rain 与 none）。
 * 根因：effects.kind 枚举不含 rain，选「雨」「无」都会被归一为 'none'，
 * 关闭态无法据 effects.kind 区分二者；故单独持久化用户明确选择的类型（R2.6）。
 */
const KIND_CHOICE_KEY = 'pet.effects.kindChoice';

/** 合法的用户类型选择白名单（与 GLOBAL_KINDS.value 一致）。 */
const KIND_CHOICE_VALUES = Object.freeze(['rain', 'none', 'snow', 'sakura', 'stars', 'notes']);

/** 校验用户类型选择是否合法。 */
function isValidKindChoice(value) {
  return typeof value === 'string' && KIND_CHOICE_VALUES.indexOf(value) !== -1;
}

/** 读取持久化的用户类型选择；缺失 / 非法 / localStorage 异常 → null。 */
function readKindChoice() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    const value = localStorage.getItem(KIND_CHOICE_KEY);
    return isValidKindChoice(value) ? value : null;
  } catch (err) {
    return null;
  }
}

/** 写入持久化的用户类型选择；非法值或 localStorage 异常 → 忽略（不抛错）。 */
function writeKindChoice(value) {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    if (!isValidKindChoice(value)) return;
    localStorage.setItem(KIND_CHOICE_KEY, value);
  } catch (err) {
    /* localStorage 不可用（隐私模式 / 配额满）时静默降级，不影响面板可用性 */
  }
}

/** rain / effects 代理必须实现的方法（缺任一即视为不可用）。 */
const RAIN_METHODS = ['getRainConfig', 'setRainEnabled', 'setRainLevel', 'setRainSoundEnabled'];
const EFFECTS_METHODS = ['getEffectsConfig', 'setEffectsEnabled', 'setEffectKind'];

/** 创建带类名与文本的元素。 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/** 把任意异常转为可读文案（代理层可能抛字符串或对象）。 */
function toErrorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return String(err);
}

/** 校验并归一雨量档位；非法值返回 null。 */
function normalizeLevel(value) {
  for (let i = 0; i < RAIN_LEVELS.length; i += 1) {
    if (RAIN_LEVELS[i].value === value) return value;
  }
  return null;
}

/** 校验并归一效果类型（不含 rain）；非法值返回 null。 */
function normalizeEffectKind(value) {
  for (let i = 0; i < EFFECT_KINDS.length; i += 1) {
    if (EFFECT_KINDS[i] === value) return value;
  }
  return null;
}

/** 校验全局类型（含 rain）；非法值返回 null。 */
function normalizeGlobalKind(value) {
  for (let i = 0; i < GLOBAL_KINDS.length; i += 1) {
    if (GLOBAL_KINDS[i].value === value) return value;
  }
  return null;
}

/** 注入本区块专属样式（幂等：已存在则跳过）。仅做布局与折叠，不涉及主题颜色。 */
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
  /* 折叠容器 / 行：flex 布局会覆盖 hidden 的默认 display:none，需显式声明 */
  .pet-global-effects-options { display: flex; flex-direction: column; gap: 6px; }
  .pet-global-effects-options[hidden] { display: none; }
  .pet-global-effects-row[hidden] { display: none; }
  /* 不可用态：仅叠加降透明度，不覆盖既有 .pet-switch / .pet-select 规则 */
  .pet-global-effects-switch[data-disabled="1"] { opacity: 0.45; cursor: not-allowed; }
  `;
  document.head.appendChild(style);
}

/**
 * @typedef {Object} GlobalEffectsPanelDeps
 * @property {object} [rain]      需实现 getRainConfig / setRainEnabled / setRainLevel / setRainSoundEnabled
 * @property {object} [effects]   需实现 getEffectsConfig / setEffectsEnabled / setEffectKind
 * @property {(patch: {enabled?: boolean, kind?: string, level?: string, soundEnabled?: boolean}) => void} [onChange]
 *                                配置变化回调（宿主据此持久化或额外通知）
 * @property {(msg: string, state?: 'info'|'ok'|'error') => void} [setStatus]
 *                                外部状态行回调（缺省写入本区块状态行）
 */

/**
 * 创建「全局特效」设置区块。
 *
 * @param {GlobalEffectsPanelDeps} deps
 * @returns {{
 *   element: HTMLElement,
 *   refresh: () => void,
 *   setConfig: (cfg: { rain?: object, effects?: object }) => void,
 *   destroy: () => void
 * }}
 */
export function createGlobalEffectsPanel(deps) {
  const cfg = deps && typeof deps === 'object' ? deps : {};
  const rain = cfg.rain && typeof cfg.rain === 'object' ? cfg.rain : null;
  const effects = cfg.effects && typeof cfg.effects === 'object' ? cfg.effects : null;
  const onChange = typeof cfg.onChange === 'function' ? cfg.onChange : null;
  const externalSetStatus = typeof cfg.setStatus === 'function' ? cfg.setStatus : null;

  // 代理可用性：缺对象或缺任一必需方法 → 对应能力不可用（控件禁用，不抛错）。
  const rainAvailable = RAIN_METHODS.every((name) => !!rain && typeof rain[name] === 'function');
  const effectsAvailable = EFFECTS_METHODS.every((name) => !!effects && typeof effects[name] === 'function');
  const noneAvailable = !rainAvailable && !effectsAvailable;

  ensureStyle();

  // ---------------- DOM 结构 ----------------

  const root = el('div', 'pet-section pet-global-effects-section');
  root.dataset.role = 'global-effects-section';

  // 总开关行：label 包裹 checkbox，整行可点
  const toggleLabel = el('label', 'pet-switch pet-global-effects-switch');
  const toggleBox = el('input');
  toggleBox.type = 'checkbox';
  toggleBox.dataset.role = 'global-effects-toggle';
  toggleBox.title = tt('general.effects.toggleTitle', '开启或关闭全局特效');
  toggleBox.setAttribute('data-i18n-title', 'general.effects.toggleTitle');
  toggleLabel.appendChild(toggleBox);
  const toggleText = el('span', undefined, tt('general.effects.toggle', TEXT_TITLE));
  toggleText.setAttribute('data-i18n', 'general.effects.toggle');
  toggleLabel.appendChild(toggleText);

  // 折叠配置容器
  const optionsEl = el('div', 'pet-global-effects-options');

  // 类型行
  const kindRow = el('div', 'pet-row');
  const kindLabel = el('span', 'pet-label', tt('general.effects.type', TEXT_KIND));
  kindLabel.setAttribute('data-i18n', 'general.effects.type');
  kindRow.appendChild(kindLabel);
  const kindSelect = el('select', 'pet-select');
  kindSelect.dataset.role = 'global-effects-kind';
  kindSelect.setAttribute('aria-label', tt('general.effects.kindAria', TEXT_KIND + '选择列表'));
  kindSelect.setAttribute('data-i18n-aria-label', 'general.effects.kindAria');
  kindSelect.title = tt('general.effects.kindTitle', '选择全局特效类型');
  kindSelect.setAttribute('data-i18n-title', 'general.effects.kindTitle');
  /** @type {Record<string, HTMLOptionElement>} 便于按 value 检索并单独禁用 */
  const kindOptions = Object.create(null);
  for (let i = 0; i < GLOBAL_KINDS.length; i += 1) {
    const item = GLOBAL_KINDS[i];
    const option = el('option', undefined, tt(item.key, item.text));
    option.value = item.value;
    option.setAttribute('data-i18n', item.key);
    kindOptions[item.value] = option;
    kindSelect.appendChild(option);
  }
  kindSelect.value = 'rain';
  kindRow.appendChild(kindSelect);

  // 雨量行（仅雨类型可见）
  const levelRow = el('div', 'pet-row pet-global-effects-row');
  const levelLabel = el('span', 'pet-label', tt('general.effects.level', TEXT_LEVEL));
  levelLabel.setAttribute('data-i18n', 'general.effects.level');
  levelRow.appendChild(levelLabel);
  const levelSelect = el('select', 'pet-select');
  levelSelect.dataset.role = 'global-effects-level';
  levelSelect.setAttribute('aria-label', tt('general.effects.levelAria', TEXT_LEVEL + '选择列表'));
  levelSelect.setAttribute('data-i18n-aria-label', 'general.effects.levelAria');
  levelSelect.title = tt('general.effects.levelTitle', '选择下雨的雨量档位');
  levelSelect.setAttribute('data-i18n-title', 'general.effects.levelTitle');
  for (let i = 0; i < RAIN_LEVELS.length; i += 1) {
    const item = RAIN_LEVELS[i];
    const option = el('option', undefined, tt(item.key, item.text));
    option.value = item.value;
    option.setAttribute('data-i18n', item.key);
    levelSelect.appendChild(option);
  }
  levelSelect.value = DEFAULT_LEVEL;
  levelRow.appendChild(levelSelect);

  // 雨声行（仅雨类型可见）
  const soundLabel = el('label', 'pet-switch pet-global-effects-switch pet-global-effects-row');
  const soundBox = el('input');
  soundBox.type = 'checkbox';
  soundBox.dataset.role = 'global-effects-sound';
  soundBox.title = tt('general.effects.soundTitle', '开启或关闭雨声音效');
  soundBox.setAttribute('data-i18n-title', 'general.effects.soundTitle');
  soundLabel.appendChild(soundBox);
  const soundText = el('span', undefined, tt('general.effects.sound', TEXT_SOUND));
  soundText.setAttribute('data-i18n', 'general.effects.sound');
  soundLabel.appendChild(soundText);

  optionsEl.appendChild(kindRow);
  optionsEl.appendChild(levelRow);
  optionsEl.appendChild(soundLabel);

  // 状态行（运行态文本不设 data-i18n，避免语言切换覆盖操作/错误提示）
  const statusEl = el('div', 'pet-status', tt('general.effects.hint', TEXT_HINT));
  statusEl.dataset.role = 'global-effects-status';

  root.appendChild(toggleLabel);
  root.appendChild(optionsEl);
  root.appendChild(statusEl);

  // ---------------- 内部状态 ----------------

  let destroyed = false;

  /**
   * UI 状态（呈现真值）。副作用只发生在事件处理器中，render() 只做纯渲染。
   * @type {{enabled: boolean, kind: GlobalKind, level: RainLevel, soundEnabled: boolean}}
   */
  const state = {
    enabled: false,
    kind: 'rain',
    level: DEFAULT_LEVEL,
    soundEnabled: false
  };

  /** 用户类型选择（六值：rain/none/snow/sakura/stars/notes）；初值读持久化，缺失回退「雨」。 */
  let memoryKind = readKindChoice() || DEFAULT_MEMORY_KIND;

  /** 最近一次通过 setConfig 收到的 rain / effects 配置（分别保存，避免互相覆盖）。 */
  let lastRainCfg = null;
  let lastEffectsCfg = null;

  /** 状态行是否仍为默认「互斥说明」（语言切换时需按当前语言重译） */
  let statusIsDefault = true;

  /** 输出提示：同时写入本地状态行与外部 setStatus（外部异常被吞掉）。 */
  function publishStatus(message, statusKind) {
    const text = message == null ? '' : String(message);
    statusIsDefault = false;
    statusEl.textContent = text;
    if (statusKind) statusEl.dataset.state = statusKind;
    if (externalSetStatus) {
      try {
        externalSetStatus(text, statusKind);
      } catch (err) {
        console.warn('[globalEffectsPanel] setStatus 回调失败:', err);
      }
    }
  }

  /** 通知宿主配置已变化；回调异常（含 Promise reject）只记录，不影响可用性。 */
  function emitChange(patch) {
    if (!onChange || destroyed) return;
    try {
      const ret = onChange(patch);
      if (ret && typeof ret.then === 'function') {
        ret.catch((err) => console.warn('[globalEffectsPanel] onChange 回调失败:', err));
      }
    } catch (err) {
      console.warn('[globalEffectsPanel] onChange 回调失败:', err);
    }
  }

  // ---------------- 代理写入（安全封装，失败不抛错） ----------------

  /** 调用 rain 代理方法；失败时写状态行但不抛错。 */
  function callRain(method, arg) {
    if (!rainAvailable) return false;
    try {
      rain[method](arg);
      return true;
    } catch (err) {
      console.warn('[globalEffectsPanel] 雨效调用失败:', method, err);
      publishStatus(tt('general.effects.failPrefix', TEXT_FAIL_PREFIX) + toErrorMessage(err), 'error');
      return false;
    }
  }

  /** 调用 effects 代理方法；失败时写状态行但不抛错。 */
  function callEffects(method, arg) {
    if (!effectsAvailable) return false;
    try {
      effects[method](arg);
      return true;
    } catch (err) {
      console.warn('[globalEffectsPanel] 特效调用失败:', method, err);
      publishStatus(tt('general.effects.failPrefix', TEXT_FAIL_PREFIX) + toErrorMessage(err), 'error');
      return false;
    }
  }

  /**
   * 依据 state.enabled + state.kind 向代理下发互斥生效指令（行为表）。
   * 只负责写代理，不渲染；顺序固定为 rain 先、effects 后。
   */
  function applyCurrentEffect() {
    if (!state.enabled) {
      // 总开关关：两者停止；不修改 effects.kind（保留类型记忆）。
      callRain('setRainEnabled', false);
      callEffects('setEffectsEnabled', false);
      return;
    }

    const kind = state.kind;
    if (kind === 'rain') {
      // 开 + 雨：仅启用下雨（并同步档位/音效）→ 关闭氛围特效并归零类型。
      callRain('setRainEnabled', true);
      callRain('setRainLevel', state.level);
      callRain('setRainSoundEnabled', state.soundEnabled === true);
      callEffects('setEffectsEnabled', false);
      callEffects('setEffectKind', 'none');
    } else if (kind === 'none') {
      // 开 + 无：不启用任何氛围特效。
      callRain('setRainEnabled', false);
      callEffects('setEffectsEnabled', false);
      callEffects('setEffectKind', 'none');
    } else {
      // 开 + 雪/樱花/群星/音符：仅启用对应特效 → 关闭下雨。
      callRain('setRainEnabled', false);
      callEffects('setEffectsEnabled', true);
      callEffects('setEffectKind', kind);
    }
  }

  // ---------------- 渲染 ----------------

  /** 依据代理可用性刷新禁用态与状态行（缺失能力时给出可读提示）。 */
  function renderAvailability() {
    if (noneAvailable) {
      root.dataset.disabled = '1';
      toggleBox.disabled = true;
      kindSelect.disabled = true;
      toggleLabel.dataset.disabled = '1';
      levelSelect.disabled = true;
      soundBox.disabled = true;
      soundLabel.dataset.disabled = '1';
      publishStatus(tt('general.effects.unavailable.all', TEXT_UNAVAILABLE_ALL), 'error');
      return;
    }

    root.dataset.disabled = '0';
    toggleBox.disabled = false;
    kindSelect.disabled = false;
    toggleLabel.dataset.disabled = '0';

    // 单类型不可用：禁用对应 option，避免用户选中后无法生效。
    if (kindOptions.rain) kindOptions.rain.disabled = !rainAvailable;
    if (kindOptions.snow) kindOptions.snow.disabled = !effectsAvailable;
    if (kindOptions.sakura) kindOptions.sakura.disabled = !effectsAvailable;
    if (kindOptions.stars) kindOptions.stars.disabled = !effectsAvailable;
    if (kindOptions.notes) kindOptions.notes.disabled = !effectsAvailable;

    // 雨量/音效仅依赖 rain 代理。
    levelSelect.disabled = !rainAvailable;
    soundBox.disabled = !rainAvailable;
    soundLabel.dataset.disabled = rainAvailable ? '0' : '1';

    // 状态行：仅在对应能力缺失时给出提示，正常时保留操作提示/默认 hint。
    if (!rainAvailable) {
      publishStatus(tt('general.effects.unavailable.rain', TEXT_UNAVAILABLE_RAIN), 'error');
    } else if (!effectsAvailable) {
      publishStatus(tt('general.effects.unavailable.effects', TEXT_UNAVAILABLE_EFFECTS), 'error');
    }
  }

  /** 纯渲染：把 state 映射到控件（不写代理、不改状态）。 */
  function render() {
    toggleBox.checked = state.enabled === true;
    kindSelect.value = state.kind;
    levelSelect.value = state.level;
    soundBox.checked = state.soundEnabled === true;

    // R2.1/R2.2：总开关关闭时仅显示总开关，隐藏整个子控件容器；
    // 打开后展开，其中雨量/音效仍仅在 kind === 'rain' 时可见。
    // 采用 hidden（CSS 已显式 display:none）而非删节点，保证事件绑定不被破坏。
    const expanded = state.enabled === true;
    optionsEl.hidden = !expanded;
    toggleBox.setAttribute('aria-expanded', expanded ? 'true' : 'false');

    // 仅雨类型显示雨量/音效控件（关闭态也保持该派生关系，隐藏容器已覆盖）。
    const rainRowVisible = state.kind === 'rain';
    levelRow.hidden = !rainRowVisible;
    soundLabel.hidden = !rainRowVisible;

    renderAvailability();
  }

  // ---------------- 状态推导 / 回显 ----------------

  /**
   * 由 rain / effects 配置推导 UI 状态（纯函数式赋值到 state，不写代理）。
   *
   * 关键：`effects` 上报可能滞后于用户刚切换的类型（如开启 snow 时下拉改「无」，
   * 主窗仍上报旧的 `effects.enabled=true, kind='snow'`）。因此**持久真值 kindChoice 优先**：
   *  - memoryKind 始终以 kindChoice（readKindChoice）为准，绝不被滞后上报的 fxKind 覆盖；
   *  - 计算 state.kind 时，若存在合法 kindChoice 且与上报类型不一致，以 kindChoice 为准；
   *  - 仅当无合法 kindChoice 时才回退上报的 fxKind / 默认值。
   *
   * @param {object|null} r  rain 配置 {enabled,level,soundEnabled}
   * @param {object|null} e  effects 配置 {enabled,kind}
   */
  function applyDerived(r, e) {
    const rainOn = !!(r && r.enabled === true);
    const fxKind = normalizeEffectKind(e && e.kind);
    const fxOn = !!(e && e.enabled === true) && fxKind !== 'none';

    // 持久真值为准：用户明确的类型选择（kindChoice）不被滞后上报覆盖。
    const choice = readKindChoice();
    if (choice) memoryKind = choice;

    if (rainOn) {
      state.enabled = true;
      // 用户刚切到非雨类型但主窗仍滞后上报下雨时，以 choice 为准，避免回显旧「雨」。
      state.kind = choice && choice !== 'rain' ? choice : 'rain';
      if (!choice) memoryKind = 'rain';
    } else if (fxOn) {
      state.enabled = true;
      // 用户刚切「无」但主窗仍滞后上报旧特效（如 snow）：以 kindChoice 为准显示，避免回显旧类型。
      state.kind = choice && choice !== fxKind ? choice : fxKind;
      if (!choice) memoryKind = fxKind;
    } else {
      // 两者均未激活（关闭态）：以持久化的「用户类型选择」memoryKind 回显，含 none，不得回退 rain。
      // 原因：effects.kind 枚举不含 rain，选「雨」「无」都会被归为 none，无法据 effects.kind 区分；
      // 故关闭态统一使用 memoryKind（其来源为 readKindChoice / handleKindChange 写入，R2.6）。
      state.enabled = false;
      state.kind = memoryKind || DEFAULT_MEMORY_KIND;
    }

    if (r && typeof r === 'object') {
      const lv = normalizeLevel(r.level);
      if (lv) state.level = lv;
      if (typeof r.soundEnabled === 'boolean') state.soundEnabled = r.soundEnabled;
    }
  }

  /**
   * 用给定配置同步控件显示（只渲染，不调用写入方法）。
   * 支持分别传入 rain / effects，内部各自缓存并综合推导，避免互相覆盖。
   *
   * @param {{rain?: object, effects?: object}|null} nextCfg
   */
  function setConfig(nextCfg) {
    if (destroyed) return;
    if (!nextCfg || typeof nextCfg !== 'object') {
      console.warn('[globalEffectsPanel] setConfig 收到非法配置，保持当前显示');
      return;
    }
    if (nextCfg.rain && typeof nextCfg.rain === 'object') {
      lastRainCfg = { ...(lastRainCfg || {}), ...nextCfg.rain };
    }
    if (nextCfg.effects && typeof nextCfg.effects === 'object') {
      lastEffectsCfg = { ...(lastEffectsCfg || {}), ...nextCfg.effects };
    }
    applyDerived(lastRainCfg, lastEffectsCfg);
    render();
  }

  /** 重新读取两个代理运行态并同步控件；读取失败按「无变化」降级。 */
  function refresh() {
    if (destroyed) return;

    let r = null;
    let e = null;
    if (rainAvailable) {
      try {
        r = rain.getRainConfig();
      } catch (err) {
        console.warn('[globalEffectsPanel] 读取雨效配置失败:', err && err.message);
      }
    }
    if (effectsAvailable) {
      try {
        e = effects.getEffectsConfig();
      } catch (err) {
        console.warn('[globalEffectsPanel] 读取特效配置失败:', err && err.message);
      }
    }

    // 把代理读回的值同步进缓存，保证后续 setConfig 合并语义一致。
    if (r && typeof r === 'object') lastRainCfg = { ...(lastRainCfg || {}), ...r };
    if (e && typeof e === 'object') lastEffectsCfg = { ...(lastEffectsCfg || {}), ...e };

    applyDerived(lastRainCfg, lastEffectsCfg);
    render();
  }

  // ---------------- 事件处理 ----------------

  /** 总开关：勾选/取消 → 下发互斥生效 → 通知 → 渲染。 */
  function handleToggleChange() {
    if (destroyed || noneAvailable) return;
    state.enabled = toggleBox.checked === true;
    applyCurrentEffect();
    emitChange({ enabled: state.enabled });
    render();
  }

  /** 类型切换：更新记忆并要求按当前开关态生效。 */
  function handleKindChange() {
    if (destroyed || noneAvailable) return;
    const kind = normalizeGlobalKind(kindSelect.value);
    if (!kind) {
      render();
      return;
    }
    // 选中不可用类型：保持显示选择但不激活，并给出提示。
    if (kind === 'rain' && !rainAvailable) {
      state.kind = kind;
      render();
      publishStatus(tt('general.effects.unavailable.rain', TEXT_UNAVAILABLE_RAIN), 'error');
      return;
    }
    if (kind !== 'rain' && kind !== 'none' && !effectsAvailable) {
      state.kind = kind;
      render();
      publishStatus(tt('general.effects.unavailable.effects', TEXT_UNAVAILABLE_EFFECTS), 'error');
      return;
    }

    state.kind = kind;
    // 记录用户明确的类型选择（含 none / rain）并持久化，供关闭态重开/重启回显（R2.6）。
    memoryKind = kind;
    writeKindChoice(kind);

    // 仅在总开关开启时才真正切换生效特效；关闭时仍将所选类型写入 effects 配置，
    // 以便主窗口持久化「最后一次类型选择」供下次开启/重启回显（R2.5/R2.6）。
    if (state.enabled) {
      applyCurrentEffect();
      emitChange({ enabled: state.enabled, kind });
    } else {
      // 关闭态切换类型：effects.setEffectKind 仅改 kind、不改 enabled（安全），
      // 使主窗口 effects 配置持久化该 kind；否则关闭/重开设置窗或重启会丢失最后选择的类型。
      // 注意：kind='rain' 同样写入（effects.kind 记为 rain 作为记忆），
      // 开启时现有 applyCurrentEffect 逻辑会正确转入雨。缺失该方法时安全跳过、不抛错。
      if (effects && typeof effects.setEffectKind === 'function') {
        try {
          effects.setEffectKind(kind);
        } catch (err) {
          console.warn('[globalEffectsPanel] 关闭态写入类型记忆失败:', err);
          publishStatus(tt('general.effects.failPrefix', TEXT_FAIL_PREFIX) + toErrorMessage(err), 'error');
        }
      }
      emitChange({ kind });
    }
    render();
  }

  /** 雨量：仅雨类型且开启时下发，否则只更新 UI 记忆。 */
  function handleLevelChange() {
    if (destroyed || noneAvailable) return;
    const level = normalizeLevel(levelSelect.value);
    if (!level) {
      render();
      return;
    }
    state.level = level;
    const active = state.enabled === true && state.kind === 'rain';
    if (active) {
      callRain('setRainLevel', level);
      emitChange({ level });
    }
    render();
  }

  /** 雨声：仅雨类型且开启时下发，否则只更新 UI 记忆。 */
  function handleSoundChange() {
    if (destroyed || noneAvailable) return;
    state.soundEnabled = soundBox.checked === true;
    const active = state.enabled === true && state.kind === 'rain';
    if (active) {
      callRain('setRainSoundEnabled', state.soundEnabled);
      emitChange({ soundEnabled: state.soundEnabled });
    }
    render();
  }

  // ---------------- 绑定与初始渲染 ----------------

  toggleBox.addEventListener('change', handleToggleChange);
  kindSelect.addEventListener('change', handleKindChange);
  levelSelect.addEventListener('change', handleLevelChange);
  soundBox.addEventListener('change', handleSoundChange);

  if (noneAvailable) {
    render();
  } else {
    // 初始按两个代理运行态回显
    refresh();
  }

  // i18n：核心就绪后翻译已创建的静态文案，并订阅语言变化。
  // 运行态状态行不参与 applyI18n（避免语言切换覆盖操作/错误提示），仅重渲染派生显示。
  let unsubscribeLanguage = null;
  loadI18n().then((mod) => {
    if (destroyed) return;
    applyI18nTo(root);
    // i18n 核心为异步懒加载：首帧状态行可能仍为中文回退，此处按当前语言重译默认说明
    if (statusIsDefault) {
      statusEl.textContent = tt('general.effects.hint', TEXT_HINT);
    }
    if (mod && typeof mod.onLanguageChange === 'function') {
      try {
        unsubscribeLanguage = mod.onLanguageChange(() => {
          if (destroyed) return;
          applyI18nTo(root);
          render();
          if (statusIsDefault) {
            statusEl.textContent = tt('general.effects.hint', TEXT_HINT);
          }
        });
      } catch (err) {
        console.warn('[globalEffectsPanel] 订阅语言变化失败:', err);
      }
    }
  });

  /** 幂等销毁：解绑事件并移除 DOM（样式表保留，供其它实例复用）。 */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (typeof unsubscribeLanguage === 'function') {
      try {
        unsubscribeLanguage();
      } catch (err) {
        console.warn('[globalEffectsPanel] 取消语言订阅失败:', err);
      }
      unsubscribeLanguage = null;
    }
    toggleBox.removeEventListener('change', handleToggleChange);
    kindSelect.removeEventListener('change', handleKindChange);
    levelSelect.removeEventListener('change', handleLevelChange);
    soundBox.removeEventListener('change', handleSoundChange);
    if (root.parentNode) root.parentNode.removeChild(root);
    else if (typeof root.remove === 'function') root.remove();
  }

  return {
    element: root,
    refresh,
    setConfig,
    destroy
  };
}

export default createGlobalEffectsPanel;