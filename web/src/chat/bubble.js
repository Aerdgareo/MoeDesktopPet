/**
 * bubble.js —— 桌宠窗口内聊天气泡层（C-BUBBLE@3）
 *
 * 设计要点：
 *  1. 完全由 JS 动态创建 DOM（不修改 index.html），挂到 document.body；
 *     根 `div#pet-chat-bubble.pet-chat-bubble[data-role="pet-chat-bubble"]`，
 *     文本 `span[data-role="pet-chat-bubble-text"]`。
 *  2. 固定层级 z-index 9998（雨 canvas 9997 之上、toast 10000 之下），`pointer-events:none` 不抢占点击。
 *  3. 样式来自 chatPrefs 七字段（C-CHAT-PREFS@3，气泡只消费其中 5 个样式字段）：
 *       bubbleTextColor  → 文字内色（填充）
 *       bubbleStrokeColor→ 文字外色（描边 + 多层阴影）
 *       bubbleFontFamily → 字体
 *       bubbleFontSize   → 字号（12–48 整数，默认 18）
 *       bubbleStrokeWidth→ 描边宽度（0–2，且 ≤fontSize/8，默认 0.4；0 = 无描边）
 *     缺失/非法一律回退 DEFAULT_BUBBLE_STYLE。
 *  4. 清晰度（R5/R3，见 applyStyle 注释）：整数像素定位、整数阴影偏移、
 *     `-webkit-font-smoothing:antialiased` + `text-rendering:geometricPrecision`；
 *     不使用 transform/filter 做位移，避免合成层重采样导致发虚。
 *  5. 描边宽度使用 C-CHAT-PREFS@3 的 `normalizeStrokeWidth(raw, fontSize)` 同式归一：
 *     `0 → -webkit-text-stroke:0 transparent + text-shadow:none`（完全无描边）；
 *     `>0（含默认 0.4）→ 外色描边 + 8 方向 ±1px 阴影 + 1px 柔化外圈`（小数值同样保留阴影）。
 *  6. 跟随当前活动桌宠：水平居中后 clamp 到可视区域；垂直优先置于桌宠上方（整体上移，
 *     避免气泡落在屏幕下方），上方空间不足时回退到桌宠下方，且始终不遮挡桌宠本体、不越出视口上边界。
 *  7. 文本超长截断并在末尾追加 `…`；显示后按文本长度定时隐藏（4–20s）；新消息替换旧气泡并重置计时。
 *
 * 对外提供两种构造器（互相兼容、共享同一底层实现）：
 *  - `createChatBubble(deps)`：`show(text, style?)`，text 原样渲染（不自动加前缀）。
 *  - `createBubbleLayer(deps)`：`show(petName, text, style?)`，自动拼 `Petname：` 前缀。
 */

/** 默认气泡样式（C-BUBBLE@3 冻结默认值；用户口径：0.4 描边 + 18px 字号 + 文字阴影） */
const DEFAULT_BUBBLE_STYLE = Object.freeze({
  textColor: '#ffffff',
  strokeColor: '#000000',
  fontFamily: 'Microsoft YaHei',
  fontSize: 18,
  strokeWidth: 0.4
});

/** 字号合法区间（C-CHAT-PREFS@3） */
const BUBBLE_MIN_FONT_SIZE = 12;
const BUBBLE_MAX_FONT_SIZE = 48;
/** 字体名最大长度（与后端归一化保持一致） */
const BUBBLE_FONT_FAMILY_MAX = 64;
/** Petname 最大长度（与 C-CHAT-PREFS@3 一致） */
const BUBBLE_PET_NAME_MAX = 32;
/** 缺省角色名 */
const BUBBLE_DEFAULT_PET_NAME = 'Moe';

/** 单条文本最多展示的 Unicode 码点数，超出截断并追加省略号 */
const BUBBLE_MAX_CHARS = 240;
/** 定位更新最小间隔（ms）：ticker 每帧回调下做节流，避免频繁 layout */
const BUBBLE_POSITION_THROTTLE_MS = 100;
/** 自动隐藏时长区间（ms）：按文本长度线性递增并 clamp */
const BUBBLE_HIDE_MIN_MS = 4000;
const BUBBLE_HIDE_MAX_MS = 20000;
const BUBBLE_HIDE_MS_PER_CHAR = 120;
/** 气泡与视口边缘之间的最小留白（px） */
const BUBBLE_EDGE_GAP = 8;
/**
 * 气泡与人物锚点之间的间距（px）。
 * 负值 = 允许气泡轻微压入锚点包围盒，用于抵消 Live2D 模型画布的透明边距，使文字视觉上更贴近人物。
 * 2026-12-05 用户要求「再靠近点」：6 → -12。
 */
const BUBBLE_ANCHOR_GAP = -12;

/** #rrggbb 颜色校验 */
const BUBBLE_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * 数值钳制。
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * 计算气泡摆放位置（纯函数，便于单测）。
 *
 * 水平：气泡放在桌宠人物的「对侧」，始终与人物相邻而不覆盖人物本体——
 *  - 人物中心位于屏幕右半 → 气泡放到人物左侧，气泡右缘 = 人物左缘 - 间距；
 *  - 人物中心位于屏幕左半 → 镜像到人物右侧，气泡左缘 = 人物右缘 + 间距。
 *  人物跨过屏幕中线拖动时自动切换侧别；最终钳制到视口内（左右边界留 EDGE_GAP）。
 *
 * 垂直：与人物「中下部/腿边」对齐——以人物高度 85% 处为气泡垂直中心，再钳制到视口内。
 *
 * @param {{x:number,y:number,width:number,height:number}} anchor 人物包围盒（主窗视口坐标）
 * @param {{width:number,height:number}} viewport 视口尺寸
 * @param {number} bubbleW 气泡宽度
 * @param {number} bubbleH 气泡高度
 * @returns {{left:number,top:number}} 取整后的 left/top（px）
 */
function computeBubblePlacement(anchor, viewport, bubbleW, bubbleH) {
  const width = Math.max(0, Number(viewport && viewport.width) || 0);
  const height = Math.max(0, Number(viewport && viewport.height) || 0);
  const w = Math.max(0, Number(bubbleW) || 0);
  const h = Math.max(0, Number(bubbleH) || 0);
  const centerX = anchor.x + anchor.width / 2;
  const maxLeft = Math.max(BUBBLE_EDGE_GAP, width - w - BUBBLE_EDGE_GAP);

  let left;
  if (centerX >= width / 2) {
    // 人物在右半屏 → 气泡贴人物左侧
    left = anchor.x - BUBBLE_ANCHOR_GAP - w;
  } else {
    // 人物在左半屏 → 气泡贴人物右侧（镜像）
    left = anchor.x + anchor.width + BUBBLE_ANCHOR_GAP;
  }
  left = clampNumber(left, BUBBLE_EDGE_GAP, maxLeft);

  // 垂直：与人物「中下部/腿边」对齐（人物高度 85% 处居中气泡），更贴近人物下方
  const anchorLowerY = anchor.y + anchor.height * 0.85;
  const topRaw = anchorLowerY - h / 2;
  const maxTop = Math.max(BUBBLE_EDGE_GAP, height - h - BUBBLE_EDGE_GAP);
  const top = Math.min(maxTop, Math.max(BUBBLE_EDGE_GAP, topRaw));

  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * 按 Unicode 码点截断字符串（避免把代理对切成半个字符）。
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
function truncateByCodePoints(value, max) {
  if (typeof value !== 'string' || max <= 0) return '';
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
}

/**
 * 归一颜色：仅接受 `#rrggbb`，否则回退给定默认值；统一转小写。
 * @param {*} value
 * @param {string} fallback
 * @returns {string}
 */
function normalizeColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return BUBBLE_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

/**
 * 归一字体：非空字符串且截断到上限，否则默认。
 * 注册表字体别名（`Microsoft YaHei & Microsoft YaHei UI`）里的 `&` 会让 CSS 整条声明失效，
 * 故只保留首个 `&` 之前的族名（与 bridge / 后端同式）。
 * @param {*} value
 * @returns {string}
 */
function normalizeFontFamily(value) {
  if (typeof value !== 'string') return DEFAULT_BUBBLE_STYLE.fontFamily;
  const cut = value.search(/[&＆]/);
  const head = cut === -1 ? value : value.slice(0, cut);
  const trimmed = truncateByCodePoints(head.trim(), BUBBLE_FONT_FAMILY_MAX);
  return trimmed || DEFAULT_BUBBLE_STYLE.fontFamily;
}

/**
 * 归一字号：仅接受整数；非整数/非法 → 18；<12 → 12；>48 → 48。
 * @param {*} value
 * @returns {number}
 */
function normalizeFontSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return DEFAULT_BUBBLE_STYLE.fontSize;
  }
  return clampNumber(value, BUBBLE_MIN_FONT_SIZE, BUBBLE_MAX_FONT_SIZE);
}

/**
 * 归一描边宽度（C-CHAT-PREFS@3 / C-BUBBLE@3 冻结纯函数，必须与后端/bridge 同式）：
 *  - 非 number / 非有限数 → 默认 0.4；
 *  - 先钳 0..2；
 *  - 再与字号联动钳制：min(w, fontSize/8)，字号非法 → 18；
 *  - 四舍五入保留 2 位小数（0 合法）。
 * @param {*} raw
 * @param {number} fontSize
 * @returns {number} 实际生效描边宽度（px）
 */
function normalizeStrokeWidth(raw, fontSize) {
  let width = (typeof raw === 'number' && Number.isFinite(raw)) ? raw : DEFAULT_BUBBLE_STYLE.strokeWidth;
  width = clampNumber(width, 0, 2);
  const fs = normalizeFontSize(fontSize);
  width = Math.min(width, fs / 8);
  return Math.round(width * 100) / 100;
}

/**
 * 归一气泡样式（仅样式字段；prefix 单独处理，不进入持久样式）。
 * 描边宽度依赖字号，故先归一字号再计算生效描边。
 * @param {{textColor?:string,strokeColor?:string,fontFamily?:string,fontSize?:number,strokeWidth?:number}|null|undefined} style
 * @returns {{textColor:string,strokeColor:string,fontFamily:string,fontSize:number,strokeWidth:number}}
 */
function normalizeBubbleStyle(style) {
  const src = style && typeof style === 'object' ? style : {};
  const fontSize = normalizeFontSize(src.fontSize);
  return {
    textColor: normalizeColor(src.textColor, DEFAULT_BUBBLE_STYLE.textColor),
    strokeColor: normalizeColor(src.strokeColor, DEFAULT_BUBBLE_STYLE.strokeColor),
    fontFamily: normalizeFontFamily(src.fontFamily),
    fontSize,
    strokeWidth: normalizeStrokeWidth(src.strokeWidth, fontSize)
  };
}

/**
 * 归一角色名：trim、截断；空 → `Moe`。
 * @param {*} petName
 * @returns {string}
 */
function normalizePetName(petName) {
  if (typeof petName !== 'string') return BUBBLE_DEFAULT_PET_NAME;
  const trimmed = truncateByCodePoints(petName.trim(), BUBBLE_PET_NAME_MAX);
  return trimmed || BUBBLE_DEFAULT_PET_NAME;
}

/**
 * 默认气泡前缀：中文全角冒号 `Petname：`（R14.4 / C-BUBBLE@3）。
 * @param {string} petName
 * @returns {string}
 */
function defaultBubblePrefix(petName) {
  return `${normalizePetName(petName)}：`;
}

/**
 * 解析完整前缀（含冒号）；显式 prefix 优先，其次 getBubblePrefix，最后内置全角前缀。
 * 注意：prefix 视为完整前缀，调用方/气泡层不得二次追加。
 * @param {{prefix?:string}|null|undefined} style
 * @param {string} petName
 * @param {((petName:string)=>string)|null|undefined} getPrefix
 * @returns {string}
 */
function resolveBubblePrefix(style, petName, getPrefix) {
  if (style && typeof style.prefix === 'string' && style.prefix.trim()) {
    return style.prefix;
  }
  if (typeof getPrefix === 'function') {
    try {
      const injected = getPrefix(petName);
      if (typeof injected === 'string' && injected.trim()) return injected;
    } catch (_) { /* 回退内置前缀 */ }
  }
  return defaultBubblePrefix(petName);
}

/**

 * 8 方向 ±1px 整数偏移 + 1px 柔化外圈，全部使用外色；用于兼容不支持 `-webkit-text-stroke` 的环境。
 * @param {string} strokeColor
 * @returns {string}
 */
function buildTextShadow(strokeColor) {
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
 * 安全读取 devicePixelRatio（无 window / 非法值 → 1）。
 * @returns {number}
 */
function readDevicePixelRatio() {
  if (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0) {
    return window.devicePixelRatio;
  }
  return 1;
}

/**
 * 监听 devicePixelRatio 变化（显示缩放 / 跨屏拖动时触发），变化后重新应用清晰度参数。
 * 无 matchMedia 时退化为 window.resize 监听；返回幂等清理函数。
 * @param {() => void} onChange
 * @returns {() => void}
 */
function watchDevicePixelRatio(onChange) {
  if (typeof window === 'undefined') return () => {};
  let mql = null;
  let mediaHandler = null;
  let resizeHandler = null;
  let disposed = false;

  /** 解绑当前监听（保留 disposed 状态） */
  function unbind() {
    if (mql) {
      try {
        if (typeof mql.removeEventListener === 'function' && mediaHandler) {
          mql.removeEventListener('change', mediaHandler);
        } else if (typeof mql.removeListener === 'function' && mediaHandler) {
          mql.removeListener(mediaHandler);
        }
      } catch (_) { /* 忽略 */ }
    }
    mql = null;
    mediaHandler = null;
    if (resizeHandler && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('resize', resizeHandler); } catch (_) { /* 忽略 */ }
    }
    resizeHandler = null;
  }

  /** 重新绑定到当前 DPR 的 media query + resize 兜底 */
  function bind() {
    if (disposed) return;
    unbind();
    const handler = () => {
      if (disposed) return;
      bind();          // DPR 已变化 → 重新绑定到新的 dppx 查询
      try { onChange(); } catch (_) { /* 忽略回调异常 */ }
    };
    if (typeof window.matchMedia === 'function') {
      try {
        mql = window.matchMedia(`(resolution: ${readDevicePixelRatio()}dppx)`);
        if (mql && typeof mql.addEventListener === 'function') {
          mediaHandler = handler;
          mql.addEventListener('change', mediaHandler);
        } else if (mql && typeof mql.addListener === 'function') {
          mediaHandler = handler;
          mql.addListener(mediaHandler);
        } else {
          mql = null;
        }
      } catch (_) {
        mql = null;
      }
    }
    if (!mql && typeof window.addEventListener === 'function') {
      resizeHandler = handler;
      window.addEventListener('resize', resizeHandler);
    }
  }

  bind();
  return function dispose() {
    if (disposed) return;
    disposed = true;
    unbind();
  };
}

/**
 * 底层气泡核心：负责 DOM 创建、样式、定位跟随与定时隐藏。
 * @param {{
 *   getAnchor?: () => ({x:number,y:number,width:number,height:number}|null),
 *   getViewport?: () => ({width:number,height:number}),
 *   ticker?: { add(fn:Function):void, remove(fn:Function):void }
 * }} deps
 * @returns {{
 *   render: (text:string, style?:object)=>void,
 *   hide: ()=>void,
 *   setStyle: (style:object)=>void,
 *   destroy: ()=>void
 * }}
 */
function createBubbleCore(deps = {}) {
  const getAnchor = typeof deps.getAnchor === 'function' ? deps.getAnchor : () => null;
  const getViewport = typeof deps.getViewport === 'function' ? deps.getViewport : () => ({
    width: typeof window !== 'undefined' ? window.innerWidth || 0 : 0,
    height: typeof window !== 'undefined' ? window.innerHeight || 0 : 0
  });

  /** @type {HTMLElement|null} */
  let root = null;
  /** @type {HTMLElement|null} */
  let textEl = null;

  let hideTimer = 0;
  let positionTimer = 0;
  let tickerFn = null;
  let lastTickAt = 0;
  let visible = false;
  let destroyed = false;
  /** @type {() => void} */
  let disposeDprWatcher = () => {};
  let currentStyle = { ...DEFAULT_BUBBLE_STYLE };

  /** 惰性创建 DOM（无 document 环境安全降级为空操作） */
  function ensureDom() {
    if (root || destroyed) return;
    if (typeof document === 'undefined' || !document.body) return;

    root = document.createElement('div');
    root.id = 'pet-chat-bubble';
    root.className = 'pet-chat-bubble';
    root.setAttribute('data-role', 'pet-chat-bubble');
    // 基线：只放布局/可见性；动态清晰度参数统一在 applyStyle() 写入，避免两处定义分叉
    root.style.cssText = [
      'position:fixed',
      'z-index:9998',
      'pointer-events:none',
      'display:none',
      'max-width:min(60vw,560px)',
      'max-height:30vh',
      'overflow:hidden',
      'white-space:pre-wrap',
      'word-break:break-word',
      'background:transparent',
      'text-align:center'
    ].join(';');

    textEl = document.createElement('span');
    textEl.setAttribute('data-role', 'pet-chat-bubble-text');
    root.appendChild(textEl);

    applyStyle();
    document.body.appendChild(root);

    // DPR 变化（125% ⇄ 150% 缩放、跨屏拖动）时重新应用整数像素参数
    disposeDprWatcher = watchDevicePixelRatio(() => {
      applyStyle();
      if (visible) updatePosition();
    });
  }

  /**
   * 将 currentStyle 写入根元素。
   *
   * 清晰度/描边参数（R3/R5）：
   *  - font-size / line-height(1.35) / font-weight(600)：保证小字号也足够可读；
   *  - strokeWidth === 0：`-webkit-text-stroke:0 transparent` + `text-shadow:none`，完全无描边/无阴影；
   *  - strokeWidth > 0：外色描边（宽度已按字号联动钳制，0.1 步进）+ 8 方向 ±1px 整数偏移
   *    + 1px 柔化外圈，为不支持 stroke 的环境兜底，且偏移均为整数；
   *  - text-rendering:geometricPrecision + -webkit-font-smoothing:antialiased：关闭字距取整抖动，
   *    白字边缘保持锐利；
   *  - 不使用 transform / filter 位移：避免被提升为独立合成层后二次重采样（最常见的“文字糊”原因）。
   */
  function applyStyle() {
    if (!root) return;
    const style = currentStyle;
    const strokeWidth = style.strokeWidth;

    // D4 / R5.2 验证说明：
    //  - font-family / font-size 直接写根元素的内联 style（`root.style.*`），
    //    气泡内文本 span 继承根元素，故设置页修改后实际生效（可用 getComputedStyle 断言）；
    //  - 同时落 `data-bubble-font-family` / `data-bubble-font-size` 便于运行时排查（非渲染依赖）。
    root.style.color = style.textColor;
    root.style.fontFamily = `${style.fontFamily}, "Microsoft YaHei", sans-serif`;
    root.style.fontSize = `${style.fontSize}px`;
    root.style.lineHeight = '1.35';
    root.style.fontWeight = '600';
    root.style.textRendering = 'geometricPrecision';
    // Chromium/WebView2 下有效；非标准属性使用 setProperty 写法
    root.style.setProperty('-webkit-font-smoothing', 'antialiased');
    if (strokeWidth > 0) {
      root.style.setProperty('-webkit-text-stroke', `${strokeWidth}px ${style.strokeColor}`);
      root.style.textShadow = buildTextShadow(style.strokeColor);
    } else {
      // 0 = 无描边：显式透明描边 + 清除所有描边阴影（覆盖上一次的 >0 样式）
      root.style.setProperty('-webkit-text-stroke', '0 transparent');
      root.style.textShadow = 'none';
    }
    // 便于 DOM 断言 / 线上排查不同缩放下的实际渲染参数
    root.setAttribute('data-bubble-dpr', String(readDevicePixelRatio()));
    root.setAttribute('data-bubble-stroke-width', String(strokeWidth));
    root.setAttribute('data-bubble-font-family', style.fontFamily);
    root.setAttribute('data-bubble-font-size', String(style.fontSize));
  }

  /** 读取当前活动桌宠锚点（异常 → null） */
  function safeAnchor() {
    try {
      const anchor = getAnchor();
      if (!anchor || typeof anchor !== 'object') return null;
      const x = Number(anchor.x);
      const y = Number(anchor.y);
      const width = Number(anchor.width);
      const height = Number(anchor.height);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
      if (width <= 0 || height <= 0) return null;
      return { x, y, width, height };
    } catch (_) {
      return null;
    }
  }

  /** 读取视口尺寸（异常 → 窗口尺寸兜底） */
  function safeViewport() {
    let width = 0;
    let height = 0;
    try {
      const vp = getViewport();
      if (vp && typeof vp === 'object') {
        width = Number(vp.width);
        height = Number(vp.height);
      }
    } catch (_) { /* 忽略，走窗口兜底 */ }
    if (!Number.isFinite(width) || width <= 0) {
      width = typeof window !== 'undefined' ? window.innerWidth || 0 : 0;
    }
    if (!Number.isFinite(height) || height <= 0) {
      height = typeof window !== 'undefined' ? window.innerHeight || 0 : 0;
    }
    return { width, height };
  }

  /**
   * 根据人物锚点重新定位气泡：放在人物「对侧」（右半屏 → 左侧，左半屏 → 右侧），
   * 垂直与人物中下部对齐，最终钳制到视口内，不覆盖人物本体。
   * 具体摆放计算见纯函数 `computeBubblePlacement`，便于单测。
   * 锚点缺失 → 直接隐藏（无桌宠时不显示悬浮气泡）。
   * 所有写入的 left/top 均取整（R5.1：半像素定位会导致文字整体发虚）。
   */
  function updatePosition() {
    if (!root || !visible) return;
    const anchor = safeAnchor();
    if (!anchor) {
      hide();
      return;
    }
    const viewport = safeViewport();
    const bw = Number(root.offsetWidth) || 0;
    const bh = Number(root.offsetHeight) || 0;
    const placement = computeBubblePlacement(anchor, viewport, bw, bh);
    root.style.left = `${placement.left}px`;
    root.style.top = `${placement.top}px`;
  }

  /** 定时隐藏：到时直接隐藏（避免依赖 CSS transition 在透明窗口下的表现差异） */
  function scheduleHide(charCount) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
    const duration = clampNumber(
      charCount * BUBBLE_HIDE_MS_PER_CHAR,
      BUBBLE_HIDE_MIN_MS,
      BUBBLE_HIDE_MAX_MS
    );
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      hide();
    }, duration);
  }

  /** 隐藏气泡（保留 DOM，便于下次复用） */
  function hide() {
    visible = false;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
    if (root) root.style.display = 'none';
  }

  /**
   * 渲染并显示气泡文本（text 原样渲染；是否需要前缀由调用方决定）。
   * @param {string} text
   * @param {{textColor?:string,strokeColor?:string,fontFamily?:string,fontSize?:number,strokeWidth?:number}} [style]
   */
  function render(text, style) {
    if (destroyed) return;
    if (typeof text !== 'string' || !text.trim()) {
      hide();
      return;
    }
    if (style && typeof style === 'object') {
      currentStyle = normalizeBubbleStyle({ ...currentStyle, ...style });
    }
    ensureDom();
    if (!root || !textEl) return;

    applyStyle();
    const charCount = Array.from(text).length;
    const displayText = truncateByCodePoints(text, BUBBLE_MAX_CHARS)
      + (charCount > BUBBLE_MAX_CHARS ? '…' : '');
    textEl.textContent = displayText;

    root.style.display = 'block';
    root.setAttribute('aria-live', 'polite');
    visible = true;

    updatePosition();
    scheduleHide(charCount);
  }

  /**
   * 更新默认样式（不重绘文本）。
   * @param {{textColor?:string,strokeColor?:string,fontFamily?:string,fontSize?:number,strokeWidth?:number}} style
   */
  function setStyle(style) {
    if (style && typeof style === 'object') {
      currentStyle = normalizeBubbleStyle({ ...currentStyle, ...style });
      applyStyle();
    }
  }

  /** ticker 帧回调（节流到约 100ms 一次） */
  function onTick() {
    const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
    if (now - lastTickAt < BUBBLE_POSITION_THROTTLE_MS) return;
    lastTickAt = now;
    if (visible) updatePosition();
  }

  /** 启动定位循环：优先复用 PIXI ticker，缺失则退化为 setInterval */
  function startPositionLoop() {
    if (destroyed) return;
    if (deps.ticker && typeof deps.ticker.add === 'function') {
      tickerFn = onTick;
      try {
        deps.ticker.add(tickerFn);
        return;
      } catch (_) {
        tickerFn = null; // 退化到 setInterval
      }
    }
    positionTimer = setInterval(onTick, BUBBLE_POSITION_THROTTLE_MS);
  }

  /** 销毁：移除 DOM、定时器、ticker 回调与 DPR 监听 */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    hide();
    if (positionTimer) {
      clearInterval(positionTimer);
      positionTimer = 0;
    }
    if (tickerFn && deps.ticker && typeof deps.ticker.remove === 'function') {
      try { deps.ticker.remove(tickerFn); } catch (_) { /* 忽略 */ }
    }
    tickerFn = null;
    try { disposeDprWatcher(); } catch (_) { /* 忽略 */ }
    disposeDprWatcher = () => {};
    if (root && root.parentNode) {
      try { root.parentNode.removeChild(root); } catch (_) { /* 忽略 */ }
    }
    root = null;
    textEl = null;
  }

  // 先建 DOM（若可用），再启动定位循环
  ensureDom();
  startPositionLoop();

  return { render, hide, setStyle, destroy };
}

/**
 * C-BUBBLE@3 契约构造器：`show(text, style?)`，text 原样渲染（需要前缀时由调用方传入完整文本）。
 * `style.prefix` 对本构造器不生效。
 * @param {{
 *   getAnchor?: () => ({x:number,y:number,width:number,height:number}|null),
 *   getViewport?: () => ({width:number,height:number}),
 *   ticker?: object,
 *   style?: {textColor?:string,strokeColor?:string,fontFamily?:string,fontSize?:number,strokeWidth?:number}
 * }} deps
 * @returns {{show:(text:string,style?:object)=>void, hide:()=>void, setStyle:(style:object)=>void, destroy:()=>void}}
 */
function createChatBubble(deps = {}) {
  const core = createBubbleCore({
    getAnchor: deps.getAnchor,
    getViewport: deps.getViewport,
    ticker: deps.ticker
  });
  if (deps.style) core.setStyle(deps.style);
  return {
    show(text, style) {
      core.render(text, style);
    },
    hide: core.hide,
    setStyle: core.setStyle,
    destroy: core.destroy
  };
}

/**
 * 任务签名构造器：`show(petName, text, style?)`，自动拼接完整前缀（缺省 `Petname：`）。
 * 样式优先使用显式 style，其次 `getPrefs()`（同步返回 ChatPrefs 缓存），最后回退默认。
 *
 * @param {{
 *   getAnchor?: () => ({x:number,y:number,width:number,height:number}|null),
 *   getPrefs?: () => ({bubbleTextColor?:string,bubbleStrokeColor?:string,bubbleFontFamily?:string,bubbleFontSize?:number,bubbleStrokeWidth?:number}|null),
 *   getBubblePrefix?: (petName:string)=>string,
 *   getViewport?: () => ({width:number,height:number}),
 *   ticker?: object
 * }} deps
 * @returns {{show:(petName:string,text:string,style?:object)=>void, hide:()=>void, setStyle:(style:object)=>void, destroy:()=>void}}
 */
function createBubbleLayer(deps = {}) {
  const getPrefs = typeof deps.getPrefs === 'function' ? deps.getPrefs : () => null;
  const getBubblePrefix = typeof deps.getBubblePrefix === 'function' ? deps.getBubblePrefix : null;
  const core = createBubbleCore({
    getAnchor: deps.getAnchor,
    getViewport: deps.getViewport,
    ticker: deps.ticker
  });

  /** 从 getPrefs() 读取 ChatPrefs 七字段中的样式字段（异常 → 空对象；缺失键不覆盖） */
  function prefsStyle() {
    try {
      const prefs = getPrefs();
      if (!prefs || typeof prefs !== 'object') return {};
      /** @type {{textColor?:string,strokeColor?:string,fontFamily?:string,fontSize?:number,strokeWidth?:number}} */
      const style = {};
      if (typeof prefs.bubbleTextColor === 'string') style.textColor = prefs.bubbleTextColor;
      if (typeof prefs.bubbleStrokeColor === 'string') style.strokeColor = prefs.bubbleStrokeColor;
      if (typeof prefs.bubbleFontFamily === 'string') style.fontFamily = prefs.bubbleFontFamily;
      if (typeof prefs.bubbleFontSize === 'number') style.fontSize = prefs.bubbleFontSize;
      if (typeof prefs.bubbleStrokeWidth === 'number') style.strokeWidth = prefs.bubbleStrokeWidth;
      return style;
    } catch (_) {
      return {};
    }
  }

  return {
    show(petName, text, style) {
      const content = typeof text === 'string' ? text : '';
      // 空内容不显示空气泡（R4.3）：拼接名前先判空
      if (!content.trim()) {
        core.hide();
        return;
      }
      const name = normalizePetName(petName);
      const explicit = style && typeof style === 'object' ? style : null;
      const mergedStyle = explicit ? { ...prefsStyle(), ...explicit } : prefsStyle();
      // prefix 视为完整前缀（含冒号），不得重复追加
      const prefix = resolveBubblePrefix(explicit, name, getBubblePrefix);
      core.render(`${prefix}${content}`, mergedStyle);
    },
    hide: core.hide,
    setStyle: core.setStyle,
    destroy: core.destroy
  };
}

export { createChatBubble, createBubbleLayer, computeBubblePlacement, normalizeStrokeWidth, DEFAULT_BUBBLE_STYLE };
export default createChatBubble;