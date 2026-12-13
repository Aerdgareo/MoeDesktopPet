/**
 * contextMenu.js —— 桌宠右键菜单（打开设置 / 退出）
 *
 * 设计要点（与 chat/bubble.js 一致的「JS 动态建 DOM + 内联样式」风格）：
 *  1. 完全由 JS 动态创建 DOM（不修改 index.html），单例根节点挂到 document.body，
 *     `position:fixed; z-index:9999`（气泡 9998 之上、toast 10000 之下），
 *     深色半透明圆角卡片、白字，确保在透明置顶的桌宠窗口上可见。
 *  2. 对外仅暴露 createPetContextMenu({ onOpenSettings, onQuit }) →
 *     { show(clientX, clientY), hide(), destroy() }，职责单一、可复用。
 *  3. show(x, y)：把菜单放到点击坐标附近，并做视口钳制（不越过右/下边缘、不越出左上角）。
 *  4. 点击「打开设置」→ onOpenSettings()；点击「退出」→ onQuit()；调用后隐藏。
 *  5. 点击菜单外部任意位置、按 Esc、window 失焦(blur)、窗口 resize → 立即隐藏。
 *  6. destroy()：移除根节点与全部全局监听，可安全重复调用。
 *  7. 全流程 try/catch 兜底：回调缺失或抛错均忽略，绝不影响主窗交互。
 *
 * 注意：菜单文本先中文硬编码；后续若接入 i18n，可在此集中替换（见 MENU_LABELS）。
 */

/** 菜单文本（TODO: 后续可改为经 i18n 读取，例如 t('main.contextMenu.openSettings') / t('main.contextMenu.quit')） */
const MENU_LABELS = Object.freeze({
  openSettings: '打开设置',
  quit: '退出'
});

/** 菜单与视口边缘之间的最小留白（px），避免贴边或被裁切 */
const MENU_EDGE_GAP = 8;

/**
 * 创建一个桌宠右键菜单控制器（单例实例，重复 show 复用同一根节点）。
 *
 * @param {{ onOpenSettings?: Function, onQuit?: Function }} [handlers]
 *        菜单项点击回调；缺失或非函数时对应项点击后仅隐藏（不抛错）。
 * @returns {{ show: (clientX:number, clientY:number) => void, hide: () => void, destroy: () => void }}
 */
function createPetContextMenu(handlers) {
  const onOpenSettings = handlers && typeof handlers.onOpenSettings === 'function'
    ? handlers.onOpenSettings
    : null;
  const onQuit = handlers && typeof handlers.onQuit === 'function'
    ? handlers.onQuit
    : null;

  /** 菜单根节点（惰性创建；destroy 后置空） */
  let root = null;
  /** 菜单项节点（便于 destroy 时清理引用） */
  let itemNodes = [];
  /** 当前是否处于显示态（用于全局监听的高效短路） */
  let visible = false;
  /** 是否已销毁（销毁后所有操作变空操作） */
  let destroyed = false;

  // —— 全局监听器引用（便于 add/remove 成对调用，避免泄漏） ——
  /** 点击菜单外部 → 隐藏（捕获阶段，确保先于其它业务 click 处理） */
  function onDocumentMouseDown(event) {
    if (!visible) return;
    try {
      if (root && event && event.target && root.contains(event.target)) return;
    } catch (_) { /* 忽略 contains 异常 */ }
    hide();
  }
  /** 按 Esc → 隐藏 */
  function onDocumentKeyDown(event) {
    if (!visible) return;
    try {
      if (event && (event.key === 'Escape' || event.keyCode === 27)) hide();
    } catch (_) { /* 忽略 */ }
  }
  /** 窗口失焦 → 隐藏 */
  function onWindowBlur() {
    if (!visible) return;
    hide();
  }
  /** 窗口尺寸变化 → 隐藏（避免菜单停在错误位置） */
  function onWindowResize() {
    if (!visible) return;
    hide();
  }

  /** 绑定全局隐藏监听（仅在显示期绑定，隐藏后立即解绑） */
  function addGlobalListeners() {
    try {
      document.addEventListener('mousedown', onDocumentMouseDown, true);
      document.addEventListener('keydown', onDocumentKeyDown, true);
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('resize', onWindowResize);
    } catch (_) { /* 无 document/window 环境忽略 */ }
  }

  /** 解绑全局隐藏监听 */
  function removeGlobalListeners() {
    try {
      document.removeEventListener('mousedown', onDocumentMouseDown, true);
      document.removeEventListener('keydown', onDocumentKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', onWindowResize);
    } catch (_) { /* 忽略 */ }
  }

  /**
   * 创建一个菜单项节点。
   * @param {string} label 文本
   * @param {Function|null} cb 点击回调（可空）
   * @returns {HTMLDivElement}
   */
  function createItem(label, cb) {
    const item = document.createElement('div');
    item.textContent = label;
    item.style.cssText = [
      'padding:8px 16px',
      'border-radius:6px',
      'cursor:pointer',
      'white-space:nowrap',
      'color:#ffffff',
      'text-align:left',
      'transition:background-color 0.12s ease'
    ].join(';');

    // 悬停高亮（内联实现，避免依赖外部 CSS）
    item.addEventListener('mouseenter', () => {
      try { item.style.backgroundColor = 'rgba(255,255,255,0.12)'; } catch (_) { /* 忽略 */ }
    });
    item.addEventListener('mouseleave', () => {
      try { item.style.backgroundColor = 'transparent'; } catch (_) { /* 忽略 */ }
    });

    // 点击：执行回调（异常安全）后隐藏
    item.addEventListener('click', (event) => {
      try {
        if (event) { event.preventDefault(); event.stopPropagation(); }
      } catch (_) { /* 忽略 */ }
      try {
        if (typeof cb === 'function') cb();
      } catch (err) {
        console.warn('[contextMenu] 菜单项回调执行失败（已忽略）:', err);
      } finally {
        hide();
      }
    });

    return item;
  }

  /** 惰性创建菜单 DOM（同一次实例只建一次；无 document 环境安全降级） */
  function ensureDom() {
    if (root || destroyed) return;
    if (typeof document === 'undefined' || !document.body) return;

    root = document.createElement('div');
    root.id = 'pet-context-menu';
    root.className = 'pet-context-menu';
    root.setAttribute('data-role', 'pet-context-menu');
    root.style.cssText = [
      'position:fixed',
      'left:0px',
      'top:0px',
      'z-index:9999',
      'display:none',
      'min-width:140px',
      'padding:6px',
      'box-sizing:border-box',
      'background:rgba(31,36,48,0.95)',   // #1f2430 深色半透明
      'border-radius:10px',
      'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
      'color:#ffffff',
      'font-family:"Microsoft YaHei","PingFang SC",sans-serif',
      'font-size:14px',
      'line-height:1.2',
      'user-select:none',
      '-webkit-user-select:none',
      'text-align:left'
    ].join(';');

    const openItem = createItem(MENU_LABELS.openSettings, onOpenSettings);
    const quitItem = createItem(MENU_LABELS.quit, onQuit);
    itemNodes = [openItem, quitItem];
    root.appendChild(openItem);
    root.appendChild(quitItem);

    document.body.appendChild(root);
  }

  /**
   * 在 (clientX, clientY) 附近显示菜单，并做视口钳制。
   * 重复调用会把已显示的菜单重新定位到新坐标。
   * @param {number} clientX 视口坐标 X（event.clientX）
   * @param {number} clientY 视口坐标 Y（event.clientY）
   */
  function show(clientX, clientY) {
    if (destroyed) return;
    ensureDom();
    if (!root) return;

    // 先置为可见（但隐藏内容测量），以便拿到真实尺寸进行钳制
    root.style.visibility = 'hidden';
    root.style.display = 'block';
    // 先归零定位，避免沿用上次的 left/top 影响 offsetWidth 之外的判断
    root.style.left = '0px';
    root.style.top = '0px';

    const docEl = (typeof document !== 'undefined' && document.documentElement) ? document.documentElement : null;
    const vw = (typeof window !== 'undefined' && Number(window.innerWidth))
      || (docEl && docEl.clientWidth) || 0;
    const vh = (typeof window !== 'undefined' && Number(window.innerHeight))
      || (docEl && docEl.clientHeight) || 0;
    const menuW = root.offsetWidth || 0;
    const menuH = root.offsetHeight || 0;

    let left = Number(clientX) || 0;
    let top = Number(clientY) || 0;

    // 视口钳制：不越过右/下边缘，也不越过左/上留白
    if (vw > 0 && left + menuW + MENU_EDGE_GAP > vw) {
      left = Math.max(MENU_EDGE_GAP, vw - menuW - MENU_EDGE_GAP);
    }
    if (vh > 0 && top + menuH + MENU_EDGE_GAP > vh) {
      top = Math.max(MENU_EDGE_GAP, vh - menuH - MENU_EDGE_GAP);
    }
    if (left < MENU_EDGE_GAP) left = MENU_EDGE_GAP;
    if (top < MENU_EDGE_GAP) top = MENU_EDGE_GAP;

    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(top)}px`;
    root.style.visibility = 'visible';

    if (!visible) {
      visible = true;
      addGlobalListeners();
    }
  }

  /** 隐藏菜单（并解绑全局监听） */
  function hide() {
    visible = false;
    if (root) {
      try { root.style.display = 'none'; } catch (_) { /* 忽略 */ }
    }
    removeGlobalListeners();
  }

  /** 销毁：隐藏、移除节点、清空引用与全局监听（可重复调用） */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    visible = false;
    removeGlobalListeners();
    if (root) {
      try {
        if (root.parentNode) root.parentNode.removeChild(root);
      } catch (_) { /* 忽略 */ }
    }
    root = null;
    itemNodes = [];
  }

  return { show, hide, destroy };
}

export { createPetContextMenu };
export default createPetContextMenu;