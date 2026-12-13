/**
 * importRootPanel.js —— 「模型存放目录」设置区块（R2）
 *
 * 职责：展示后端配置的模型存放目录，并允许用户「选择 / 更改 / 恢复默认」。
 *
 * 设计约束：
 *  - 独立模块（禁止在 settingsPanel.js 内实现），由设置面板创建后挂载；
 *  - DOM 契约（供测试与后续任务按选择器定位）：
 *      [data-role="import-root-section"]  根元素（class="pet-section"）
 *      [data-role="import-root-path"]     路径显示（.pet-value.pet-path，title=完整路径）
 *      [data-role="import-root-pick"]     选择 / 更改按钮
 *      [data-role="import-root-clear"]    恢复默认按钮（仅已设置时可见）
 *  - 数据真源为后端 config.json（经 bridge 读取），**禁止**把路径写入 localStorage；
 *    本模块仅在内存里保留最近一次读取结果用于显示，销毁后即丢弃。
 *  - 样式依赖设置面板注入的 .pet-* 类（settingsPanel.ensureStyle），本文件不重复注入样式。
 *
 * i18n（R14.2）：静态/动态文案均经 `general.importRoot.*` 消息表渲染；
 * 语言变化时按当前路径重新渲染，避免英文界面残留中文。
 */

import { t, applyI18n, onLanguageChange } from '../i18n/index.js';
import './i18n.general.js';

/** 内置中文回退（i18n 缺失 / 取词异常时使用） */
const TEXT = Object.freeze({
  title: '模型存放目录',
  defaultPath: '默认（程序目录 models/）',
  pickUnset: '选择模型存放目录',
  pickSet: '更改模型存放目录',
  clear: '恢复默认',
  hintUnset: '未设置：导入的模型将保存到程序目录 models/。注意：删除模型会彻底删除该目录下的本地文件（不可恢复）',
  hintSet: '导入的模型将保存到该目录下的子文件夹。注意：删除模型会彻底删除该目录下的本地文件（不可恢复）',
  hintUnsupported: '当前外壳不支持设置模型存放目录'
});

/**
 * 防御式取词：缺失时回退内置中文。
 * @param {string} key
 * @param {string} fallback
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
function tr(key, fallback, params) {
  try {
    const value = t(key, params);
    if (typeof value === 'string' && value && value !== key) return value;
  } catch (_) {
    /* i18n 核心异常时回退内置文案 */
  }
  return fallback;
}

/** 创建带类名与文本的元素 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/** 把任意异常转为可读文案（Tauri 侧错误可能是字符串或对象） */
function toErrorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return String(err);
}

/**
 * @typedef {Object} ImportRootPanelDeps
 * @property {object} [bridge]                        bridge.js 导出的桥对象
 * @property {(msg: string) => void} [setStatus]       面板状态行（由 settingsPanel 透传）
 * @property {() => (Promise<void>|void)} [onChanged]  值变化后回调（宿主借此刷新模型列表）
 */

/**
 * 创建「模型存放目录」设置区块。
 *
 * @param {ImportRootPanelDeps} deps
 * @returns {{
 *   element: HTMLElement,
 *   refresh: () => Promise<string|null>,
 *   getPath: () => string|null,
 *   destroy: () => void
 * }}
 */
export function createImportRootPanel(deps) {
  const cfg = deps || {};
  const bridge = cfg.bridge || null;
  const externalSetStatus = typeof cfg.setStatus === 'function' ? cfg.setStatus : null;
  const onChanged = typeof cfg.onChanged === 'function' ? cfg.onChanged : null;

  const capabilities = (bridge && bridge.capabilities) || {};
  // 仅 Tauri 外壳提供模型存放目录命令；Electron / 浏览器着色为「不支持」
  const supported = capabilities.importRoot === true;

  // ---------------- DOM 结构 ----------------

  const root = el('div', 'pet-section');
  root.dataset.role = 'import-root-section';

  const row = el('div', 'pet-row');
  const titleEl = el('span', 'pet-label', tr('general.importRoot.title', TEXT.title));
  titleEl.setAttribute('data-i18n', 'general.importRoot.title');
  row.appendChild(titleEl);

  const defaultPathText = tr('general.importRoot.defaultPath', TEXT.defaultPath);
  const pathEl = el('span', 'pet-value pet-path', defaultPathText);
  pathEl.dataset.role = 'import-root-path';
  pathEl.title = defaultPathText;
  row.appendChild(pathEl);

  const pickBtn = el('button', 'pet-btn', tr('general.importRoot.pickUnset', TEXT.pickUnset));
  pickBtn.type = 'button';
  pickBtn.dataset.role = 'import-root-pick';
  pickBtn.title = tr('general.importRoot.pickTitle', '选择导入模型的保存目录');

  const clearBtn = el('button', 'pet-btn', tr('general.importRoot.clear', TEXT.clear));
  clearBtn.type = 'button';
  clearBtn.dataset.role = 'import-root-clear';
  clearBtn.title = tr('general.importRoot.clearTitle', '清除自定义导入目录，恢复默认落点');
  clearBtn.hidden = true;

  const statusEl = el('div', 'pet-status', tr('general.importRoot.hintUnset', TEXT.hintUnset));

  root.appendChild(row);
  root.appendChild(pickBtn);
  root.appendChild(clearBtn);
  root.appendChild(statusEl);

  if (!supported) {
    // 外壳不支持：置灰并说明原因，避免「按钮可点却空操作」
    pickBtn.disabled = true;
    clearBtn.disabled = true;
    const unsupported = tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported);
    pickBtn.title = unsupported;
    clearBtn.title = unsupported;
  }

  // ---------------- 内部状态 ----------------

  /** 最近一次读取到的路径（仅用于显示，非持久化数据源） */
  let currentPath = null;
  let destroyed = false;
  /** 请求/回调进行中标记：阻止重复点击造成的并发写入 */
  let inFlight = false;

  /**
   * 输出提示：优先交给宿主面板的状态行（settingsPanel 透传），缺省写到本区块状态行。
   * 处理函数异常不应打断 UI 流程，故吞掉 setStatus 自身的异常并回退本地行。
   */
  function publishStatus(message) {
    const text = message == null ? '' : String(message);
    if (externalSetStatus) {
      try {
        externalSetStatus(text);
        return;
      } catch (err) {
        console.warn('[importRootPanel] setStatus 回调失败:', err);
      }
    }
    statusEl.textContent = text;
  }

  /**
   * 依据路径值刷新显示（路径文本 / title / 按钮文案 / 恢复默认可见性 / 提示文案）。
   * 只更新展示，不发起任何后端调用。
   *
   * @param {*} path 后端返回的路径（任意类型，内部统一归一）
   */
  function applyPath(path) {
    currentPath = typeof path === 'string' && path.trim().length > 0 ? path : null;
    const defaultPathText = tr('general.importRoot.defaultPath', TEXT.defaultPath);
    const pickTitle = tr('general.importRoot.pickTitle', '选择导入模型的保存目录');
    const clearTitle = tr('general.importRoot.clearTitle', '清除自定义导入目录，恢复默认落点');

    if (!supported) {
      pathEl.textContent = defaultPathText;
      pathEl.title = defaultPathText;
      pickBtn.textContent = tr('general.importRoot.pickUnset', TEXT.pickUnset);
      pickBtn.title = tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported);
      clearBtn.textContent = tr('general.importRoot.clear', TEXT.clear);
      clearBtn.title = tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported);
      clearBtn.hidden = true;
      statusEl.textContent = tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported);
      return;
    }

    if (currentPath) {
      pathEl.textContent = currentPath;
      // 长路径由 .pet-path 单行省略，完整路径经 title 展示
      pathEl.title = currentPath;
      pickBtn.textContent = tr('general.importRoot.pickSet', TEXT.pickSet);
      pickBtn.title = pickTitle;
      clearBtn.textContent = tr('general.importRoot.clear', TEXT.clear);
      clearBtn.title = clearTitle;
      clearBtn.hidden = false;
      statusEl.textContent = tr('general.importRoot.hintSet', TEXT.hintSet);
      return;
    }

    pathEl.textContent = defaultPathText;
    pathEl.title = defaultPathText;
    pickBtn.textContent = tr('general.importRoot.pickUnset', TEXT.pickUnset);
    pickBtn.title = pickTitle;
    clearBtn.textContent = tr('general.importRoot.clear', TEXT.clear);
    clearBtn.title = clearTitle;
    clearBtn.hidden = true;
    statusEl.textContent = tr('general.importRoot.hintUnset', TEXT.hintUnset);
  }

  /** 通知宿主「值已变化」（例如刷新模型列表）；回调异常只记录，不影响面板可用性 */
  async function notifyChanged() {
    if (!onChanged || destroyed) return;
    try {
      await Promise.resolve(onChanged());
    } catch (err) {
      console.warn('[importRootPanel] onChanged 回调失败:', err);
    }
  }

  // ---------------- 对外方法 ----------------

  /**
   * 从后端重新读取模型存放目录并刷新显示（读失败按「未设置」降级）。
   *
   * @returns {Promise<string|null>} 当前路径；未设置 / 不支持 / 已销毁 → null
   */
  async function refresh() {
    if (destroyed) return currentPath;

    if (!supported || !bridge || typeof bridge.getImportRoot !== 'function') {
      applyPath(null);
      return null;
    }

    let path = null;
    try {
      path = await bridge.getImportRoot();
    } catch (err) {
      // getImportRoot 自身吞错返回 null；此处仅防御自定义 bridge 实现抛错的情况
      console.warn('[importRootPanel] 读取模型存放目录失败:', err && err.message);
      path = null;
    }
    if (destroyed) return currentPath;

    applyPath(path);
    return currentPath;
  }

  /** 当前显示的模型存放目录（同步读取，不发起请求；未设置 / 不支持 → null） */
  function getPath() {
    return currentPath;
  }

  /** 选择 / 更改模型存放目录：成功后刷新显示并通知宿主 */
  async function handlePick() {
    if (destroyed || !supported || inFlight) return;
    if (!bridge || typeof bridge.pickImportRoot !== 'function') {
      publishStatus(tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported));
      return;
    }

    inFlight = true;
    let ok = false;
    try {
      // 严格模式：选择器异常 / 写配置失败会抛 Error
      await bridge.pickImportRoot();
      ok = true;
    } catch (err) {
      console.warn('[importRootPanel] 选择模型存放目录失败:', err);
      // 失败时保留既有显示（以配置为准），仅提示原因
      publishStatus(tr('general.importRoot.pickFailed', '设置模型存放目录失败：{error}', { error: toErrorMessage(err) }));
    } finally {
      inFlight = false;
    }
    if (!ok || destroyed) return;

    // 取消时后端返回当前值（未改动），统一重新读取避免分叉
    await refresh();
    await notifyChanged();
  }

  /** 恢复默认导入落点：成功后刷新显示并通知宿主 */
  async function handleClear() {
    if (destroyed || !supported || inFlight) return;
    if (!bridge || typeof bridge.clearImportRoot !== 'function') {
      publishStatus(tr('general.importRoot.hintUnsupported', TEXT.hintUnsupported));
      return;
    }

    inFlight = true;
    let ok = false;
    try {
      await bridge.clearImportRoot();
      ok = true;
    } catch (err) {
      console.warn('[importRootPanel] 恢复默认导入位置失败:', err);
      publishStatus(tr('general.importRoot.clearFailed', '恢复默认导入位置失败：{error}', { error: toErrorMessage(err) }));
    } finally {
      inFlight = false;
    }
    if (!ok || destroyed) return;

    await refresh();
    await notifyChanged();
  }

  /** 幂等销毁：解绑事件并移除 DOM（重复调用无副作用） */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (typeof unsubscribeLanguage === 'function') {
      try {
        unsubscribeLanguage();
      } catch (err) {
        console.warn('[importRootPanel] 取消语言订阅失败:', err);
      }
      unsubscribeLanguage = null;
    }
    pickBtn.removeEventListener('click', handlePick);
    clearBtn.removeEventListener('click', handleClear);
    currentPath = null;
    if (root.parentNode) root.parentNode.removeChild(root);
    else if (typeof root.remove === 'function') root.remove();
  }

  // ---------------- 事件绑定与 i18n 订阅 ----------------

  /** 语言变化：重译标题/按钮/提示（按最近一次路径重绘） */
  function refreshLocalized() {
    if (destroyed) return;
    applyI18n(root);
    applyPath(currentPath);
  }

  let unsubscribeLanguage = null;
  try {
    unsubscribeLanguage = onLanguageChange(() => refreshLocalized());
  } catch (err) {
    console.warn('[importRootPanel] 订阅语言变化失败:', err);
    unsubscribeLanguage = null;
  }

  pickBtn.addEventListener('click', handlePick);
  clearBtn.addEventListener('click', handleClear);

  if (supported) {
    // 首次进入即按后端配置渲染（失败已在 refresh 内降级，不会产生未捕获异常）
    refresh().catch((err) => {
      console.warn('[importRootPanel] 初始读取模型存放目录失败:', err);
    });
  } else {
    applyPath(null);
  }

  return {
    element: root,
    refresh,
    getPath,
    destroy
  };
}