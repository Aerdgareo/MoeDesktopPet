/**
 * settingsPanel.js —— 桌宠设置面板（DOM 浮层）
 *
 * 设计约束：
 *  - 页面整体透明，面板自带半透明底（不污染人物后方区域）；
 *  - 固定在屏幕右下角，避免遮挡底部居中的角色；
 *  - 模型列表可滚动；面板可通过标题栏拖动；
 *  - 提供 isPointerOverUI(x,y)，与交互层联动实现「鼠标悬停面板时窗口可点」。
 *
 * 能力项：缩放滑条、模型切换列表、置顶开关、穿透开关、导入模型、退出、关闭。
 *
 * 区块挂载（本文件只做「创建 + 挂载 + 透传」，区块内部逻辑在各自模块）：
 *  - ui/globalEffectsPanel.js 全局特效（雨/无/雪/樱花/群星/音符 单一入口，R2）
 *  - ui/instancePanel.js      已显示模型（T8）
 *  - ui/importRootPanel.js    模型存放目录（T2）
 * 旧 ui/rainPanel.js / ui/effectsPanel.js 保留文件但通用页不再挂载（C-GLOBAL-EFFECTS-PANEL@1）。
 * 另：模型条目提供「＋以新实例显示」（调用 deps.onAddInstance）。
 */

// 入口注册通用页 general.* 消息（T2 / C-I18N@1 消费侧；幂等）。
import './i18n.general.js';

const STYLE_ID = 'pet-settings-style';

/* ------------------------------------------------------------------ *
 * i18n 消费（C-I18N@1）：对 i18n 核心做动态/防御访问。
 *  - 静态依赖仅 './i18n.general.js'（负责 registerMessages）；
 *  - 核心 API 用动态 import 获取，缺失/失败时所有文案回退原中文，不阻塞面板。
 * ------------------------------------------------------------------ */
let i18nApi = null;
let i18nLoading = null;

/** 懒加载 i18n 核心 API（模块级缓存；失败只回退，不抛错）。 */
function loadI18n() {
  if (i18nLoading) return i18nLoading;
  i18nLoading = import('../i18n/index.js')
    .then((mod) => {
      i18nApi = mod && typeof mod === 'object' ? mod : null;
      return i18nApi;
    })
    .catch((err) => {
      console.warn(
        '[settingsPanel] i18n 模块不可用，保留中文回退:',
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
function t(key, fallback, params) {
  const api = i18nApi;
  if (api && typeof api.t === 'function') {
    try {
      const value = api.t(key, params);
      if (typeof value === 'string' && value && value !== key) return value;
    } catch (err) {
      console.warn('[settingsPanel] i18n 取词失败:', key, err);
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
    console.warn('[settingsPanel] applyI18n 失败:', err);
  }
}

/** 给元素挂 data-i18n 并写入当前（或回退）文案。 */
function localizeText(node, key, fallback) {
  if (!node) return;
  node.setAttribute('data-i18n', key);
  node.textContent = t(key, fallback);
}

/** 给元素挂 data-i18n-title（tooltip）。 */
function localizeTitle(node, key, fallback) {
  if (!node) return;
  node.setAttribute('data-i18n-title', key);
  node.title = t(key, fallback);
}

/** 注入面板专用样式（幂等） */
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
  /* 主题化（C-THEME@1.5）：颜色一律消费 --pet-* 别名（settings.css 定义），
     第二参数保留原深色作为 fallback —— 主桌宠窗口（无主题变量）外观保持不变。 */
  .pet-panel, .pet-panel * { box-sizing: border-box; }

  .pet-panel {
    position: fixed;
    right: 16px;
    bottom: 16px;
    width: 272px;
    max-height: calc(100vh - 36px);   /* 尽量延长背景以容纳全部按钮；仍超高时面板内滚动 */
    overflow-y: auto;          /* 内容超出时在面板内滚动，绝不让按钮溢出背景 */
    overflow-x: hidden;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 12px 14px;
    border-radius: 14px;
    background: var(--pet-panel-bg, rgba(18, 20, 28, 0.74));
    border: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.14));
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    color: var(--pet-text, #e8e8f0);
    font-size: 12px;
    line-height: 1.5;
    z-index: 9998;
    user-select: none;
  }
  .pet-panel[hidden] { display: none; }

  .pet-panel__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: move;
  }
  .pet-panel__title { font-size: 13px; font-weight: 600; letter-spacing: 0.5px; }
  .pet-panel__close {
    width: 22px; height: 22px; line-height: 20px; text-align: center;
    border-radius: 6px; cursor: pointer;
    background: var(--overlay-weak, rgba(255, 255, 255, 0.08));
    border: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.12));
    color: var(--pet-text, #e8e8f0); font-size: 13px; padding: 0;
  }
  .pet-panel__close:hover { background: var(--pet-danger-border, rgba(255, 90, 90, 0.35)); }

  .pet-section { display: flex; flex-direction: column; gap: 6px; flex: 0 0 auto; }
  /* 竖向分区内的直接子元素不参与弹性压缩（否则按钮会被压扁 → 只剩文字可点） */
  .pet-section > * { flex: 0 0 auto; }
  /* 直接位于分区内的「整行按钮」：占满宽度，整个按钮盒都可点击 */
  .pet-section > .pet-btn { width: 100%; }
  .pet-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .pet-label { color: var(--pet-text-dim, #b9bccb); }
  .pet-value { color: var(--pet-text, #e8e8f0); font-variant-numeric: tabular-nums; }
  /* 长路径：单行省略，避免撑破固定宽度面板（完整路径经 title 提示） */
  .pet-path { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .pet-range { width: 100%; accent-color: var(--accent, #5b9dff); }

  .pet-list {
    max-height: 168px;
    overflow-y: auto;
    border-radius: 10px;
    border: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.1));
    background: var(--surface-sunken, rgba(0, 0, 0, 0.18));
  }
  .pet-list::-webkit-scrollbar { width: 8px; }
  .pet-list::-webkit-scrollbar-thumb { background: var(--overlay-strong, rgba(255,255,255,0.22)); border-radius: 4px; }
  .pet-list::-webkit-scrollbar-track { background: transparent; }

  /* 模型条目行：可点区域 + 可选「删除」小按钮并排 */
  .pet-list__row { display: flex; align-items: center; }
  .pet-list__item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    flex: 1 1 auto; min-width: 0; padding: 7px 10px; cursor: pointer;
    background: transparent; border: 0; color: var(--pet-text, #dfe2ec);
    font-size: 12px; text-align: left;
  }
  .pet-list__item:hover { background: var(--pet-item-hover, rgba(255, 255, 255, 0.07)); }
  .pet-list__item.is-active {
    background: var(--pet-item-active-bg, rgba(91, 157, 255, 0.22));
    color: var(--pet-item-active-text, #fff);
  }
  .pet-list__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pet-list__row .pet-btn--mini { flex: none; margin: 0 6px 0 4px; }
  .pet-list__row .pet-btn--mini.is-armed { background: var(--pet-danger-border, rgba(255, 90, 90, 0.42)); }
  /* B3 徽标高对比配色：使用不透明底色，故文字/背景对比度只取决于自身前景/背景，
     不受所在行（默认行/激活行 --overlay-active）影响。
     - dark ：--pet-badge-bg #cfd8ec / --pet-badge-text #131c30 → 11.88:1
     - beige：--pet-badge-bg #E8E0D6 / --pet-badge-text #4A3B2F → 8.21:1
     - 外源(dark) ：--pet-badge-source-bg #ffd591 / --pet-badge-source-text #3a2a00 → 10.04:1
     - 外源(beige)：--pet-badge-source-bg #FBF3E3 / --pet-badge-source-text #7A5A1E → 5.75:1
     主桌宠窗口无 data-theme，落到 .pet-panel 默认（dark）取值。 */
  .pet-panel {
    --pet-badge-bg: #cfd8ec;
    --pet-badge-text: #131c30;
    --pet-badge-source-bg: #ffd591;
    --pet-badge-source-text: #3a2a00;
  }
  :root[data-theme="beige"] .pet-panel {
    --pet-badge-bg: #E8E0D6;
    --pet-badge-text: #4A3B2F;
    --pet-badge-source-bg: #FBF3E3;
    --pet-badge-source-text: #7A5A1E;
  }
  .pet-list__badge {
    flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10px;
    background: var(--pet-badge-bg, #cfd8ec); color: var(--pet-badge-text, #131c30);
  }
  /* 「外源」徽标：标记该模型来自外部文件夹引用（不随程序分发、不可删除） */
  .pet-list__badge--source {
    background: var(--pet-badge-source-bg, #ffd591);
    color: var(--pet-badge-source-text, #3a2a00);
  }
  .pet-list__empty { padding: 10px; color: var(--pet-text-dim, #9aa0b3); text-align: center; }

  .pet-select {
    width: 100%; padding: 6px 8px; border-radius: 9px;
    background: var(--pet-input-bg, rgba(0, 0, 0, 0.28));
    border: 1px solid var(--pet-input-border, rgba(255, 255, 255, 0.14));
    color: var(--pet-text, #e8e8f0); font-size: 12px;
  }
  .pet-select:disabled { opacity: 0.5; cursor: not-allowed; }
  .pet-select option {
    background: var(--pet-select-bg, #12141c);
    color: var(--pet-text, #e8e8f0);
  }

  .pet-switch { display: flex; align-items: center; gap: 8px; cursor: pointer; }
  .pet-switch input { width: 15px; height: 15px; accent-color: var(--accent, #5b9dff); }
  .pet-switch[data-disabled="1"] { opacity: 0.45; cursor: not-allowed; }

  .pet-btn {
    flex: 1; padding: 7px 10px; border-radius: 9px; cursor: pointer;
    background: var(--pet-item-active-bg, rgba(91, 157, 255, 0.22));
    border: 1px solid var(--focus-ring, rgba(91, 157, 255, 0.45));
    color: var(--pet-item-active-text, #e8f0ff); font-size: 12px;
    white-space: nowrap; text-align: center;
  }
  /* 悬停用亮度提亮而非固定色叠加：两种主题下均不会造成文字与底色对比度反转 */
  .pet-btn:hover { filter: brightness(1.12); }
  .pet-btn:disabled {
    opacity: 0.4; cursor: not-allowed;
    background: var(--overlay-weak, rgba(255,255,255,0.06));
    border-color: var(--pet-panel-border, rgba(255,255,255,0.12));
  }
  .pet-btn--danger {
    background: var(--pet-danger-bg, rgba(255, 90, 90, 0.2));
    border-color: var(--pet-danger-border, rgba(255, 90, 90, 0.45));
    color: var(--pet-danger-text, #ffdede);
  }
  .pet-btn--danger:hover { filter: brightness(1.15); }
  /* 行内「删除」小按钮：不参与 flex 伸展，文字不截断 */
  .pet-btn--mini { flex: none; padding: 4px 8px; font-size: 11px; border-radius: 7px; }

  /* 外部地址列表：行内展示路径（单行省略）+ 删除按钮，防溢出 */
  .pet-extlist {
    display: flex; flex-direction: column;
    border-radius: 10px; overflow: hidden;
    border: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.1));
    background: var(--surface-sunken, rgba(0, 0, 0, 0.18));
  }
  .pet-extlist[hidden] { display: none; }
  .pet-extrow {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 8px;
  }
  .pet-extrow + .pet-extrow { border-top: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.08)); }
  .pet-extpath {
    flex: 1 1 auto; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--pet-text, #dfe2ec);
  }

  .pet-status { color: var(--pet-text-dim, #9aa0b3); font-size: 11px; word-break: break-all; }

  .pet-fab {
    position: fixed; right: 16px; bottom: 16px; width: 40px; height: 40px;
    border-radius: 50%; cursor: pointer; z-index: 9998;
    background: var(--pet-panel-bg, rgba(18, 20, 28, 0.74));
    border: 1px solid var(--pet-panel-border, rgba(255, 255, 255, 0.16));
    color: var(--pet-text, #e8e8f0); font-size: 18px; line-height: 1;
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.3);
  }
  .pet-fab:hover { background: var(--pet-item-active-bg, rgba(91, 157, 255, 0.3)); }
  .pet-fab[hidden] { display: none; }

  /* 雨效区块的折叠容器（T7 自带该规则，此处仅兜底）：flex 布局会覆盖 hidden 的默认 display:none */
  .pet-rain-options[hidden] { display: none; }
  /* 其他全屏特效区块的折叠容器（自带该规则，此处仅兜底） */
  .pet-effects-options[hidden] { display: none; }
  `;
  document.head.appendChild(style);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/** 面板拖拽时至少需保留的可见面积比例（低于此值将缓动回弹，避免被"拖没"） */
const MIN_VISIBLE_RATIO = 0.06;

/** 同显模型实例上限的默认值（与实例区块保持一致） */
const DEFAULT_INSTANCE_LIMIT = 6;

/**
 * 归一「同显实例上限」：仅接受 ≥1 的有限数，其余回退到 fallback。
 *
 * @param {*} value
 * @param {number} [fallback=DEFAULT_INSTANCE_LIMIT]
 * @returns {number}
 */
function normalizeLimit(value, fallback = DEFAULT_INSTANCE_LIMIT) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

/** 计算某一维度在窗口 [0, max] 裁剪后的可见长度 */
function visibleLength(pos, len, max) {
  const start = Math.max(pos, 0);
  const end = Math.min(pos + len, max);
  return Math.max(0, end - start);
}

/** 使该维度「完全」落入窗口的贴边位置（回弹候选之一） */
function fitAxis(pos, len, max) {
  if (pos < 0) return 0;
  if (pos + len > max) return max - len;
  return pos;
}

/** 调整该维度位置，使可见长度不低于 need（允许面板继续越界，故不做硬钳制） */
function ensureAxisVisible(pos, len, max, need) {
  if (visibleLength(pos, len, max) >= need) return pos;
  if (pos < 0) return Math.min(max - len, need - len);   // 左侧/顶部越界 → 往窗口内移
  return Math.max(0, max - need);                        // 右侧/底部越界 → 往窗口内移
}

/**
 * 计算面板拖拽松手后的「回弹目标位置」。
 *
 * 规则：
 *  - 当前可见面积比例 >= minVisibleRatio 时返回 null（保持原位，允许继续越界被裁剪）；
 *  - 否则在「水平方向贴边完全可见」与「垂直方向贴边完全可见」两个候选中，
 *    取移动量最小者，保证可见面积不低于阈值 —— 面板不会被拖到无法再次抓取。
 *
 * @param {{left:number, top:number}} pos 当前位置（视口坐标）
 * @param {{w:number, h:number}} size 面板尺寸
 * @param {{W:number, H:number}} win 视口尺寸
 * @param {number} [minVisibleRatio=MIN_VISIBLE_RATIO]
 * @returns {{left:number, top:number}|null} 达标返回 null
 */
function computeBounceTarget(pos, size, win, minVisibleRatio = MIN_VISIBLE_RATIO) {
  const left = pos.left;
  const top = pos.top;
  const w = Math.max(1, size.w);
  const h = Math.max(1, size.h);
  const W = Math.max(1, win.W);
  const H = Math.max(1, win.H);

  const visibleW = visibleLength(left, w, W);
  const visibleH = visibleLength(top, h, H);
  const targetArea = minVisibleRatio * w * h;
  if (visibleW * visibleH >= targetArea) return null;

  // 若某一维度完全可见，另一维度至少需要保留的长度
  const needHWhenFullW = Math.min(h, Math.ceil(targetArea / w));
  const needWWhenFullH = Math.min(w, Math.ceil(targetArea / h));

  const candidates = [
    { left: fitAxis(left, w, W), top: ensureAxisVisible(top, h, H, needHWhenFullW) },
    { left: ensureAxisVisible(left, w, W, needWWhenFullH), top: fitAxis(top, h, H) }
  ];

  let best = null;
  let bestCost = Infinity;
  for (const c of candidates) {
    const cost = Math.abs(c.left - left) + Math.abs(c.top - top);
    if (cost < bestCost) {
      bestCost = cost;
      best = c;
    }
  }
  return best;
}

/**
 * 创建设置面板。
 *
 * @param {{
 *   modelLoader: object,
 *   bridge: object,
 *   models?: Array,                       // [{ id, name, url, type }]
 *   currentModelUrl?: string,
 *   onSwitchModel?: (url:string, model:object, instanceId?:string)=>void,  // instanceId=「显示模型」中选中的实例
 *   onImportModel?: ()=>void,
 *   onRefreshModels?: ()=>Promise<any>|any,   // 重新加载模型清单（切换外部模型文件夹后调用）
 *   onQuit?: ()=>void,
 *   onInteractiveModeChange?: (auto:boolean)=>void,  // 勾选=自动穿透
 *   onAlwaysOnTopChange?: (value:boolean)=>void,
 *   onScaleChange?: (percent:number)=>void,
 *
 *   // —— 多实例（T8 区块 / 模型条目「＋」）——
 *   instances?: Array<InstanceView>,                  // [{ id, name, active?, kind? }]
 *   instanceLimit?: number,                           // 同显上限（默认 6）
 *   onAddInstance?: (url:string, model:object)=>void, // 模型条目「＋以新实例显示」
 *   onSelectInstance?: (id:string)=>void,             // 已显示模型区块：选中
 *   onRemoveInstance?: (id:string)=>void,             // 已显示模型区块：仅从窗口移除
 *
 *   // —— 雨效（T7 区块）——
 *   rain?: object|null,                               // C-RAIN-VISUAL@1 实例；null = 不可用
 *   getRain?: ()=>object|null,                        // 延迟取 rain 实例（rain 缺省时使用）
 *   onRainChange?: (patch:object)=>void,              // { enabled?, level?, soundEnabled? }
 *
 *   // —— 其他全屏特效（effectsPanel 区块；排在雨效区块之后）——
 *   getEffects?: ()=>object|null,                     // 延迟取 effects 实例；缺失 = 不可用
 *   onEffectsChange?: (patch:object)=>void,           // { enabled?, kind? }
 *
 *   // —— 模型存放目录（T2 区块）——
 *   onImportRootChanged?: ()=>Promise<any>|any,       // 变更后回调（缺省走 onRefreshModels）
 *
 *   scalePercent?: number,
 *   embedded?: boolean                                // 普通网页嵌入模式：不挂 body / 不建 FAB / 不拖拽（默认 false）
 * }} deps
 */
function createSettingsPanel(deps) {
  // 嵌入模式（独立设置窗口）：面板作为文档流区块由宿主挂载，不创建悬浮层交互
  const embedded = deps.embedded === true;
  const modelLoader = deps.modelLoader;
  const bridge = deps.bridge;
  const caps = (bridge && bridge.capabilities) || {};

  ensureStyle();

  /** 面板是否已销毁（提前声明，供 i18n 异步回调安全判断）。 */
  let destroyed = false;

  let models = Array.isArray(deps.models) ? deps.models.slice() : [];
  let currentUrl = deps.currentModelUrl || '';
  let currentKind = '';   // 当前模型「运行时判定」的 Cubism 版本（优先于清单声明）

  /** 同显实例上限（模型条目「＋」提示与实例区块计数共用；setInstanceLimit 可更新） */
  let instanceLimit = normalizeLimit(deps.instanceLimit);
  /** 「＋」按钮 title（含当前上限，随 setInstanceLimit 同步更新） */
  let addInstanceTitle = t(
    'general.models.addInstanceTitle',
    `以新实例显示（最多 ${instanceLimit} 个）`,
    { max: instanceLimit }
  );

  /** 生成「＋」按钮 title（随当前语言与实例上限变化）。 */
  function buildAddInstanceTitle(limit) {
    return t('general.models.addInstanceTitle', `以新实例显示（最多 ${limit} 个）`, { max: limit });
  }

  // ---------------- DOM ----------------

  const panel = el('div', 'pet-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', t('general.panel.ariaLabel', '桌宠设置'));
  panel.setAttribute('data-i18n-aria-label', 'general.panel.ariaLabel');

  const header = el('div', 'pet-panel__header');
  const title = el('div', 'pet-panel__title', t('general.panel.title', '桌宠设置'));
  title.setAttribute('data-i18n', 'general.panel.title');
  const closeBtn = el('button', 'pet-panel__close', '×');
  closeBtn.type = 'button';
  localizeTitle(closeBtn, 'general.panel.close', '关闭设置面板');
  // 嵌入模式：关闭设置窗口由系统标题栏负责，隐藏面板内关闭按钮
  if (embedded) closeBtn.hidden = true;
  header.appendChild(title);
  header.appendChild(closeBtn);


  // 缩放
  const scaleSection = el('div', 'pet-section');
  const scaleRow = el('div', 'pet-row');
  const scaleLabel = el('span', 'pet-label', t('general.scale', '缩放'));
  scaleLabel.setAttribute('data-i18n', 'general.scale');
  const scaleValue = el('span', 'pet-value', '100%');
  scaleRow.appendChild(scaleLabel);
  scaleRow.appendChild(scaleValue);
  const scaleInput = el('input', 'pet-range');
  scaleInput.type = 'range';
  scaleInput.min = '10';
  scaleInput.max = '300';
  scaleInput.step = '1';
  scaleInput.value = String(deps.scalePercent != null ? deps.scalePercent : 100);
  scaleSection.appendChild(scaleRow);
  scaleSection.appendChild(scaleInput);

  // 模型列表（标题行右侧带「刷新」按钮：重新扫描内置 / 外部 / 导入目录）
  const listSection = el('div', 'pet-section');
  const listHead = el('div', 'pet-row');
  const listLabel = el('span', 'pet-label', t('general.models.title', '模型'));
  listLabel.setAttribute('data-i18n', 'general.models.title');
  const refreshBtn = el('button', 'pet-btn', t('general.models.refresh', '刷新'));
  refreshBtn.type = 'button';
  refreshBtn.style.flex = 'none';
  refreshBtn.style.padding = '4px 10px';
  refreshBtn.textContent = t('general.models.refresh', '刷新');
  localizeTitle(refreshBtn, 'general.models.refreshTitle', '重新扫描模型目录并刷新列表');
  listHead.appendChild(listLabel);
  listHead.appendChild(refreshBtn);
  const list = el('div', 'pet-list');
  listSection.appendChild(listHead);
  listSection.appendChild(list);

  // 表情 / 姿势动作（可选能力：依赖 modelLoader 暴露的循环切换 API）
  //  - 命名一次「读取候选名 + 当前索引」，点击时调用 next 方法循环切换；
  //  - 模型未提供数据时按钮置灰并给出提示，切换模型后由 setCurrentModel 触发刷新。

  /** 读取候选名称列表（modelLoader 未提供该 API 时返回空数组） */
  function readCycleNames(ctl) {
    const loader = modelLoader || {};
    const fn = loader[ctl.namesMethod];
    if (typeof fn !== 'function') return [];
    try {
      const names = fn.call(loader);
      return Array.isArray(names) ? names : [];
    } catch (err) {
      console.warn(`[settingsPanel] 读取「${ctl.title}」列表失败:`, err);
      return [];
    }
  }

  /** 读取当前索引（非法值回退 0） */
  function readCycleIndex(ctl) {
    const loader = modelLoader || {};
    const fn = loader[ctl.indexMethod];
    if (typeof fn !== 'function') return 0;
    try {
      const idx = fn.call(loader);
      return Number.isFinite(idx) && idx >= 0 ? idx : 0;
    } catch (err) {
      console.warn(`[settingsPanel] 读取「${ctl.title}」索引失败:`, err);
      return 0;
    }
  }

  /** 依据当前数据刷新控件：可用性 / 当前名称 / 选择列表 / 空数据提示 */
  function refreshCycleControl(ctl) {
    const names = readCycleNames(ctl);
    const available = names.length > 0;
    const emptyHint = t(ctl.emptyKey, ctl.emptyHint);
    const titleText = t(ctl.titleKey, ctl.title);
    ctl.select.setAttribute('aria-label', t('general.cycle.selectAria', `${titleText}选择列表`, { title: titleText }));
    ctl.select.title = t('general.cycle.selectTitle', `选择${titleText}`, { title: titleText });
    ctl.btn.disabled = !available;
    ctl.btn.title = available ? '' : emptyHint;

    // 选择列表：可用则填充候选（选中当前项），不可用则置灰并给出占位选项
    ctl.select.textContent = '';
    if (!available) {
      ctl.select.disabled = true;
      const opt = el('option', undefined, t('general.cycle.emptyOption', '（无）'));
      opt.value = '';
      ctl.select.appendChild(opt);
      ctl.select.value = '';
      ctl.value.textContent = '—';
      ctl.hint.textContent = emptyHint;
      return;
    }
    ctl.select.disabled = false;
    const idx = readCycleIndex(ctl);
    names.forEach((name, i) => {
      const opt = el('option', undefined, String(name));
      opt.value = String(i);
      if (i === idx) opt.selected = true;
      ctl.select.appendChild(opt);
    });
    ctl.select.value = String(idx);
    ctl.value.textContent = names[idx] != null ? String(names[idx]) : String(idx);
    ctl.hint.textContent = '';
  }

  /**
   * 创建一组「循环切换 + 选择列表」控件（标题 + 当前值 + 选择列表 + 按钮 + 提示）。
   *
   * @param {{
   *   title: string, buttonText: string, emptyHint: string,
   *   titleKey: string, buttonKey: string, emptyKey: string,
   *   namesMethod: string, indexMethod: string, nextMethod: string, selectMethod: string,
   *   rolePrefix?: 'expression'|'pose'   // C-UI-DOM@1.2 稳定选择器前缀：生成
   * }} opts                               //   data-role="${rolePrefix}-value|-select|-next"
   */
  function createCycleControl(opts) {
    // 自动化测试只依赖 data-role；未提供前缀时不添加属性（保持旧 DOM 结构）
    const rolePrefix = typeof opts.rolePrefix === 'string' ? opts.rolePrefix : '';
    const role = (suffix) => (rolePrefix ? `${rolePrefix}-${suffix}` : '');

    const section = el('div', 'pet-section');

    const row = el('div', 'pet-row');
    const titleEl = el('span', 'pet-label', t(opts.titleKey, opts.title));
    titleEl.setAttribute('data-i18n', opts.titleKey);
    row.appendChild(titleEl);
    const value = el('span', 'pet-value', '—');
    if (rolePrefix) value.dataset.role = role('value');
    row.appendChild(value);

    // 选择列表：选中即切换到该项（保留原「切换（下一个）」按钮）
    const select = el('select', 'pet-select');
    if (rolePrefix) select.dataset.role = role('select');
    select.setAttribute('aria-label', t('general.cycle.selectAria', `${opts.title}选择列表`, { title: opts.title }));
    select.title = t('general.cycle.selectTitle', `选择${opts.title}`, { title: opts.title });

    const btnRow = el('div', 'pet-row');
    const btn = el('button', 'pet-btn', t(opts.buttonKey, opts.buttonText));
    btn.type = 'button';
    btn.setAttribute('data-i18n', opts.buttonKey);
    if (rolePrefix) btn.dataset.role = role('next');
    btnRow.appendChild(btn);

    const hint = el('div', 'pet-status');

    section.appendChild(row);
    section.appendChild(select);
    section.appendChild(btnRow);
    section.appendChild(hint);

    const ctl = {
      section, btn, value, hint, select,
      title: opts.title,
      titleKey: opts.titleKey,
      emptyHint: opts.emptyHint,
      emptyKey: opts.emptyKey,
      namesMethod: opts.namesMethod,
      indexMethod: opts.indexMethod,
      nextMethod: opts.nextMethod,
      selectMethod: opts.selectMethod
    };

    // 选择列表：选择某项后直接切换到该项
    select.addEventListener('change', () => {
      const loader = modelLoader || {};
      const sel = loader[ctl.selectMethod];
      const idx = Number(select.value);
      let ok = false;
      if (Number.isInteger(idx) && idx >= 0 && typeof sel === 'function') {
        try {
          ok = !!sel.call(loader, idx);
        } catch (err) {
          console.warn(`[settingsPanel] 选择「${ctl.title}」失败:`, err);
        }
      }
      refreshCycleControl(ctl);
      if (ok) {
        const names = readCycleNames(ctl);
        const nowIdx = readCycleIndex(ctl);
        const name = names[nowIdx];
        setStatus(name != null
          ? t('general.cycle.selected', `${ctl.title}：${name}`, { title: t(ctl.titleKey, ctl.title), name })
          : t('general.cycle.chosen', '已选择'));
      } else {
        setStatus(t(ctl.emptyKey, ctl.emptyHint));
      }
    });

    btn.addEventListener('click', () => {
      const loader = modelLoader || {};
      const next = loader[ctl.nextMethod];
      let ok = false;
      if (typeof next === 'function') {
        try {
          ok = !!next.call(loader);
        } catch (err) {
          console.warn(`[settingsPanel] 切换「${ctl.title}」失败:`, err);
        }
      }
      refreshCycleControl(ctl);
      if (ok) {
        const names = readCycleNames(ctl);
        const idx = readCycleIndex(ctl);
        const name = names[idx];
        setStatus(name != null
          ? t('general.cycle.selected', `${ctl.title}：${name}`, { title: t(ctl.titleKey, ctl.title), name })
          : t('general.cycle.switched', '已切换'));
      } else {
        setStatus(t(ctl.emptyKey, ctl.emptyHint));
      }
    });

    return ctl;
  }

  const exprCtl = createCycleControl({
    title: '表情',
    titleKey: 'general.expression.title',
    buttonText: '切换表情',
    buttonKey: 'general.expression.next',
    emptyHint: '当前模型无表情数据',
    emptyKey: 'general.expression.empty',
    namesMethod: 'getExpressionNames',
    indexMethod: 'getExpressionIndex',
    nextMethod: 'nextExpression',
    selectMethod: 'selectExpression',
    rolePrefix: 'expression'
  });

  const poseCtl = createCycleControl({
    title: '姿势/动作',
    titleKey: 'general.pose.title',
    buttonText: '切换姿势/动作',
    buttonKey: 'general.pose.next',
    emptyHint: '当前模型无动作数据',
    emptyKey: 'general.pose.empty',
    namesMethod: 'getPoseNames',
    indexMethod: 'getPoseIndex',
    nextMethod: 'nextPose',
    selectMethod: 'selectPose',
    rolePrefix: 'pose'
  });

  /** 刷新两组控件的可用性与名称（模型切换后调用） */
  function refreshCycleControls() {
    refreshCycleControl(exprCtl);
    refreshCycleControl(poseCtl);
  }

  // 开关
  const switchSection = el('div', 'pet-section');

  const topSwitch = el('label', 'pet-switch');
  const topCheckbox = el('input');
  topCheckbox.type = 'checkbox';
  topCheckbox.checked = true;
  topSwitch.appendChild(topCheckbox);
  const topText = el('span', undefined, t('general.window.alwaysOnTop', '窗口置顶'));
  topText.setAttribute('data-i18n', 'general.window.alwaysOnTop');
  topSwitch.appendChild(topText);

  const penetrateSwitch = el('label', 'pet-switch');
  const penetrateCheckbox = el('input');
  penetrateCheckbox.type = 'checkbox';
  penetrateCheckbox.checked = true;
  penetrateSwitch.appendChild(penetrateCheckbox);
  const penetrateText = el('span', undefined, t(
    'general.window.penetrate',
    '鼠标穿透（悬停命中模型/面板才可点）'
  ));
  penetrateText.setAttribute('data-i18n', 'general.window.penetrate');
  penetrateSwitch.appendChild(penetrateText);

  switchSection.appendChild(topSwitch);
  switchSection.appendChild(penetrateSwitch);

  // 开机自启（C-AUTOSTART@1）：注册表是唯一真源，进面板时回读真实状态
  const autostartSwitch = el('label', 'pet-switch');
  autostartSwitch.dataset.role = 'autostart-switch';
  const autostartCheckbox = el('input');
  autostartCheckbox.type = 'checkbox';
  autostartCheckbox.dataset.role = 'autostart-checkbox';
  autostartSwitch.appendChild(autostartCheckbox);
  const autostartText = el('span', undefined, t('general.window.autostart', '开机自启'));
  autostartText.setAttribute('data-i18n', 'general.window.autostart');
  autostartSwitch.appendChild(autostartText);
  switchSection.appendChild(autostartSwitch);

  const autostartSupported = !!caps.autostart
    && !!bridge
    && typeof bridge.getAutostart === 'function'
    && typeof bridge.setAutostart === 'function';
  if (!autostartSupported) {
    autostartSwitch.dataset.disabled = '1';
    autostartCheckbox.disabled = true;
    localizeTitle(autostartSwitch, 'general.window.autostartUnsupported', '当前外壳不支持开机自启');
  } else {
    // 回读系统状态（失败保持未勾选，不伪造状态）
    Promise.resolve()
      .then(() => bridge.getAutostart())
      .then((on) => {
        if (destroyed) return;
        autostartCheckbox.checked = on === true;
      })
      .catch(() => { /* 读取失败：保持默认未勾选 */ });

    autostartCheckbox.addEventListener('change', async () => {
      const next = autostartCheckbox.checked;
      autostartCheckbox.disabled = true;
      let ok = false;
      try {
        ok = (await bridge.setAutostart(next)) === true;
      } catch (_) {
        ok = false;
      }
      autostartCheckbox.disabled = false;
      if (destroyed) return;
      if (!ok) {
        // 失败回滚勾选并提示（不静默假装成功）
        autostartCheckbox.checked = !next;
        setStatus(t('general.window.autostartFailed', '设置开机自启失败'));
        return;
      }
      setStatus(next
        ? t('general.window.autostartOn', '已开启开机自启')
        : t('general.window.autostartOff', '已关闭开机自启'));
    });
  }

  if (!caps.alwaysOnTop) {
    topSwitch.dataset.disabled = '1';
    topCheckbox.disabled = true;
  }
  // 外壳需具备「悬停探测」能力才能自动穿透：Electron 经 mousemove 转发、
  // Tauri 经 poll_cursor 光标轮询；二者由 main.js 统一以 penetrateSupported 传入。
  const penetrateSupported = deps.penetrateSupported !== false;
  if (!caps.interactive || !penetrateSupported) {
    penetrateSwitch.dataset.disabled = '1';
    penetrateCheckbox.disabled = true;
    if (!penetrateSupported) penetrateCheckbox.checked = false;
  }

  // 操作按钮
  const actions = el('div', 'pet-section pet-row');
  const importBtn = el('button', 'pet-btn', t('general.actions.import', '导入模型'));
  importBtn.type = 'button';
  localizeText(importBtn, 'general.actions.import', '导入模型');
  if (!caps.importModel) {
    // 外壳未提供 importModel：置灰并说明原因
    importBtn.disabled = true;
    localizeTitle(importBtn, 'general.actions.importUnsupported', '当前外壳不支持导入');
  }
  const quitBtn = el('button', 'pet-btn pet-btn--danger', t('general.actions.quit', '退出'));
  quitBtn.type = 'button';
  localizeText(quitBtn, 'general.actions.quit', '退出');
  if (!caps.quit) quitBtn.disabled = true;
  // 「导入模型」仅在壳具备该能力时渲染（Tauri/Electron 均支持：复制到程序 models/）
  if (caps.importModel) actions.appendChild(importBtn);
  actions.appendChild(quitBtn);

  // 外部模型地址（可多个；与内置 models/ 并存并合并进模型列表）
  //  - 无地址：主按钮「选择外部模型文件夹」，点击直接选择（追加）；
  //  - 有地址：主按钮变「查看外部模型地址」，点击展开 / 收起地址列表；
  //            列表每行显示路径 + 「删除」；列表下方「添加外部模型文件夹」（追加）。
  const extSection = el('div', 'pet-section');
  const extTitleRow = el('div', 'pet-row');
  const extTitleLabel = el('span', 'pet-label', t('general.ext.title', '外部模型文件夹'));
  extTitleLabel.setAttribute('data-i18n', 'general.ext.title');
  extTitleRow.appendChild(extTitleLabel);
  const extCountEl = el('span', 'pet-value', t('general.ext.countZero', '0 个'));
  extTitleRow.appendChild(extCountEl);

  const extMainBtn = el('button', 'pet-btn', t('general.ext.pick', '选择外部模型文件夹'));
  extMainBtn.type = 'button';
  extMainBtn.setAttribute('data-i18n', 'general.ext.pick');

  const extList = el('div', 'pet-extlist');
  extList.hidden = true;

  const extAddBtn = el('button', 'pet-btn', t('general.ext.add', '添加外部模型文件夹'));
  extAddBtn.type = 'button';
  localizeText(extAddBtn, 'general.ext.add', '添加外部模型文件夹');
  extAddBtn.hidden = true; // 无地址时隐藏（选择由主按钮负责）

  const extHint = el('div', 'pet-status', '');

  extSection.appendChild(extTitleRow);
  extSection.appendChild(extMainBtn);
  extSection.appendChild(extList);
  extSection.appendChild(extAddBtn);
  extSection.appendChild(extHint);

  const extSupported = !!caps.externalModelsDir;
  if (!extSupported) {
    // 外壳未提供该能力：禁用按钮并说明原因（避免"启用却空操作"）
    extMainBtn.disabled = true;
    extAddBtn.disabled = true;
    localizeTitle(extMainBtn, 'general.ext.unsupported', '当前外壳不支持外部模型文件夹');
    localizeTitle(extAddBtn, 'general.ext.unsupported', '当前外壳不支持外部模型文件夹');
  }

  // 重置模型位置（放在不常用位置：面板靠底部）
  const resetSection = el('div', 'pet-section');
  const resetBtn = el('button', 'pet-btn', t('general.reset', '重置模型位置'));
  resetBtn.type = 'button';
  resetBtn.dataset.role = 'reset-model-position';   // C-UI-DOM@1.2 稳定选择器
  localizeText(resetBtn, 'general.reset', '重置模型位置');
  localizeTitle(resetBtn, 'general.resetTitle', '将人物恢复到默认位置（底部居中）');
  resetBtn.addEventListener('click', () => {
    if (modelLoader && typeof modelLoader.resetModelPosition === 'function') modelLoader.resetModelPosition();
  });
  resetSection.appendChild(resetBtn);

  // 状态行（运行态文本不设 data-i18n，避免语言切换覆盖操作/错误提示）
  const status = el('div', 'pet-status', t('general.status.ready', '就绪'));

  panel.appendChild(header);

  panel.appendChild(scaleSection);
  panel.appendChild(listSection);
  panel.appendChild(exprCtl.section);
  panel.appendChild(poseCtl.section);
  panel.appendChild(switchSection);
  panel.appendChild(actions);
  panel.appendChild(extSection);
  panel.appendChild(resetSection);
  panel.appendChild(status);
  // 嵌入模式：面板由宿主挂载到文档流容器（不挂 body，不产生固定浮层）
  if (!embedded) document.body.appendChild(panel);

  // 悬浮开关按钮（面板隐藏时显示）
  const fab = el('button', 'pet-fab', '⚙');
  fab.type = 'button';
  localizeTitle(fab, 'general.panel.open', '打开设置面板');
  fab.hidden = true;
  // 嵌入模式：不创建悬浮齿轮入口
  if (!embedded) document.body.appendChild(fab);

  // ---------------- 模型列表渲染 ----------------

  function normalizeModel(m) {
    if (!m) return null;
    if (typeof m === 'string') return { id: m, name: m, url: m, rawUrl: m, type: '', source: '' };
    return {
      id: m.id || m.url || m.name || '',
      name: m.name || m.id || m.url || t('general.models.unnamed', '未命名模型'),
      url: m.url || '',
      // 原始 url（未转 asset 协议）：删除时传给 Rust 才能定位磁盘目录
      rawUrl: m.rawUrl || m.url || '',
      type: m.type || '',
      source: m.source || ''
    };
  }

  /** 来源文案：用于条目提示（说明可否删除及原因）。key 供 i18n，文本作为中文回退。 */
  const SOURCE_LABELS = {
    local: '内置模型（随程序分发，不可删除）',
    demo: '演示模型（联网加载，不可删除）',
    imported: '已导入到程序 models/（可删除）',
    external: '外源：外部文件夹引用（不随程序分发，不可删除；请在外部文件夹中管理）'
  };

  /** 来源 → i18n key（与 SOURCE_LABELS 一一对应）。 */
  const SOURCE_LABEL_KEYS = {
    local: 'general.models.sourceLocal',
    demo: 'general.models.sourceDemo',
    imported: 'general.models.sourceImported',
    external: 'general.models.sourceExternal'
  };

  /** 取来源文案（i18n 优先，回退 SOURCE_LABELS）。 */
  function sourceLabel(source) {
    const key = SOURCE_LABEL_KEYS[source];
    return key ? t(key, SOURCE_LABELS[source]) : '';
  }

  /**
   * 该模型是否可删除：仅「导入到程序 models/ 的模型」（source='imported'）可删。
   * 内置模型（source='local'/'demo'）随程序分发、外部文件夹引用（source='external'）
   * 由用户在磁盘上自行管理 —— 二者均不可在此删除（不显示删除按钮）。
   */
  function isDeletable(m) {
    if (!caps.deleteModel) return false; // 外壳不具备删除能力时不显示删除按钮
    const s = (m && m.source) || '';
    return s === 'imported';
  }

  // 列表语义签名：模型集合 / 当前模型 / 删除能力，用于避免 PetState 约 2s 一次的
  // 兜底上报（settings/main.js → setModels → renderList）触发无差别整表重渲染，
  // 从而保留每行「删除」按钮的 armed（两段式确认）局部状态与 3s 确认窗口（D5）。
  let lastListSignature = '';
  function listSignature() {
    const modelSig = (Array.isArray(models) ? models : [])
      .map((raw) => {
        const m = normalizeModel(raw);
        if (!m) return '';
        return [m.id, m.name, m.url, m.rawUrl, m.type, m.source].join('\u0001');
      })
      .join('\u0003');
    return [currentUrl || '', currentKind || '', caps.deleteModel ? '1' : '0', modelSig].join('\u0002');
  }

  /**
   * 渲染模型列表。
   * @param {boolean} [force] 为 true 时忽略语义签名强制重建（用于签名未覆盖的展示变化，
   *   如「＋」按钮 title 随实例上限更新）；常规状态同步不应传 true。
   */
  function renderList(force) {
    // 语义未变化且列表已有内容 → 跳过重建，保留条目上的临时交互状态（如删除待命态）
    const sig = listSignature();
    if (!force && sig === lastListSignature && list.children.length > 0) return;
    lastListSignature = sig;

    list.textContent = '';
    if (!models.length) {
      const emptyEl = el('div', 'pet-list__empty', t('general.models.empty', '暂无可用模型'));
      emptyEl.setAttribute('data-i18n', 'general.models.empty');
      list.appendChild(emptyEl);
      return;
    }
    models.forEach((raw) => {
      const m = normalizeModel(raw);
      if (!m || !m.url) return;

      const row = el('div', 'pet-list__row');

      const item = el('button', 'pet-list__item');
      item.type = 'button';
      // 条目提示：对「不可删除」的来源（内置 models/、演示模型）说明原因，
      // 避免用户因找不到「删除」按钮而困惑。
      const srcLabel = sourceLabel(m.source)
        || (isDeletable(m) ? '' : t('general.models.sourceUnknown', '该模型不可删除（仅“导入到程序 models/”的模型可删）'));
      item.title = srcLabel ? `${srcLabel}\n${m.url}` : m.url;

      const nameSpan = el('span', 'pet-list__name', m.name);
      item.appendChild(nameSpan);
      // 当前模型优先显示「运行时判定」的版本，避免清单里手写/缺失 type 造成误标
      const badgeText = (m.url === currentUrl && currentKind) ? currentKind : m.type;
      if (badgeText) item.appendChild(el('span', 'pet-list__badge', badgeText));
      // 外部文件夹引用来源 → 显示「外源」徽标（此类模型不随程序分发、无删除按钮）
      if (m.source === 'external') {
        const sourceBadge = el('span', 'pet-list__badge pet-list__badge--source', t('general.models.externalBadge', '外源'));
        sourceBadge.setAttribute('data-i18n', 'general.models.externalBadge');
        item.appendChild(sourceBadge);
      }

      if (m.url === currentUrl) item.classList.add('is-active');
      item.addEventListener('click', () => {
        if (m.url === currentUrl) return;
        currentUrl = m.url;
        setStatus(t('general.models.switching', `正在切换：${m.name}…`, { name: m.name }));
        renderList();
        if (typeof deps.onSwitchModel === 'function') {
          // 目标实例 =「显示模型」里选中的那个（优先面板本地乐观选中，其次快照回推值）
          const selectedId = (instancePanelCtrl && typeof instancePanelCtrl.getActiveId === 'function')
            ? instancePanelCtrl.getActiveId()
            : activeInstanceId;
          deps.onSwitchModel(m.url, m, selectedId || '');
        } else if (modelLoader && modelLoader.switchModel) {
          modelLoader.switchModel(m.url);
        }
      });
      row.appendChild(item);

      // 「＋以新实例显示」：仅当宿主提供 onAddInstance 时渲染（缺省不显示，保持旧外观）。
      // 与「删除」按钮同排，故必须 stopPropagation，避免顺带触发条目的「切换模型」。
      if (typeof deps.onAddInstance === 'function') {
        const addBtn = el('button', 'pet-btn pet-btn--mini', '＋');
        addBtn.type = 'button';
        addBtn.dataset.role = 'model-add-instance';
        addBtn.title = addInstanceTitle;
        addBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setStatus(t('general.models.adding', `正在以新实例显示：${m.name}…`, { name: m.name }));
          try {
            const ret = deps.onAddInstance(m.url, m);
            // 宿主回调可能是 async（Promise reject 不应成为未捕获异常）
            if (ret && typeof ret.catch === 'function') {
              ret.catch((err) => {
                console.warn('[settingsPanel] 新增实例失败:', err);
                const msg = err && err.message ? err.message : err;
                setStatus(t('general.models.addFailed', `新增实例失败：${msg}`, { error: msg }));
              });
            }
          } catch (err) {
            console.warn('[settingsPanel] 新增实例失败:', err);
            const msg = err && err.message ? err.message : err;
            setStatus(t('general.models.addFailed', `新增实例失败：${msg}`, { error: msg }));
          }
        });
        row.appendChild(addBtn);
      }

      // 「删除」按钮：仅对可删来源显示；两段式防误删 ——
      // 首次点击进入「确认删除」待命态（3 秒后自动复位），再次点击才真正删除。
      if (isDeletable(m)) {
        const delBtn = el('button', 'pet-btn pet-btn--danger pet-btn--mini', t('general.models.delete', '删除'));
        delBtn.type = 'button';
        delBtn.setAttribute('data-i18n', 'general.models.delete');
        delBtn.title = t('general.models.deleteTitle', `删除模型：${m.name}`, { name: m.name });
        let armed = false;
        let timer = 0;
        const reset = () => {
          armed = false;
          delBtn.setAttribute('data-i18n', 'general.models.delete');
          delBtn.textContent = t('general.models.delete', '删除');
          delBtn.classList.remove('is-armed');
        };
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (!armed) {
            armed = true;
            delBtn.setAttribute('data-i18n', 'general.models.confirmDelete');
            delBtn.textContent = t('general.models.confirmDelete', '确认删除');
            delBtn.classList.add('is-armed');
            // 特别提示（用户要求）：删除模型会彻底删除模型存放路径里的本地文件，不可恢复。
            // deleteWarn 键已加入 i18n.general.js 的 zh/en 词表；此处第四参数为兜底文案。
            setStatus(t('general.models.deleteWarn',
              '注意：确认后会彻底删除本地文件（不可恢复）：{name}', { name: m.name }));
            clearTimeout(timer);
            timer = setTimeout(reset, 3000); // 3 秒未确认 → 自动复位
            return;
          }
          clearTimeout(timer);
          reset();
          delBtn.disabled = true;
          if (typeof deps.onDeleteModel === 'function') {
            Promise.resolve(deps.onDeleteModel(m)).finally(() => { delBtn.disabled = false; });
          } else {
            delBtn.disabled = false;
          }
        });
        row.appendChild(delBtn);
      }

      list.appendChild(row);
    });
  }

  function setStatus(text) {
    status.textContent = text || '';
  }

  // ---------------- 交互绑定 ----------------


  scaleInput.addEventListener('input', () => {
    const percent = Number(scaleInput.value);
    scaleValue.textContent = `${percent}%`;
    if (modelLoader && modelLoader.setScalePercent) modelLoader.setScalePercent(percent);
    if (typeof deps.onScaleChange === 'function') deps.onScaleChange(percent);
  });

  // 「刷新」按钮：重新扫描模型目录（内置 / 外部 / 导入），等上层回推新清单后恢复可用
  let refreshingModels = false;
  refreshBtn.addEventListener('click', async () => {
    if (refreshingModels) return;
    refreshingModels = true;
    refreshBtn.disabled = true;
    refreshBtn.textContent = t('general.models.refreshing', '刷新中…');
    setStatus(t('general.models.refreshing', '刷新中…'));
    try {
      if (typeof deps.onRefreshModels === 'function') await deps.onRefreshModels();
      setStatus(t('general.models.refreshed', '模型列表已刷新'));
    } catch (err) {
      setStatus(t('general.models.refreshFailed', '刷新失败：') + ((err && err.message) || err));
    } finally {
      refreshingModels = false;
      refreshBtn.disabled = false;
      refreshBtn.textContent = t('general.models.refresh', '刷新');
    }
  });

  topCheckbox.addEventListener('change', () => {
    const value = topCheckbox.checked;
    if (typeof deps.onAlwaysOnTopChange === 'function') {
      deps.onAlwaysOnTopChange(value);
    } else if (bridge && bridge.setAlwaysOnTop) {
      bridge.setAlwaysOnTop(value);
    }
  });

penetrateCheckbox.addEventListener('change', () => {
    const auto = penetrateCheckbox.checked;
    if (typeof deps.onInteractiveModeChange === 'function') deps.onInteractiveModeChange(auto);
  });

  importBtn.addEventListener('click', () => {
    // 即时反馈：对话框弹出前后状态栏可见变化，避免「点了没反应」的观感
    setStatus(t('general.status.importPrompt', '请选择 Live2D 模型（文件夹或入口文件）…'));
    if (typeof deps.onImportModel === 'function') deps.onImportModel();
  });

  quitBtn.addEventListener('click', () => {
    if (typeof deps.onQuit === 'function') deps.onQuit();
    else if (bridge && bridge.quit) bridge.quit();
  });

  // —— 外部模型地址：读取全部 / 选择（追加）/ 展开列表 / 删除（增删后刷新模型列表）——
  let extDirs = [];         // 当前已添加地址数组 [{id,path}]
  let extListOpen = false;  // 地址列表是否展开

  /** 重绘：主按钮文案 + 计数 + 地址列表内容 */
  function renderExtUi() {
    const has = extDirs.length > 0;
    extCountEl.textContent = has
      ? t('general.ext.count', `${extDirs.length} 个`, { count: extDirs.length })
      : t('general.ext.countZero', '0 个');

    if (!extSupported) {
      extMainBtn.disabled = true;
      extList.hidden = true;
      extAddBtn.hidden = true;
      return;
    }

    // 主按钮：无地址 → 直接选择；有地址 → 展开 / 收起（文案随状态切换 data-i18n）
    if (has) {
      extMainBtn.setAttribute('data-i18n', 'general.ext.view');
      extMainBtn.textContent = t('general.ext.view', '查看外部模型地址');
    } else {
      extMainBtn.setAttribute('data-i18n', 'general.ext.pick');
      extMainBtn.textContent = t('general.ext.pick', '选择外部模型文件夹');
    }
    extAddBtn.hidden = !has;

    extList.textContent = '';
    if (!has || !extListOpen) {
      extList.hidden = true;
      return;
    }
    extList.hidden = false;
    extDirs.forEach((dir) => {
      const row = el('div', 'pet-extrow');
      const pathEl = el('span', 'pet-extpath', dir && dir.path ? dir.path : t('general.ext.invalidPath', '（无效路径）'));
      if (dir && dir.path) pathEl.title = dir.path;
      const delBtn = el('button', 'pet-btn pet-btn--danger pet-btn--mini', t('general.ext.delete', '删除'));
      delBtn.type = 'button';
      delBtn.title = dir && dir.path
        ? t('general.ext.deleteTitle', `删除该外部地址：${dir.path}`, { path: dir.path })
        : t('general.ext.deleteTitleNoPath', '删除该外部地址');
      delBtn.addEventListener('click', () => { removeExtDir(dir); });
      row.appendChild(pathEl);
      row.appendChild(delBtn);
      extList.appendChild(row);
    });
  }

  /** 读取并展示全部外部模型地址（未设置 / 不可用为空数组） */
  async function refreshExternalDir() {
    if (!extSupported || !bridge || typeof bridge.getExternalModelsDirs !== 'function') {
      extDirs = [];
      extListOpen = false;
      extHint.textContent = extSupported
        ? t('general.ext.empty', '未添加外部模型文件夹')
        : t('general.ext.unsupported', '当前外壳不支持外部模型文件夹');
      renderExtUi();
      return;
    }
    try {
      const dirs = await bridge.getExternalModelsDirs();
      extDirs = Array.isArray(dirs) ? dirs : [];
    } catch (err) {
      console.warn('[settingsPanel] 读取外部模型地址失败:', err);
      extDirs = [];
    }
    if (extDirs.length === 0) extListOpen = false; // 删空后自动收起，按钮文案回到「选择外部模型文件夹」
    renderExtUi();
    extHint.textContent = extDirs.length ? '' : t('general.ext.empty', '未添加外部模型文件夹');
  }

  /** 触发上层重新加载模型清单（含外部目录），使新模型立即出现在列表 */
  async function refreshModels() {
    if (typeof deps.onRefreshModels === 'function') {
      try {
        await deps.onRefreshModels();
      } catch (err) {
        console.warn('[settingsPanel] 刷新模型列表失败:', err);
      }
    }
  }

  /** 选择外部模型文件夹（追加到列表，不覆盖已有），成功后刷新地址与模型列表 */
  async function pickExtDir() {
    if (!extSupported || !bridge || typeof bridge.pickExternalModelsDir !== 'function') return;
    setStatus(t('general.ext.selecting', '请选择外部模型文件夹…'));
    let dirs = null;
    try {
      dirs = await bridge.pickExternalModelsDir();
    } catch (err) {
      console.warn('[settingsPanel] 选择外部模型文件夹失败:', err);
      setStatus(t('general.ext.pickFailed', '选择外部模型文件夹失败'));
      return;
    }
    if (!Array.isArray(dirs)) {
      setStatus(t('general.ext.canceled', '已取消选择'));
      return;
    }
    setStatus(t('general.ext.added', `已添加外部模型文件夹（共 ${dirs.length} 个）`, { count: dirs.length }));
    await refreshExternalDir();
    await refreshModels();
  }

  /** 删除一个外部地址，成功后刷新地址与模型列表 */
  async function removeExtDir(dir) {
    if (!extSupported || !bridge || typeof bridge.removeExternalModelsDir !== 'function') return;
    const key = dir && (dir.id || dir.path);
    if (!key) return;
    let dirs = null;
    try {
      dirs = await bridge.removeExternalModelsDir(key);
    } catch (err) {
      console.warn('[settingsPanel] 删除外部地址失败:', err);
    }
    if (!Array.isArray(dirs)) {
      setStatus(t('general.ext.deleteFailed', '删除外部地址失败'));
      return;
    }
    setStatus(t(
      'general.ext.deleted',
      `已删除外部地址：${(dir && dir.path) || key}`,
      { path: (dir && dir.path) || key }
    ));
    await refreshExternalDir();
    await refreshModels();
  }

  extMainBtn.addEventListener('click', async () => {
    if (extDirs.length === 0) {
      await pickExtDir();           // 无地址：直接选择（追加）
    } else {
      extListOpen = !extListOpen;   // 有地址：展开 / 收起列表
      renderExtUi();
    }
  });

  extAddBtn.addEventListener('click', () => { pickExtDir(); });

  // 兼容旧接口：清空全部地址（外部数据变更后刷新地址与模型列表）
  async function clearExternalDirs() {
    if (!extSupported || !bridge || typeof bridge.clearExternalModelsDirs !== 'function') return false;
    let ok = false;
    try {
      ok = await bridge.clearExternalModelsDirs();
    } catch (err) {
      console.warn('[settingsPanel] 清空外部地址失败:', err);
    }
    await refreshExternalDir();
    await refreshModels();
    return ok;
  }

  closeBtn.addEventListener('click', () => hide());

  // 标题栏拖动：允许拖出窗口边缘（越出即被窗口裁剪），
  // 仅在松手时可见面积比例低于 MIN_VISIBLE_RATIO 时缓动回弹，避免面板被"拖没"。
  // 嵌入模式（独立设置窗口）不启用拖动：普通文档流布局，位置由页面决定。
  if (!embedded) (function enableDrag() {
    /** 回弹缓动时长（ms） */
    const BOUNCE_DURATION = 180;

    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;
    let bounceRaf = 0;   // 回弹动画句柄

    function cancelBounce() {
      if (bounceRaf) {
        cancelAnimationFrame(bounceRaf);
        bounceRaf = 0;
      }
    }

    /** 把面板缓动到目标位置（easeOutCubic） */
    function animateTo(targetLeft, targetTop) {
      const startLeft = panel.offsetLeft;
      const startTop = panel.offsetTop;
      const dx = targetLeft - startLeft;
      const dy = targetTop - startTop;
      if (dx === 0 && dy === 0) return;

      // 拖动/回弹后统一改为绝对定位
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';

      const reduceMotion = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduceMotion || typeof requestAnimationFrame !== 'function') {
        panel.style.left = `${targetLeft}px`;
        panel.style.top = `${targetTop}px`;
        return;
      }

      const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const startTime = now();
      const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

      const step = () => {
        const t = Math.min(1, (now() - startTime) / BOUNCE_DURATION);
        const k = easeOutCubic(t);
        panel.style.left = `${startLeft + dx * k}px`;
        panel.style.top = `${startTop + dy * k}px`;
        bounceRaf = t < 1 ? requestAnimationFrame(step) : 0;
      };
      bounceRaf = requestAnimationFrame(step);
    }

    const onDown = (e) => {
      if (e.button !== 0) return;
      cancelBounce();
      dragging = true;
      const rect = panel.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp, { once: true });
    };

    const onMove = (e) => {
      if (!dragging) return;
      // 允许拖出窗口边缘（越出部分由窗口裁剪），不做硬钳制
      const left = e.clientX - offsetX;
      const top = e.clientY - offsetY;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
    };

    const onUp = () => {
      dragging = false;
      window.removeEventListener('mousemove', onMove);

      // 松手时若可见比例过低，缓动弹回至满足最小可见比例的位置
      const target = computeBounceTarget(
        { left: panel.offsetLeft, top: panel.offsetTop },
        { w: panel.offsetWidth, h: panel.offsetHeight },
        { W: window.innerWidth, H: window.innerHeight }
      );
      if (target) animateTo(target.left, target.top);
    };

    header.addEventListener('mousedown', onDown);
  })();

  // ---------------- 独立区块挂载（模型存放目录 / 已显示模型 / 全局特效） ----------------
  //
  // 各区块分别由独立模块交付（ui/importRootPanel.js、ui/instancePanel.js、
  // ui/globalEffectsPanel.js），本面板只负责「创建 + 挂载 + 透传」，不复写区块内部逻辑。
  // 旧 ui/rainPanel.js / ui/effectsPanel.js 保留文件但不再挂载（见 C-GLOBAL-EFFECTS-PANEL@1）。
  //
  // 采用**动态 import** 而非文件顶部静态 import：任一区块模块缺失或加载失败时只跳过该区块
  // （console.warn），不会让本模块整体加载失败导致整个设置面板不可用。
  // 挂载采用「锚点插入」：区块就绪后插到锚点之前，因此 panel.children 顺序恒为契约顺序
  // header → scale → alpha → globalEffects → list → instance → expr → pose → switch → actions → importRoot → ext → reset → status
  // （全局特效区块以 listSection 为锚点，位于「缩放/透明度」下方、「模型列表」之前）。


  let globalEffectsPanelCtrl = null;
  let instancePanelCtrl = null;
  let importRootPanelCtrl = null;
  let pendingInstances = null;      // 区块就绪前的 setInstances 调用：{ list, activeId }
  /**
   * 「显示模型」当前选中的实例 id（活动实例）。
   * 模型列表点击切换时一并下发，确保只替换「显示模型」里选中的那一个，
   * 而不是主窗口侧的默认（第一个）实例。
   */
  let activeInstanceId = null;
  let pendingInstanceLimit = null;  // 区块就绪前的 setInstanceLimit 调用
  let pendingRainConfig = null;     // 区块就绪前的 setRainConfig 调用
  let pendingEffectsConfig = null;  // 区块就绪前的 setEffectsConfig 调用

  /**
   * 解析雨效实例：deps.rain 优先，其次 deps.getRain()（延迟取用）。
   * 缺失 / 抛错 → null（rainPanel 会自行渲染「雨效模块不可用」）。
   */
  function resolveRain() {
    if (deps.rain) return deps.rain;
    if (typeof deps.getRain !== 'function') return null;
    try {
      const rain = deps.getRain();
      return rain && typeof rain === 'object' ? rain : null;
    } catch (err) {
      console.warn('[settingsPanel] 获取雨效实例失败:', err);
      return null;
    }
  }

  /**
   * 解析氛围特效实例：deps.effects 优先，其次 deps.getEffects()（延迟取用）。
   * 缺失 / 抛错 → null（effectsPanel 会自行渲染「特效模块不可用」）。
   */
  function resolveEffects() {
    if (deps.effects && typeof deps.effects === 'object') return deps.effects;
    if (typeof deps.getEffects !== 'function') return null;
    try {
      const fx = deps.getEffects();
      return fx && typeof fx === 'object' ? fx : null;
    } catch (err) {
      console.warn('[settingsPanel] 获取氛围特效实例失败:', err);
      return null;
    }
  }

  /** 在锚点之前插入区块根；锚点缺失（异常布局）时退化为追加到面板末尾 */
  function mountBefore(anchor, element) {
    if (!element) return;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(element, anchor);
    else panel.appendChild(element);
  }

  /**
   * 异步加载并挂载一个可选区块；任何失败都只 warn 并跳过，不影响面板其余部分。
   *
   * @param {{
   *   loader: () => Promise<any>,
   *   exportName: string,
   *   label: string,
   *   anchor: HTMLElement,
   *   build: (factory: Function) => object,
   *   onReady: (ctrl: object) => void
   * }} opts
   * @returns {Promise<void>} 区块已处理（挂载成功 / 跳过）后 resolve，永不 reject
   */
  function mountOptionalSection(opts) {
    let loading = null;
    try {
      loading = opts.loader();
    } catch (err) {
      console.warn(`[settingsPanel] 加载「${opts.label}」区块模块失败，已跳过:`, err);
      return Promise.resolve();
    }

    return Promise.resolve(loading)
      .then((mod) => {
        const factory = mod && (typeof mod[opts.exportName] === 'function' ? mod[opts.exportName] : mod.default);
        if (typeof factory !== 'function') {
          console.warn(`[settingsPanel] 「${opts.label}」区块模块缺少 ${opts.exportName} 导出，已跳过`);
          return;
        }
        let ctrl = null;
        try {
          ctrl = opts.build(factory);
        } catch (err) {
          console.warn(`[settingsPanel] 创建「${opts.label}」区块失败，已跳过:`, err);
          return;
        }
        if (!ctrl || !ctrl.element) {
          console.warn(`[settingsPanel] 「${opts.label}」区块未返回 element，已跳过`);
          return;
        }
        if (destroyed) {
          // 面板已销毁：不挂载，但清理区块自身持有的定时器 / 监听
          if (typeof ctrl.destroy === 'function') ctrl.destroy();
          return;
        }
        mountBefore(opts.anchor, ctrl.element);
        opts.onReady(ctrl);
        // 区块动态插入后补一次 i18n（核心已就绪时覆盖其 data-i18n 文案）。
        applyI18nTo(panel);
      })
      .catch((err) => {
        console.warn(`[settingsPanel] 加载「${opts.label}」区块失败，已跳过:`, err);
      });
  }

  /**
   * 挂载「全局特效」合并区块（雨 / 无 / 雪 / 樱花 / 群星 / 音符，单一入口）。
   *
   * 位置契约：以 `listSection` 为锚点插入到其前，即位于「缩放 / 透明度」下方、模型列表之前。
   * 该区块内部已编排「雨与氛围特效互斥」并复用既有 rain/effects 代理，
   * 本面板只做「创建 + 挂载 + 透传」，不复写区块内部逻辑。
   * 加载/创建失败仅 warn 跳过，不影响面板其余部分；旧 rainPanel/effectsPanel 保留文件但不再挂载。
   */
  function mountGlobalEffectsSection() {
    mountOptionalSection({
      loader: () => import('./globalEffectsPanel.js'),
      exportName: 'createGlobalEffectsPanel',
      label: '全局特效',
      anchor: listSection,
      build: (factory) => factory({
        rain: resolveRain(),
        effects: resolveEffects(),
        setStatus,
        // 兼容既有宿主回调：变更通知分别透传给 onRainChange / onEffectsChange。
        // 真正的命令下发已由 adapters.rain / adapters.effects 代理完成（settings/main.js 中为空操作）。
        onChange: (patch) => {
          const p = patch && typeof patch === 'object' ? patch : {};
          if (typeof deps.onRainChange === 'function') {
            try {
              const ret = deps.onRainChange(p);
              if (ret && typeof ret.catch === 'function') {
                ret.catch((err) => console.warn('[settingsPanel] onRainChange 回调失败:', err));
              }
            } catch (err) {
              console.warn('[settingsPanel] onRainChange 回调失败:', err);
            }
          }
          if (typeof deps.onEffectsChange === 'function') {
            try {
              const ret = deps.onEffectsChange(p);
              if (ret && typeof ret.catch === 'function') {
                ret.catch((err) => console.warn('[settingsPanel] onEffectsChange 回调失败:', err));
              }
            } catch (err) {
              console.warn('[settingsPanel] onEffectsChange 回调失败:', err);
            }
          }
        }
      }),
      onReady: (ctrl) => {
        globalEffectsPanelCtrl = ctrl;
        // 区块就绪前缓存的雨/特效配置：分别补同步（setConfig 内部合并，不互相覆盖）。
        if (pendingRainConfig) {
          ctrl.setConfig({ rain: pendingRainConfig });
          pendingRainConfig = null;
        }
        if (pendingEffectsConfig) {
          ctrl.setConfig({ effects: pendingEffectsConfig });
          pendingEffectsConfig = null;
        }
      }
    });
  }

  // 全局特效单一区块：内部自动编排 rain/effects 互斥（替代原独立雨效 / 特效两个区块）。
  mountGlobalEffectsSection();

  // 已显示模型区块（T8）：位于「模型列表」之后、「表情」之前
  mountOptionalSection({
    loader: () => import('./instancePanel.js'),
    exportName: 'createInstancePanel',
    label: '已显示模型',
    anchor: exprCtl.section,
    build: (factory) => factory({
      instances: Array.isArray(deps.instances) ? deps.instances : undefined,
      limit: instanceLimit,
      onSelect: (id) => {
        // 本地先记录（PetState 回推前也能作为切换目标）；再转发宿主回调
        activeInstanceId = id || activeInstanceId;
        if (typeof deps.onSelectInstance === 'function') deps.onSelectInstance(id);
      },
      onRemove: deps.onRemoveInstance
    }),
    onReady: (ctrl) => {
      instancePanelCtrl = ctrl;
      if (pendingInstanceLimit != null) {
        ctrl.setLimit(pendingInstanceLimit);
        pendingInstanceLimit = null;
      }
      if (pendingInstances) {
        ctrl.setInstances(pendingInstances.list, pendingInstances.activeId);
        pendingInstances = null;
      }
    }
  });

  // 模型存放目录区块（T2）：位于「操作按钮」之后、「外部模型文件夹」之前
  mountOptionalSection({
    loader: () => import('./importRootPanel.js'),
    exportName: 'createImportRootPanel',
    label: '模型存放目录',
    anchor: extSection,
    build: (factory) => factory({
      bridge,
      setStatus,
      // 导入目录变化会改变新模型的落点 → 通知宿主重载模型清单。
      // 宿主若提供专门回调（onImportRootChanged），优先交由它统一处理（含路径显示刷新）。
      onChanged: () => {
        if (typeof deps.onImportRootChanged === 'function') {
          try {
            const ret = deps.onImportRootChanged();
            if (ret && typeof ret.catch === 'function') {
              ret.catch((err) => console.warn('[settingsPanel] onImportRootChanged 回调失败:', err));
            }
            return undefined;
          } catch (err) {
            console.warn('[settingsPanel] onImportRootChanged 回调失败:', err);
          }
        }
        return refreshModels();
      }
    }),
    onReady: (ctrl) => {
      importRootPanelCtrl = ctrl;
    }
  });

  // ---------------- 显隐 / UI 命中 ----------------

  function show() {
    panel.hidden = false;
    fab.hidden = true;
  }

  function hide() {
    panel.hidden = true;
    fab.hidden = false;
  }

  function isOpen() {
    return !panel.hidden;
  }

  function toggle() {
    if (isOpen()) hide();
    else show();
  }

  fab.addEventListener('click', show);

  /**
   * 判断坐标是否落在面板 UI 上（交互层用于决定是否让窗口可点）。
   * @returns {boolean}
   */
  function isPointerOverUI(x, y) {
    const nodes = [panel, fab];
    for (const node of nodes) {
      if (!node || node.hidden) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return true;
    }
    return false;
  }

  // 初始渲染
  renderList();
  refreshCycleControls();
  refreshExternalDir();
  // 默认打开面板（方便首次使用；外壳也可调用 hide()）
  show();

  /**
   * 语言变化 / i18n 就绪后的刷新：
   *  - 重新生成带参数或运行态文案（模型列表按钮、外部目录、循环切换占位）；
   *  - 最后 applyI18n(panel) 覆盖所有 data-i18n 静态文案。
   * 不触碰代理与业务状态（仅重建展示节点）。
   */
  function refreshLocalizedUi() {
    if (destroyed) return;
    addInstanceTitle = buildAddInstanceTitle(instanceLimit);
    renderList(true);
    renderExtUi();
    refreshCycleControls();
    applyI18nTo(panel);
  }

  // i18n：核心就绪后翻译整棵面板树，并订阅后续语言切换（取消函数在 destroy 中调用）。
  let unsubscribeLanguage = null;
  loadI18n().then((mod) => {
    if (destroyed) return;
    // 首屏可能在核心就绪前已用中文回退渲染 → 重译动态文案并应用 data-i18n。
    refreshLocalizedUi();
    if (mod && typeof mod.onLanguageChange === 'function') {
      try {
        unsubscribeLanguage = mod.onLanguageChange(() => refreshLocalizedUi());
      } catch (err) {
        console.warn('[settingsPanel] 订阅语言变化失败:', err);
      }
    }
  });

  return {
    element: panel,
    fabElement: fab,
    show,
    hide,
    toggle,
    isOpen,
    isPointerOverUI,
    setStatus,
    /** 更新模型清单 */
    setModels(nextModels, nextCurrentUrl) {
      models = Array.isArray(nextModels) ? nextModels.slice() : [];
      if (typeof nextCurrentUrl === 'string') currentUrl = nextCurrentUrl;
      renderList();
    },
    /** 标记当前模型（切换完成后调用）；kind 为运行时判定的 Cubism 版本 */
    setCurrentModel(url, displayName, kind) {
      currentUrl = url || '';
      if (typeof kind === 'string' && kind) currentKind = kind;
      renderList();
      // 模型切换后，表情/动作数据随之变化 → 刷新两组控件的可用性与名称
      refreshCycleControls();
      if (displayName) {
        const label = `${displayName}${currentKind ? `（${currentKind}）` : ''}`;
        setStatus(t('general.models.current', `当前模型：${label}`, { name: label }));
      }
    },
    /** 同步缩放滑条为指定值 */
    setScaleValue(percent) {
      const p = percent != null ? percent : 100;
      scaleInput.value = String(p);
      scaleValue.textContent = `${p}%`;
    },
    /** 穿透开关勾选状态（true = 自动穿透） */
    setPenetrateChecked(auto) {
      penetrateCheckbox.checked = !!auto;
    },
    setAlwaysOnTopChecked(value) {
      topCheckbox.checked = !!value;
    },
    /** 重新读取表情/动作数据并刷新两组控件（模型切换或外部数据变更后调用） */
    refreshCycleControls,
    /** 重新读取并展示外部模型地址列表（切换外部目录后调用） */
    refreshExternalDir,
    /** 清空全部外部模型地址（兼容能力，供外部调用） */
    clearExternalDirs,
    /**
     * 更新「已显示模型」区块（转发 instancePanel.setInstances）。
     * 区块模块尚未加载完成时缓存最后一次调用，就绪后立即补渲染。
     *
     * @param {Array<{id:string,name:string,active?:boolean,kind?:string}>} list
     * @param {string|null} [activeId]
     */
    setInstances(list, activeId) {
      const arr = Array.isArray(list) ? list : [];
      // 记录选中实例（L1449 已声明）：优先显式 activeId，其次列表 active 标记
      // → 模型列表点击时据此把切换目标限定为「显示模型」里选中的那一个
      activeInstanceId = (typeof activeId === 'string' && activeId)
        ? activeId
        : ((arr.find((x) => x && x.active) || {}).id || null);
      if (instancePanelCtrl) {
        instancePanelCtrl.setInstances(arr, activeId);
        return;
      }
      pendingInstances = { list: arr, activeId };
    },
    /**
     * 设置同显实例上限（转发 instancePanel.setLimit），并同步「＋」按钮提示文案。
     *
     * @param {number} n
     */
    setInstanceLimit(n) {
      const next = normalizeLimit(n, instanceLimit);
      instanceLimit = next;
      if (instancePanelCtrl) instancePanelCtrl.setLimit(next);
      else pendingInstanceLimit = next;

      const title = buildAddInstanceTitle(next);
      if (title !== addInstanceTitle) {
        addInstanceTitle = title;
        // 「＋」按钮 title 不参与 listSignature，需强制重渲染以更新提示文案
        renderList(true);
      }
    },
    /**
     * 用给定配置同步「全局特效」区块的雨效部分显示（转发 globalEffectsPanel.setConfig）。
     * 区块模块尚未加载完成时缓存最后一次调用，就绪后立即补同步。
     *
     * @param {{enabled?:boolean, level?:string, soundEnabled?:boolean}} cfg
     */
    setRainConfig(cfg) {
      if (globalEffectsPanelCtrl) {
        globalEffectsPanelCtrl.setConfig({ rain: cfg });
        return;
      }
      pendingRainConfig = cfg;
    },
    /**
     * 用给定配置同步「全局特效」区块的特效部分显示（转发 globalEffectsPanel.setConfig）。
     * 区块模块尚未加载完成时缓存最后一次调用，就绪后立即补同步。
     *
     * @param {{enabled?:boolean, kind?:string}} cfg
     */
    setEffectsConfig(cfg) {
      if (globalEffectsPanelCtrl) {
        globalEffectsPanelCtrl.setConfig({ effects: cfg });
        return;
      }
      pendingEffectsConfig = cfg;
    },
    destroy() {
      destroyed = true;
      if (typeof unsubscribeLanguage === 'function') {
        try {
          unsubscribeLanguage();
        } catch (err) {
          console.warn('[settingsPanel] 取消语言订阅失败:', err);
        }
        unsubscribeLanguage = null;
      }
      // 区块自身持有定时器 / 事件监听：一并销毁（其 DOM 随后随面板移除）
      for (const ctrl of [globalEffectsPanelCtrl, instancePanelCtrl, importRootPanelCtrl]) {
        if (ctrl && typeof ctrl.destroy === 'function') {
          try {
            ctrl.destroy();
          } catch (err) {
            console.warn('[settingsPanel] 销毁区块失败:', err);
          }
        }
      }
      globalEffectsPanelCtrl = null;
      instancePanelCtrl = null;
      importRootPanelCtrl = null;
      pendingInstances = null;
      pendingInstanceLimit = null;
      pendingRainConfig = null;
      pendingEffectsConfig = null;
      panel.remove();
      fab.remove();
    }
  };
}

export { createSettingsPanel, computeBounceTarget, visibleLength, MIN_VISIBLE_RATIO };
export default createSettingsPanel;