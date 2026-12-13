/**
 * bridge.js —— 桌宠外壳统一桥（Electron / Tauri / 浏览器降级）
 *
 * 目标：让 Web 渲染层用一套接口同时驱动 Electron 与 Tauri 两套外壳，
 * 浏览器直开（纯前端调试）时全部降级为 no-op，保证本地无需外壳即可预览。
 *
 * 外壳约定（由外壳侧提供，缺失即降级）：
 *   Electron (preload 注入 window.petAPI)：
 *     - setInteractive(bool)                  高级语义：true = 窗口可点，false = 鼠标穿透
 *     - 或 setIgnoreMouseEvents(bool, opts)   低级语义：true = 穿透
 *     - setAlwaysOnTop(bool)
 *     - quit()
 *     - getModelList() -> Promise<Array>      可选（外壳登记 + 外部目录合并清单）
 *     - importModel()  -> Promise<Object|null> 可选
 *     - scanModelResources(url) -> Promise<Object|null> 可选（主进程扫描模型目录资源）
 *     - pickExternalModelsDir()/getExternalModelsDirs()/removeExternalModelsDir()/clearExternalModelsDirs() 可选（外部模型地址，多根）
 *     - modelsBaseUrl                        外部模型协议基址（如 'petmodels://local/'）
 *     - 兼容旧接口 getExternalModelsDir()/clearExternalModelsDir()
 *   Tauri (window.__TAURI__)：
 *     - 主窗口 setIgnoreCursorEvents(bool) / setAlwaysOnTop(bool) / close()
 *     - 自定义命令（见 src-tauri/src/lib.rs）：
 *         invoke('get_model_list') / invoke('import_model') / invoke('delete_model', { idOrPath })
 *         invoke('poll_cursor') / invoke('set_interactive', { interactive })
 *         invoke('get_external_models_dirs') / invoke('pick_external_models_dir')
 *         invoke('remove_external_models_dir', { idOrPath }) / invoke('clear_external_models_dirs')
 *     - 外部模型资源经 Tauri asset 协议（convertFileSrc）暴露给 WebView
 *     - 模型来源三条：内置 models/（随前端分发）＋「导入到 exe 同级 models/」＋「引用外部文件夹」。
 *
 * 穿透语义说明（重要）：
 *   - Electron：`setIgnoreMouseEvents(true, { forward: true })` 穿透时仍能收到 mousemove，
 *     故直接由 mousemove 做「悬停命中判定」→ `canForwardMouseMove = true`。
 *   - Tauri：`setIgnoreCursorEvents(true)` 不转发 mousemove，无法悬停探测，故改为
 *     「Rust 侧读取窗口内光标（`poll_cursor`）→ 前端命中判定」的轮询方案 → `canPollCursor = true`。
 *   两者都能实现「鼠标在人物/设置面板上可点，其余区域点击穿透到桌面」。
 *
 * 双外壳共存说明（重要）：
 *   本文件同时服务于 Electron 与 Tauri：优先取 `window.petAPI`（Electron preload），
 *   否则取 `window.__TAURI__` 并走 invoke 命令。两种运行时的能力分支并存，互不干扰。
 *
 * C-BRIDGE-RUNTIME@1（plan §2.2.3，**仅新增**，不改变既有方法与返回语义）：
 *   - 设置窗口：openSettingsWindow() / closeSettingsWindow()
 *   - 窗口总线：sendSettingsCommand(type,payload) / onSettingsCommand(cb) /
 *               reportPetState(state) / getPetState() / onPetStateChanged(cb)
 *   - 番茄钟：getPomodoroState() / getPomodoroConfig() / setPomodoroConfig(cfg) /
 *             pomodoroStart() / pomodoroPause() / pomodoroReset() /
 *             onPomodoroChanged(cb) / onPomodoroComplete(cb)
 *   - 大模型：getLlmConfig() / setLlmConfig(cfg) / llmChat(messages)
 *   映射：Tauri → invoke(命令名) / event.listen(事件名)；
 *         Electron → window.petAPI.*；浏览器 → 安全空值（null/false/no-op）。
 *   安全：getLlmConfig 只暴露掩码；任何分支都不把 payload/密钥写入日志。
 *
 * C-BRIDGE-CHAT@1（plan §2.2.6，**仅新增**，不改变既有方法与返回语义）：
 *   - 输入条窗口：openChatInputWindow() / closeChatInputWindow() → Promise<boolean>
 *   - 角色设定：getChatPrefs() → ChatPrefs / setChatPrefs(patch) → Promise<boolean>
 *       （四字段白名单 + 前端归一：petName/systemPrompt/bubbleTextColor/bubbleFontFamily）
 *   - 聊天总线：sendChatInput(text, requestId?) / reportChatResult(payload) /
 *               reportChatLog(messages) / onChatInput(cb) / onChatResult(cb) / onChatLog(cb)
 *   映射：Tauri → invoke('*_chat_*') / event.listen('pet-chat-*')；
 *         Electron → preload 同名方法；浏览器 → false / 默认对象 / no-op 取消函数。
 *   能力：capabilities.chatWindow / chatPrefs / chatBus。
 *   安全：不打印聊天正文或 Key；错误文本经脱敏，聊天内容不持久化。
 *
 * C-BRIDGE@2（plan §2.2，**仅新增 / 仅扩展**，不改变既有方法与返回语义）：
 *   - 聊天偏好扩为 6 字段（新增 bubbleStrokeColor / bubbleFontSize），仍走白名单 patch；
 *   - 系统字体：listSystemFonts() → { fonts, fallback }（进程内缓存；browser/失败→默认）；
 *   - UI 偏好：getUiPrefs() / setUiPrefs(patch)（uiLanguage ∈ zh|en、布尔启动提示）；
 *   - 应用版本：getAppVersion() → string（失败回退 '1.1.0'）；
 *   - 聊天导出：saveChatExport(input) → { ok, canceled, path?, error? }；
 *   - 文字样式窗：openTextStyleWindow() / closeTextStyleWindow() → Promise<boolean>。
 *   映射：Tauri → invoke('get_chat_prefs'|'set_chat_prefs'|'list_system_fonts'|... )；
 *         Electron → preload 同名方法；browser → 默认值 / false / 不支持文案。
 *   能力：capabilities.systemFonts / uiPrefs / appInfo / chatExport / textStyleWindow；
 *         chatPrefs 继续表示 get/setChatPrefs 可用。日志不打印正文 / systemPrompt / Key。
 *
 * C-BRIDGE@3（plan §2.2，**仅新增 / 仅扩展**，不改变既有方法与返回语义）：
 *   - ChatPrefs 扩为 7 字段（新增 bubbleStrokeWidth，默认 0.4；与后端同式钳制 0..2 且 ≤字号/8）；
 *   - UiPrefs 扩为 3 字段（新增 chatOpenOnDoubleClick，默认 true）；
 *   - 记忆：getMemoryState / setMemorySettings / appendMemoryItems / deleteMemoryItem /
 *           clearMemoryHistory / setMemorySummary / clearAllMemory；
 *   - 更新检查：checkLatestRelease() → UpdateResult（永远三态对象，不抛错）；
 *   - 外链：openExternalUrl(url) → Promise<boolean>（前端同样执行白名单校验）。
 *   映射：Tauri → invoke('*_memory_*' | 'check_latest_release' | 'open_external_url')；
 *         Electron → preload 同名方法；browser → 读默认 / 写 false / 更新 error / 外链 window.open。
 *   能力：capabilities.memory / updateCheck / externalLink；既有字段不变。
 *   安全：日志只含方法名与状态，不打印 content / systemPrompt / summary / apiKey。
 */

const ELECTRON_API_KEYS = ['petAPI', 'desktopPetAPI', 'electronAPI'];

/** @returns {Object|null} Electron preload 暴露的 API 对象 */
function getElectronApi() {
  if (typeof window === 'undefined') return null;
  for (const key of ELECTRON_API_KEYS) {
    const api = window[key];
    if (api && typeof api === 'object') return api;
  }
  return null;
}

/** @returns {Object|null} Tauri 全局对象 */
function getTauriGlobal() {
  if (typeof window === 'undefined') return null;
  return window.__TAURI__ || null;
}

/**
 * 外部模型协议基址（Electron 外壳经 preload 暴露，如 'petmodels://local/'）。
 * 渲染层据此把相对模型路径解析到外部 models/ 目录；
 * Tauri 下无此基址（内置模型走相对路径、外部模型走 asset 协议），故为空串。
 * @returns {string}
 */
function getModelsBaseUrl() {
  const api = getElectronApi();
  const v = api && api.modelsBaseUrl;
  return typeof v === 'string' && v.length > 0 ? v : '';
}

const modelsBaseUrl = getModelsBaseUrl();

/** @returns {Object|null} Tauri 当前窗口对象（兼容 v1 / v2） */
function getTauriWindow() {
  const tauri = getTauriGlobal();
  if (!tauri) return null;
  const ns = tauri.window || tauri.webviewWindow || tauri.webview;
  if (!ns) return null;
  try {
    // Tauri v2: getCurrentWindow()；Tauri v1: getCurrent()
    if (typeof ns.getCurrentWindow === 'function') return ns.getCurrentWindow();
    if (typeof ns.getCurrent === 'function') return ns.getCurrent();
  } catch (err) {
    console.warn('[bridge] 获取 Tauri 窗口失败:', err);
  }
  // 某些构建直接暴露 appWindow
  return ns.appWindow || null;
}

/** 调用 Tauri 命令（不存在则返回 null） */
async function tauriInvoke(command, args) {
  const tauri = getTauriGlobal();
  if (!tauri) return null;
  // v2: __TAURI__.core.invoke；v1: __TAURI__.invoke
  const core = tauri.core || tauri;
  const invoke = core && core.invoke;
  if (typeof invoke !== 'function') return null;
  try {
    return await invoke(command, args);
  } catch (err) {
    console.warn(`[bridge] Tauri 命令 ${command} 不可用:`, err && err.message);
    return null;
  }
}

/**
 * 调用 Tauri 命令（严格模式：失败时**抛出**，由调用方捕获并展示具体错误）。
 *
 * 用于「导入模型 / 删除模型 / 外部目录增删」等用户可见操作：
 * 这些操作失败时必须让用户看到原因（例如目标目录不可写、被占用、越界），
 * 若沿用 [`tauriInvoke`] 的「吞错返回 null」，前端只能显示含糊的「已取消 / 失败」，
 * 表现为「点了没反应」。故此处单独提供严格版本。
 *
 * @param {string} command
 * @param {object} [args]
 * @throws {Error} 环境不支持 / 命令执行失败
 */
async function tauriInvokeStrict(command, args) {
  const tauri = getTauriGlobal();
  if (!tauri) throw new Error('当前环境不支持 Tauri 命令（未检测到 window.__TAURI__）');
  const core = tauri.core || tauri;
  const invoke = core && core.invoke;
  if (typeof invoke !== 'function') throw new Error('Tauri invoke 不可用');
  try {
    return await invoke(command, args);
  } catch (err) {
    // Tauri invoke 的错误可能是字符串或对象；统一转成可读 Error
    const msg = err && typeof err === 'object' && err.message ? err.message : String(err);
    throw new Error(msg);
  }
}

/** Tauri 是否提供 convertFileSrc（asset 协议 URL 转换） */
function getTauriConvertFileSrc() {
  const tauri = getTauriGlobal();
  if (!tauri) return null;
  const core = tauri.core || tauri;
  const conv = core && core.convertFileSrc;
  return typeof conv === 'function' ? conv : null;
}

/**
 * 将「绝对磁盘路径」解析为 WebView 可加载的 URL。
 *   - Tauri：经 convertFileSrc（asset 协议）转换；缺失时原样返回（由调用方降级）。
 *   - Electron / 浏览器：原样返回（Electron 侧模型统一经 petmodels:// 基址解析）。
 * @param {string} p 绝对路径（如 D:\\models\\foo\\foo.model3.json）
 * @returns {string}
 */
function toAssetUrl(p) {
  if (!p) return '';
  const s = String(p);
  // 已是完整 URL（http/https/asset/tauri/petmodels/data/blob/file…）→ 原样返回；
  // 但排除 Windows 盘符（D:\ 形如 "D:"，会被协议正则误判）。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  if (runtime === 'tauri') {
    const conv = getTauriConvertFileSrc();
    if (conv) {
      try {
        // Windows：convertFileSrc 会把 Windows 路径分隔符 `\` 编码为 `%5C`，
        // 使 asset URL 仅剩「一段」路径（除首斜杠外无分隔符）。而
        // pixi-live2d-display 用 url.resolve 解析相对子资源（moc3/贴图/motion3…），
        // 单段 URL 会导致解析后**丢掉整个目录** → 子资源 404/Network error。
        // 故把编码分隔符还原为 `/`，恢复正常的 URL 层级（Tauri 侧会 percent-decode
        // 回 `D:/…` 正斜杠路径，Windows 文件访问同样有效）。
        return conv(s).replace(/%5C/gi, '/').replace(/%2F/gi, '/');
      } catch (_) { /* 回退原路径 */ }
    }
  }
  return s;
}

/** 统一把同步/异步返回值都收敛为 Promise，避免调用方区分 */
function toPromise(value) {
  return value && typeof value.then === 'function' ? value : Promise.resolve(value);
}

function detectRuntime() {
  if (getElectronApi()) return 'electron';
  if (getTauriGlobal()) return 'tauri';
  return 'browser';
}

const runtime = detectRuntime();

/**
 * 依据「外壳真实提供的方法」派生能力集，避免出现"按钮被启用却空操作"。
 *
 * 关键：不能只凭 runtime 判定能力（例如 Electron 未必暴露 importModel/getModelList），
 * 必须逐个检测对应方法是否真实存在于外壳暴露的 API 上。
 *
 * @returns {{interactive:boolean, alwaysOnTop:boolean, quit:boolean, modelList:boolean, importModel:boolean, deleteModel:boolean, scanResources:boolean, externalModels:boolean, externalModelsDir:boolean, importRoot:boolean}}
 */
function deriveCapabilities() {
  if (runtime === 'electron') {
    const api = getElectronApi() || {};
    return {
      interactive: typeof api.setInteractive === 'function' || typeof api.setIgnoreMouseEvents === 'function',
      alwaysOnTop: typeof api.setAlwaysOnTop === 'function',
      quit: typeof api.quit === 'function',
      // 仅当 preload 确实暴露了对应方法时才为 true
      modelList: typeof api.getModelList === 'function',
      importModel: typeof api.importModel === 'function',
      // 删除模型（外壳提供删除方法时才为 true；Electron 侧如有 deleteModel 即可用）
      deleteModel: typeof api.deleteModel === 'function',
      // 主进程目录扫描（补齐未声明的 motion3/exp3/pose3）
      scanResources: typeof api.scanModelResources === 'function',
      // 外部模型协议可用（模型脱离 asar，经 petmodels:// 读取）
      externalModels: modelsBaseUrl.length > 0,
      // 外部模型地址（多根：挑选追加 / 读取全部 / 删除 / 清空）；
      // 新接口优先，兼容旧单目录接口（pickExternalModelsDir + getExternalModelsDir）
      externalModelsDir: typeof api.pickExternalModelsDir === 'function'
        && (typeof api.getExternalModelsDirs === 'function' || typeof api.getExternalModelsDir === 'function'),
      // 导入根目录（模型导入落点的父目录）：Electron 经 preload IPC、Tauri 经 invoke 提供；
      // 三个方法齐全才视为可用，避免"按钮被启用却空操作"（跨壳一致，R4.4）
      importRoot: typeof api.getImportRoot === 'function'
        && typeof api.pickImportRoot === 'function'
        && typeof api.clearImportRoot === 'function',
      // C-BRIDGE-RUNTIME@1：按 preload 是否真实暴露派生（缺失即让 UI 置灰，R4.3）
      settingsWindow: typeof api.openSettings === 'function',
      windowBus: typeof api.reportPetState === 'function'
        || (typeof api.sendSettingsCommand === 'function' && typeof api.getPetState === 'function'),
      pomodoro: typeof api.getPomodoroState === 'function'
        && typeof api.pomodoroStart === 'function',
      llm: typeof api.getLlmConfig === 'function'
        && typeof api.llmChat === 'function',
      // C-LLM-STREAM@1：流式推送需要「发起 + 订阅分片」两个方法齐全
      streamChat: typeof api.llmChatStream === 'function'
        && typeof api.onChatStream === 'function',
      // C-AUTOSTART@1：读写开机自启
      autostart: typeof api.getAutostart === 'function'
        && typeof api.setAutostart === 'function',
      // C-BRIDGE-CHAT@1：按 preload 真实暴露的方法派生（缺失即让 UI 置灰）
      chatWindow: typeof api.openChatInputWindow === 'function'
        && typeof api.closeChatInputWindow === 'function',
      chatPrefs: typeof api.getChatPrefs === 'function'
        && typeof api.setChatPrefs === 'function',
      chatBus: typeof api.sendChatInput === 'function'
        && typeof api.onChatInput === 'function',
      // C-BRIDGE@2：按 preload 真实暴露的方法派生（缺失即让 UI 置灰）
      systemFonts: typeof api.listSystemFonts === 'function',
      uiPrefs: typeof api.getUiPrefs === 'function'
        && typeof api.setUiPrefs === 'function',
      appInfo: typeof api.getAppVersion === 'function',
      chatExport: typeof api.saveChatExport === 'function',
      textStyleWindow: typeof api.openTextStyleWindow === 'function'
        && typeof api.closeTextStyleWindow === 'function',
      // C-BRIDGE@3：七个记忆方法齐全才视为可用（缺失即让记忆页置灰）
      memory: typeof api.getMemoryState === 'function'
        && typeof api.setMemorySettings === 'function'
        && typeof api.appendMemoryItems === 'function'
        && typeof api.deleteMemoryItem === 'function'
        && typeof api.clearMemoryHistory === 'function'
        && typeof api.setMemorySummary === 'function'
        && typeof api.clearAllMemory === 'function',
      updateCheck: typeof api.checkLatestRelease === 'function',
      externalLink: typeof api.openExternalUrl === 'function'
    };
  }

  if (runtime === 'tauri') {
    const tauri = getTauriGlobal() || {};
    const core = tauri.core || tauri;
    const hasInvoke = typeof core.invoke === 'function';
    const win = getTauriWindow();
    // 外部模型经 Tauri asset 协议（convertFileSrc）暴露；命令侧由 lib.rs 实现
    const hasAsset = typeof core.convertFileSrc === 'function';
    return {
      // Tauri 外壳实现的自定义命令（src-tauri/src/lib.rs）：
      // set_interactive / set_always_on_top / quit + 模型/外部目录相关命令
      interactive: hasInvoke || !!(win && typeof win.setIgnoreCursorEvents === 'function'),
      alwaysOnTop: hasInvoke || !!(win && typeof win.setAlwaysOnTop === 'function'),
      quit: hasInvoke
        || !!(win && typeof win.close === 'function')
        || !!(tauri.app && typeof tauri.app.exit === 'function'),
      // 以下能力由 lib.rs 的对应命令提供（见 src-tauri/src/lib.rs）：
      // get_model_list / import_model / delete_model / *external_models_dir*
      modelList: hasInvoke,
      importModel: hasInvoke,
      deleteModel: hasInvoke,
      scanResources: false, // 目录资源扫描命令暂未在 Tauri 侧实现（前端据此跳过补齐）
      externalModels: hasAsset,
      externalModelsDir: hasInvoke,
      // 导入根目录（lib.rs 的 get/pick/clear_import_root 命令；配置存后端 config.json）
      importRoot: hasInvoke,
      // 光标轮询（lib.rs 的 poll_cursor 命令）：Tauri 的 setIgnoreCursorEvents 不转发
      // mousemove，故以「Rust 侧读取窗口内光标 → 前端命中判定」实现「逐区穿透」。
      pollCursor: hasInvoke,
      // C-BRIDGE-RUNTIME@1：命令由 lib.rs 提供，与既有 modelList 同口径（有 invoke 即视为可用）
      settingsWindow: hasInvoke,
      windowBus: hasInvoke,
      pomodoro: hasInvoke,
      llm: hasInvoke,
      // C-LLM-STREAM@1：llm_chat_stream 命令 + event.listen（分片经事件推送）
      streamChat: hasInvoke && typeof (tauri.event || tauri.events || {}).listen === 'function',
      // C-AUTOSTART@1：get_autostart / set_autostart 命令已由 lib.rs 注册
      autostart: hasInvoke,
      // C-BRIDGE-CHAT@1：命令名固定，Tauri 侧有 invoke 即视为可用
      chatWindow: hasInvoke,
      chatPrefs: hasInvoke,
      chatBus: hasInvoke,
      // C-BRIDGE@2：命令已由 lib.rs 注册，有 invoke 即视为可用
      systemFonts: hasInvoke,
      uiPrefs: hasInvoke,
      appInfo: hasInvoke,
      chatExport: hasInvoke,
      textStyleWindow: hasInvoke,
      // C-BRIDGE@3：记忆 / 更新检查 / 外链命令由 Tauri 后端注册，有 invoke 即视为可用
      memory: hasInvoke,
      updateCheck: hasInvoke,
      externalLink: hasInvoke
    };
  }

  // 浏览器直开：全部不可用（降级 no-op）
  return {
    interactive: false,
    alwaysOnTop: false,
    quit: false,
    modelList: false,
    importModel: false,
    deleteModel: false,
    scanResources: false,
    externalModels: false,
    externalModelsDir: false,
    importRoot: false,
    // C-BRIDGE-RUNTIME@1：浏览器直开无外壳能力，全部置灰
    settingsWindow: false,
    windowBus: false,
    pomodoro: false,
    llm: false,
    // C-LLM-STREAM@1 / C-AUTOSTART@1：浏览器直开无外壳能力
    streamChat: false,
    autostart: false,
    // C-BRIDGE-CHAT@1：浏览器直开无外壳能力
    chatWindow: false,
    chatPrefs: false,
    chatBus: false,
    // C-BRIDGE@2：浏览器直开同样全部置灰
    systemFonts: false,
    uiPrefs: false,
    appInfo: false,
    chatExport: false,
    textStyleWindow: false,
    // C-BRIDGE@3：浏览器直开无记忆 / 更新检查 / 外链外壳能力
    memory: false,
    updateCheck: false,
    externalLink: false
  };
}

const capabilities = deriveCapabilities();

// 记录最近一次的交互状态，避免每次 mousemove 都跨进程通信
let lastInteractive = null;

/**
 * 是否让窗口接收鼠标点击。
 * @param {boolean} interactive true = 窗口可点；false = 鼠标穿透
 * @returns {Promise<boolean>} 实际是否成功应用（浏览器降级返回 true）
 */
async function setInteractive(interactive) {
  const value = !!interactive;
  if (lastInteractive === value) return true;
  lastInteractive = value;

  if (runtime === 'electron') {
    const api = getElectronApi();
    try {
      if (typeof api.setInteractive === 'function') {
        await toPromise(api.setInteractive(value));
        return true;
      }
      if (typeof api.setIgnoreMouseEvents === 'function') {
        // Electron 约定：ignore=true 即穿透；forward 保证穿透时仍能收到 mousemove
        await toPromise(api.setIgnoreMouseEvents(!value, { forward: true }));
        return true;
      }
    } catch (err) {
      console.warn('[bridge] setInteractive 失败:', err);
    }
    return false;
  }

  if (runtime === 'tauri') {
    // 优先走**自定义命令** `set_interactive`（lib.rs 实现，不受前端 ACL 限制，最可靠）。
    // 原因：Tauri 的 `core:window:default` 并不包含 `allow-set-ignore-cursor-events`，
    // 直接调用 `window.setIgnoreCursorEvents` 会被权限系统拒绝并抛错；本项目通过
    // 自定义 IPC 命令在两端口径一致地切换穿透。
    const tauri = getTauriGlobal();
    const core = tauri && (tauri.core || tauri);
    if (core && typeof core.invoke === 'function') {
      await tauriInvoke('set_interactive', { interactive: value });
      return true;
    }
    // 回退：极少数无 invoke 的环境 → 尝试窗口对象方法（需 window 权限）
    const win = getTauriWindow();
    try {
      if (win && typeof win.setIgnoreCursorEvents === 'function') {
        await toPromise(win.setIgnoreCursorEvents(!value));
        return true;
      }
    } catch (err) {
      console.warn('[bridge] setIgnoreCursorEvents 失败:', err && err.message);
    }
    return false;
  }

  // 浏览器：窗口本就接收全部事件，无需处理
  return true;
}

/**
 * 设置窗口是否置顶。
 * @param {boolean} alwaysOnTop
 * @returns {Promise<boolean>}
 */
async function setAlwaysOnTop(alwaysOnTop) {
  const value = !!alwaysOnTop;

  if (runtime === 'electron') {
    const api = getElectronApi();
    try {
      if (typeof api.setAlwaysOnTop === 'function') {
        await toPromise(api.setAlwaysOnTop(value));
        return true;
      }
    } catch (err) {
      console.warn('[bridge] setAlwaysOnTop 失败:', err);
    }
    return false;
  }

  if (runtime === 'tauri') {
    // 优先走自定义命令 set_always_on_top（同样不受前端 ACL 限制），并回退窗口方法
    const tauri = getTauriGlobal();
    const core = tauri && (tauri.core || tauri);
    if (core && typeof core.invoke === 'function') {
      await tauriInvoke('set_always_on_top', { enabled: value });
      return true;
    }
    const win = getTauriWindow();
    try {
      if (win && typeof win.setAlwaysOnTop === 'function') {
        await toPromise(win.setAlwaysOnTop(value));
        return true;
      }
    } catch (err) {
      console.warn('[bridge] setAlwaysOnTop 失败:', err && err.message);
    }
    return false;
  }

  return false;
}

/** 退出桌宠外壳。浏览器降级为尝试关闭当前页。 */
async function quit() {
  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.quit === 'function') {
      await toPromise(api.quit());
      return true;
    }
    return false;
  }

  if (runtime === 'tauri') {
    // 优先走 lib.rs 的 quit 命令真正退出应用；
    // 注意：window.close() 会被外壳的 CloseRequested 处理拦截为「隐藏到托盘」，故仅作兜底。
    const win = getTauriWindow();
    if (!win || typeof win.close !== 'function') {
      const app = getTauriGlobal() && getTauriGlobal().app;
      if (app && typeof app.exit === 'function') {
        await toPromise(app.exit(0));
        return true;
      }
    }
    await tauriInvoke('quit');
    return true;
  }

  // 浏览器：仅做提示，避免直接关闭用户标签页
  console.info('[bridge] 浏览器环境不支持 quit()，已忽略。');
  return false;
}

/**
 * 获取外壳提供的可用模型清单（可空）。
 * @returns {Promise<Array|null>} [{ id, name, url, type, source }] 或 null
 */
async function getModelList() {
  // 外壳未提供该能力：直接返回 null，不发起无谓调用（避免"启用却空操作"）
  if (!capabilities.modelList) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.getModelList === 'function') {
      try {
        const list = await toPromise(api.getModelList());
        return Array.isArray(list) ? list : null;
      } catch (err) {
        console.warn('[bridge] getModelList 失败:', err);
      }
    }
    return null;
  }

  if (runtime === 'tauri') {
    const list = await tauriInvoke('get_model_list');
    return Array.isArray(list) ? list : null;
  }

  return null;
}

/**
 * 通过外壳的文件选择器导入模型（可空）。
 * @returns {Promise<Object|null>} 模型描述对象 { id, name, url, type } 或 null
 */
async function importModel() {
  // 外壳未提供该能力：直接返回 null（调用方据此禁用按钮/给出提示）
  if (!capabilities.importModel) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.importModel === 'function') {
      try {
        const model = await toPromise(api.importModel());
        return model && typeof model === 'object' ? model : null;
      } catch (err) {
        console.warn('[bridge] importModel 失败:', err);
      }
    }
    return null;
  }

  if (runtime === 'tauri') {
    // 严格模式：导入失败（选择器异常 / 目录无入口 / 复制失败）会抛错，
    // 由 main.js 的 importModelFlow 捕获并给出可见提示，不再静默为「已取消」。
    // 返回 null 仅表示用户在两次选择器中均取消。
    const model = await tauriInvokeStrict('import_model');
    return model && typeof model === 'object' ? model : null;
  }

  // 浏览器：不提供导入模型能力（capabilities.importModel = false，上方已提前返回）
  return null;
}

/**
 * 扫描指定模型入口目录下的动作 / 表情 / 姿势资源（可空）。
 *
 * 用途：渲染进程在 file:// 下无法枚举目录，改由主进程读盘；用于补齐
 * 「目录里存在但未在入口 .model3.json 中声明」的 motion3 / exp3 / pose3。
 * 外壳不具备该能力时返回 null，调用方据此跳过补齐逻辑。
 *
 * @param {string} modelUrl 模型入口 URL 或相对 web/ 的路径（如 models/xxx/yyy.model3.json）
 * @returns {Promise<Object|null>} { ok, motions, expressions, poses, modelDirRel }（或 { ok:false, error }）；不可用为 null
 */
async function scanModelResources(modelUrl) {
  // 外壳未提供该能力：直接返回 null（不发起无谓调用，避免"启用却空操作"）
  if (!capabilities.scanResources) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.scanModelResources === 'function') {
      try {
        const res = await toPromise(api.scanModelResources(modelUrl));
        return res && typeof res === 'object' ? res : null;
      } catch (err) {
        console.warn('[bridge] scanModelResources 失败:', err);
      }
    }
    return null;
  }

  // Tauri / 浏览器：未实现该能力
  return null;
}

/**
 * 挑选「外部模型文件夹」（追加到已添加列表，可空）。
 * 用途：让用户指定任意磁盘上的模型目录，与内置 models/ 并存并合并进模型列表。
 * 外壳不具备该能力（浏览器 / 旧 Electron）时返回 null。
 *
 * @returns {Promise<Array<{id:string,path:string}>|null>} 成功返回地址数组；取消 / 不可用返回 null
 */
async function pickExternalModelsDir() {
  if (!capabilities.externalModelsDir) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.pickExternalModelsDir === 'function') {
      try {
        const dirs = await toPromise(api.pickExternalModelsDir());
        if (Array.isArray(dirs)) return dirs;
        // 兼容旧外壳：返回字符串路径 → 包成单元素数组
        if (typeof dirs === 'string' && dirs) return [{ id: 'r1', path: dirs }];
      } catch (err) {
        console.warn('[bridge] pickExternalModelsDir 失败:', err);
      }
    }
    return null;
  }

  if (runtime === 'tauri') {
    // lib.rs: pick_external_models_dir → 弹目录选择器、追加并返回全部地址
    const dirs = await tauriInvokeStrict('pick_external_models_dir');
    return Array.isArray(dirs) ? dirs : null;
  }

  return null;
}

/**
 * 读取当前全部外部模型地址（数组，可空）。
 * @returns {Promise<Array<{id:string,path:string}>>} 地址数组；不可用返回 []
 */
async function getExternalModelsDirs() {
  if (!capabilities.externalModelsDir) return [];

  if (runtime === 'electron') {
    const api = getElectronApi();
    try {
      if (typeof api.getExternalModelsDirs === 'function') {
        const dirs = await toPromise(api.getExternalModelsDirs());
        return Array.isArray(dirs) ? dirs : [];
      }
      // 兼容旧外壳：只有单一 getExternalModelsDir → 包成数组
      if (typeof api.getExternalModelsDir === 'function') {
        const dir = await toPromise(api.getExternalModelsDir());
        return typeof dir === 'string' && dir ? [{ id: 'r1', path: dir }] : [];
      }
    } catch (err) {
      console.warn('[bridge] getExternalModelsDirs 失败:', err);
    }
    return [];
  }

  if (runtime === 'tauri') {
    const dirs = await tauriInvoke('get_external_models_dirs');
    return Array.isArray(dirs) ? dirs : [];
  }

  return [];
}

/**
 * 删除指定外部模型地址（入参为稳定 id 或绝对路径，可空）。
 * @param {string} idOrPath
 * @returns {Promise<Array<{id:string,path:string}>>} 删除后的地址数组；不可用返回 []
 */
async function removeExternalModelsDir(idOrPath) {
  if (!capabilities.externalModelsDir) return [];

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.removeExternalModelsDir === 'function') {
      try {
        const dirs = await toPromise(api.removeExternalModelsDir(idOrPath));
        return Array.isArray(dirs) ? dirs : [];
      } catch (err) {
        console.warn('[bridge] removeExternalModelsDir 失败:', err);
      }
    }
    return [];
  }

  if (runtime === 'tauri') {
    const dirs = await tauriInvokeStrict('remove_external_models_dir', { idOrPath });
    return Array.isArray(dirs) ? dirs : [];
  }

  return [];
}

/**
 * 清空全部外部模型地址（可空）。
 * @returns {Promise<boolean>} 是否成功清空；不可用 / 失败返回 false
 */
async function clearExternalModelsDirs() {
  if (!capabilities.externalModelsDir) return false;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.clearExternalModelsDirs === 'function') {
      try {
        return !!(await toPromise(api.clearExternalModelsDirs()));
      } catch (err) {
        console.warn('[bridge] clearExternalModelsDirs 失败:', err);
      }
    }
    // 兼容旧外壳：无新方法时退回旧 clearExternalModelsDir
    if (typeof api.clearExternalModelsDir === 'function') {
      try {
        return !!(await toPromise(api.clearExternalModelsDir()));
      } catch (err) {
        console.warn('[bridge] clearExternalModelsDir 失败:', err);
      }
    }
    return false;
  }

  if (runtime === 'tauri') {
    const ok = await tauriInvokeStrict('clear_external_models_dirs');
    return !!ok;
  }

  return false;
}

/**
 * （兼容旧接口）读取第一个外部模型地址的路径。
 * @returns {Promise<string|null>}
 */
async function getExternalModelsDir() {
  if (!capabilities.externalModelsDir) return null;
  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.getExternalModelsDir === 'function') {
      try {
        const dir = await toPromise(api.getExternalModelsDir());
        return typeof dir === 'string' && dir ? dir : null;
      } catch (err) {
        console.warn('[bridge] getExternalModelsDir 失败:', err);
      }
    }
    return null;
  }
  if (runtime === 'tauri') {
    const dirs = await getExternalModelsDirs();
    return dirs.length ? dirs[0].path : null;
  }
  return null;
}

/**
 * （兼容旧接口）清空全部外部模型地址（等价 clearExternalModelsDirs）。
 * @returns {Promise<boolean>}
 */
async function clearExternalModelsDir() {
  return clearExternalModelsDirs();
}

/**
 * 删除模型（可空）。删除外壳管理的模型目录（Tauri：exe 同级 models/<模型>；
 * 外部文件夹内的模型目录亦可）。调用方须已作二次确认。
 *
 * @param {string} idOrPath 模型 id（目录名）或入口文件绝对路径（优先传 url）
 * @returns {Promise<boolean>} 是否实际删除；不可用 / 失败返回 false
 */
async function deleteModel(idOrPath) {
  if (!capabilities.deleteModel) return false;
  if (!idOrPath) return false;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (typeof api.deleteModel === 'function') {
      try {
        return !!(await toPromise(api.deleteModel(idOrPath)));
      } catch (err) {
        console.warn('[bridge] deleteModel 失败:', err);
      }
    }
    return false;
  }

  if (runtime === 'tauri') {
    // lib.rs: delete_model(app, id_or_path) → 删除目录；严格模式让「不允许删除 / 被占用」
    // 等失败原因透传到前端提示，而非静默为 false。
    return !!(await tauriInvokeStrict('delete_model', { idOrPath }));
  }

  return false;
}

/**
 * 归一「导入根目录」的后端返回值：只接受非空字符串，其余一律视为未设置（null）。
 *
 * 契约（C-IMPORT-ROOT@1）：后端未设置时返回 null。若某外壳版本误返回数字 / 对象 / 空串，
 * 前端统一归一为 null，避免把非路径值直接显示在设置面板里。
 * 注：非空字符串**原样返回**（不做 trim），以免改动用户选择的真实路径。
 *
 * @param {*} value 后端返回值
 * @returns {string|null}
 */
function normalizeImportRootPath(value) {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}

/**
 * 读取当前「导入根目录」（导入模型时的落点父目录）。
 *
 * 数据真源为后端配置（Electron：preload 暴露的 getImportRoot()，读 userData/config.json；
 * Tauri：`get_import_root` 命令），前端**不缓存、不写 localStorage**。
 * 读取失败（命令缺失 / 配置损坏）按「未设置」降级为 null —— 只读操作无需打扰用户。
 *
 * @returns {Promise<string|null>} 绝对路径；未设置或当前外壳不支持 → null
 */
async function getImportRoot() {
  // 外壳未提供该能力：直接返回 null，不发起无谓调用（避免"启用却空操作"）
  if (!capabilities.importRoot) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (!api || typeof api.getImportRoot !== 'function') return null;
    try {
      // 读操作失败按「未设置」降级，不打扰用户
      return normalizeImportRootPath(await toPromise(api.getImportRoot()));
    } catch (err) {
      console.warn('[bridge] getImportRoot 失败:', err);
      return null;
    }
  }

  if (runtime === 'tauri') {
    const value = await tauriInvoke('get_import_root');
    return normalizeImportRootPath(value);
  }

  return null;
}

/**
 * 弹目录选择器设置「导入根目录」（Electron：preload 的 pickImportRoot；Tauri：`pick_import_root`）。
 *
 * 失败（对话框异常 / 写配置失败）必须让用户看到原因，故 Electron 侧依赖 preload 抛出的
 * Error、Tauri 侧走严格模式，均不在本层吞掉。
 * 用户在对话框中取消时后端返回**当前值**且不修改配置，因此非 null 返回值不代表「已更改」，
 * 调用方应统一 `refresh()` 重新读取，以配置为准。
 *
 * @returns {Promise<string|null>} 选择后（取消时为当前值）的路径；不支持 → null
 * @throws {Error} 选择/写配置失败
 */
async function pickImportRoot() {
  if (!capabilities.importRoot) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (!api || typeof api.pickImportRoot !== 'function') return null;
    const value = await toPromise(api.pickImportRoot());
    return normalizeImportRootPath(value);
  }

  if (runtime === 'tauri') {
    const value = await tauriInvokeStrict('pick_import_root');
    return normalizeImportRootPath(value);
  }

  return null;
}

/**
 * 清空「导入根目录」，恢复默认落点（程序目录 models/）。
 * 失败同样抛 Error，避免出现「点了没反应」的静默失败
 * （Electron：preload 的 clearImportRoot；Tauri：`clear_import_root` 严格命令）。
 *
 * @returns {Promise<string|null>} 清空后恒为 null；不支持 → null
 * @throws {Error} 清空/写配置失败
 */
async function clearImportRoot() {
  if (!capabilities.importRoot) return null;

  if (runtime === 'electron') {
    const api = getElectronApi();
    if (!api || typeof api.clearImportRoot !== 'function') return null;
    await toPromise(api.clearImportRoot());
    return null;
  }

  if (runtime === 'tauri') {
    await tauriInvokeStrict('clear_import_root');
    return null;
  }

  return null;
}

/**
 * 读取当前光标在窗口内的位置（逻辑像素）—— Tauri 专用「逐区穿透」探测接口。
 *
 * Tauri 的 `setIgnoreCursorEvents(true)` 不会像 Electron `forward:true` 那样把 mousemove
 * 转发给 WebView，穿透态下前端收不到任何鼠标事件。故交互层以约 30fps 轮询本接口，
 * 拿到「光标在窗口内的逻辑坐标」后自行做命中判定：
 *   命中模型 / 设置面板 → 关闭穿透（可点）；否则 → 开启穿透（点击下传到桌面）。
 *
 * 说明：Rust 侧 `window.cursor_position()` 为「相对窗口」的坐标，窗口穿透不影响读取
 * （其读的是系统光标与窗口位置之差）。读取失败返回 null，由交互层降级处理。
 *
 * @returns {Promise<{x:number,y:number,physicalX:number,physicalY:number}|null>}
 */
async function pollCursor() {
  if (!capabilities.pollCursor) return null;
  // 读取失败不是致命错误：返回 null，交互层据此降级（保持穿透 / 计数兜底）
  const pos = await tauriInvoke('poll_cursor');
  if (!pos || typeof pos !== 'object') return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x,
    y,
    physicalX: Number(pos.physicalX),
    physicalY: Number(pos.physicalY)
  };
}

/* ==========================================================================
 * C-BRIDGE-RUNTIME@1 —— 设置窗口 / 窗口总线 / 番茄钟 / 大模型 统一桥面
 *
 * 设计原则（详见 plan §2.2.3）：
 *   1. 本区块只做「运行时映射 + 安全降级」，不含业务逻辑；
 *   2. 渲染层只调用 bridge.xxx()，不得自行判断 Electron / Tauri；
 *   3. 浏览器直开一律返回安全空值（null / false / no-op），绝不抛错；
 *   4. 任何分支都不把 payload（尤其 LLM apiKey）写入日志。
 *
 * 运行时映射：
 *   tauri    → invoke('xxx', args) / event.listen('xxx', cb)
 *   electron → window.petAPI.xxx()
 * ========================================================================== */

/** Electron 调用失败哨兵：区分「成功返回 undefined」与「方法缺失/调用异常」 */
const ELECTRON_CALL_FAILED = Symbol('bridge.electronCallFailed');

/**
 * 调用 Tauri 命令但**不记录错误详情**。
 *
 * 仅用于 LLM 相关命令：invoke 的错误文本可能回显 key / Authorization（R3.6），
 * 故此处吞掉错误内容，只返回 null；由上层转成通用可读错误。
 *
 * @param {string} command
 * @param {object} [args]
 * @returns {Promise<any|null>}
 */
async function tauriInvokeSilent(command, args) {
  const tauri = getTauriGlobal();
  if (!tauri) return null;
  const core = tauri.core || tauri;
  const invoke = core && core.invoke;
  if (typeof invoke !== 'function') return null;
  try {
    return await invoke(command, args);
  } catch (_) {
    return null;
  }
}

/** 番茄钟事件名（与 C-POMODORO@1 契约一致） */
const POMODORO_CHANGED_EVENT = 'pomodoro-changed';
/** 番茄钟阶段完成事件名（与 C-POMODORO@1 契约一致） */
const POMODORO_COMPLETE_EVENT = 'pomodoro-complete';
/** 设置命令事件名（与 C-WINDOW-BUS@1 契约一致） */
const SETTINGS_CMD_EVENT = 'pet-settings-cmd';
/** 主窗口状态快照变化事件名（与 C-WINDOW-BUS@1 契约一致） */
const PET_STATE_CHANGED_EVENT = 'pet-state-changed';

/**
 * 安全调用 Electron preload 暴露的方法。
 *
 * 方法缺失 / 调用异常均返回 {@link ELECTRON_CALL_FAILED} 哨兵，由调用方转成安全空值；
 * 日志只打印方法名，**不打印入参**（可能含 API Key）。
 *
 * @param {string} methodName preload 方法名
 * @param {...any} args
 * @returns {Promise<any|symbol>}
 */
async function callElectronApi(methodName, ...args) {
  const api = getElectronApi();
  if (!api || typeof api[methodName] !== 'function') return ELECTRON_CALL_FAILED;
  try {
    return await toPromise(api[methodName](...args));
  } catch (err) {
    console.warn(`[bridge] petAPI.${methodName} 调用失败`);
    return ELECTRON_CALL_FAILED;
  }
}

/**
 * 订阅 Tauri 事件（payload → 回调），同步返回取消订阅函数。
 *
 * `event.listen` 在 Tauri v2 返回 Promise<UnlistenFn>；若取消订阅发生在 Promise 兑现前，
 * 兑现后立即注销，避免泄漏。外壳无 `event.listen`（浏览器 / 旧外壳）时返回 no-op。
 *
 * @param {string} eventName
 * @param {(payload:any)=>void} handler
 * @returns {()=>void}
 */
function listenTauriEvent(eventName, handler) {
  const tauri = getTauriGlobal();
  const ev = tauri && (tauri.event || tauri.events);
  const listen = ev && ev.listen;
  if (typeof listen !== 'function') return () => {};

  let unlisten = null;
  /** 调用方是否已在 Promise 兑现前取消订阅 */
  let disposed = false;

  try {
    const pending = listen(eventName, (event) => {
      try {
        handler(event && event.payload);
      } catch (err) {
        console.warn(`[bridge] 处理 ${eventName} 事件失败`);
      }
    });
    if (pending && typeof pending.then === 'function') {
      pending.then((fn) => {
        if (typeof fn !== 'function') return;
        if (disposed) {
          try { fn(); } catch (_) { /* 已取消，忽略 */ }
        } else {
          unlisten = fn;
        }
      }).catch(() => {
        console.warn(`[bridge] 订阅 ${eventName} 事件失败`);
      });
    } else if (typeof pending === 'function') {
      // 少数封装直接返回取消函数
      unlisten = pending;
    }
  } catch (err) {
    console.warn(`[bridge] 订阅 ${eventName} 事件失败`);
  }

  return () => {
    disposed = true;
    if (typeof unlisten === 'function') {
      try { unlisten(); } catch (_) { /* 取消订阅失败不影响主流程 */ }
      unlisten = null;
    }
  };
}

/**
 * 订阅 Electron preload 事件，同步返回取消订阅函数。
 * preload 未暴露对应方法时返回 no-op（降级）。
 *
 * @param {string} methodName preload 事件订阅方法名
 * @param {(payload:any)=>void} handler
 * @returns {()=>void}
 */
function subscribeElectronEvent(methodName, handler) {
  const api = getElectronApi();
  const fn = api && api[methodName];
  if (typeof fn !== 'function') return () => {};
  try {
    const unlisten = fn(handler);
    return typeof unlisten === 'function' ? unlisten : () => {};
  } catch (err) {
    console.warn(`[bridge] petAPI.${methodName} 订阅失败`);
    return () => {};
  }
}

/**
 * 打开独立设置窗口；已存在时由外壳聚焦（单例）。
 * @returns {Promise<boolean>} 是否成功；浏览器 / 外壳不支持 → false
 */
async function openSettingsWindow() {
  if (runtime === 'tauri') return !!(await tauriInvoke('open_settings_window'));
  if (runtime === 'electron') {
    const res = await callElectronApi('openSettings');
    if (res === ELECTRON_CALL_FAILED) return false;
    if (typeof res === 'boolean') return res;
    if (res && typeof res === 'object') return res.ok !== false;
    // 调用已完成且无显式失败标记 → 视为成功
    return true;
  }
  return false;
}

/**
 * 关闭（或隐藏）独立设置窗口（可选能力）。
 * @returns {Promise<boolean>} 是否成功；浏览器 / 外壳不支持 → false
 */
async function closeSettingsWindow() {
  if (runtime === 'tauri') return !!(await tauriInvoke('close_settings_window'));
  if (runtime === 'electron') {
    const res = await callElectronApi('closeSettings');
    if (res === ELECTRON_CALL_FAILED) return false;
    if (typeof res === 'boolean') return res;
    if (res && typeof res === 'object') return res.ok !== false;
    return true;
  }
  return false;
}

/**
 * 设置窗口 → 主窗口 下发一条命令（异步 fire-and-forget）。
 * 最终结果通过 onPetStateChanged 的状态快照体现。
 *
 * @param {string} type 命令类型（见 C-WINDOW-BUS@1 命令枚举）
 * @param {object} [payload] 命令载荷（形状由契约固定）
 * @returns {Promise<void>}
 */
async function sendSettingsCommand(type, payload) {
  const commandType = typeof type === 'string' ? type : '';
  if (!commandType) return;
  const body = payload && typeof payload === 'object' ? payload : {};
  if (runtime === 'tauri') {
    await tauriInvoke('settings_command', { type: commandType, payload: body });
    return;
  }
  if (runtime === 'electron') {
    await callElectronApi('sendSettingsCommand', commandType, body);
  }
}

/**
 * 订阅「设置命令」事件（设置窗口不需要；供主窗口/调试使用）。
 * @param {(msg:{type:string,payload:any})=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onSettingsCommand(cb) {
  if (typeof cb !== 'function') return () => {};
  if (runtime === 'tauri') {
    return listenTauriEvent(SETTINGS_CMD_EVENT, (msg) => {
      if (!msg || typeof msg !== 'object') return;
      cb({ type: typeof msg.type === 'string' ? msg.type : '', payload: msg.payload });
    });
  }
  if (runtime === 'electron') return subscribeElectronEvent('onSettingsCommand', cb);
  return () => {};
}

/**
 * 主窗口 → 后端 上报 PetState 快照。
 * @param {object} state PetState（见 C-WINDOW-BUS@1）
 * @returns {Promise<void>}
 */
async function reportPetState(state) {
  const snapshot = state && typeof state === 'object' ? state : null;
  if (!snapshot) return;
  if (runtime === 'tauri') {
    await tauriInvoke('report_pet_state', { state: snapshot });
    return;
  }
  if (runtime === 'electron') {
    await callElectronApi('reportPetState', snapshot);
  }
}

/**
 * 读取后端缓存的 PetState 快照。
 * @returns {Promise<object|null>} PetState 或 null（未就绪 / 不支持）
 */
async function getPetState() {
  if (runtime === 'tauri') {
    const state = await tauriInvoke('get_pet_state');
    return state && typeof state === 'object' ? state : null;
  }
  if (runtime === 'electron') {
    const state = await callElectronApi('getPetState');
    return state && typeof state === 'object' ? state : null;
  }
  return null;
}

/**
 * 订阅 PetState 变化。
 * @param {(state:object)=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onPetStateChanged(cb) {
  if (typeof cb !== 'function') return () => {};
  if (runtime === 'tauri') {
    return listenTauriEvent(PET_STATE_CHANGED_EVENT, (state) => {
      if (state && typeof state === 'object') cb(state);
    });
  }
  if (runtime === 'electron') return subscribeElectronEvent('onPetStateChanged', cb);
  return () => {};
}

/**
 * 执行「返回 PomodoroState」的命令（Tauri 无参 invoke / Electron preload）。
 * @param {string} tauriCommand Tauri 命令名
 * @param {string} electronMethod Electron preload 方法名
 * @returns {Promise<object|null>} PomodoroState 或 null
 */
async function invokePomodoroStateCommand(tauriCommand, electronMethod) {
  if (runtime === 'tauri') {
    const state = await tauriInvoke(tauriCommand);
    return state && typeof state === 'object' ? state : null;
  }
  if (runtime === 'electron') {
    const state = await callElectronApi(electronMethod);
    return state && typeof state === 'object' ? state : null;
  }
  return null;
}

/**
 * 读取当前番茄钟状态。
 * @returns {Promise<object|null>} PomodoroState 或 null
 */
function getPomodoroState() {
  return invokePomodoroStateCommand('get_pomodoro_state', 'getPomodoroState');
}

/**
 * 归一番茄钟时长配置（只保留契约字段，非法值视为不可用）。
 * @param {*} value 后端返回值
 * @returns {{workMinutes:number,breakMinutes:number}|null}
 */
function normalizePomodoroConfig(value) {
  if (!value || typeof value !== 'object') return null;
  const workMinutes = Number(value.workMinutes);
  const breakMinutes = Number(value.breakMinutes);
  if (!Number.isFinite(workMinutes) || !Number.isFinite(breakMinutes)) return null;
  return { workMinutes, breakMinutes };
}

/**
 * 读取番茄钟时长配置（C-CONFIG@2.pomodoro）。
 * @returns {Promise<{workMinutes:number,breakMinutes:number}|null>}
 */
async function getPomodoroConfig() {
  if (runtime === 'tauri') return normalizePomodoroConfig(await tauriInvoke('get_pomodoro_config'));
  if (runtime === 'electron') return normalizePomodoroConfig(await callElectronApi('getPomodoroConfig'));
  return null;
}

/**
 * 校验并保存番茄钟时长（前端先做契约范围校验，后端仍会复校）。
 * work ∈ [1,180]、break ∈ [1,60]，且必须为整数，否则直接拒绝（R2.1）。
 * @param {{workMinutes:number,breakMinutes:number}} cfg
 * @returns {Promise<boolean>} 是否保存成功
 */
async function setPomodoroConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const workMinutes = Number(cfg.workMinutes);
  const breakMinutes = Number(cfg.breakMinutes);
  if (!Number.isInteger(workMinutes) || workMinutes < 1 || workMinutes > 180) return false;
  if (!Number.isInteger(breakMinutes) || breakMinutes < 1 || breakMinutes > 60) return false;
  const payload = { workMinutes, breakMinutes };

  if (runtime === 'tauri') return !!(await tauriInvoke('set_pomodoro_config', payload));
  if (runtime === 'electron') {
    const res = await callElectronApi('setPomodoroConfig', payload);
    if (res === ELECTRON_CALL_FAILED) return false;
    return res !== false;
  }
  return false;
}

/**
 * 开始倒计时（idle → work；paused → 继续；running → 幂等）。
 * @returns {Promise<object|null>} 新 PomodoroState
 */
function pomodoroStart() {
  return invokePomodoroStateCommand('pomodoro_start', 'pomodoroStart');
}

/**
 * 暂停倒计时（running → paused；其它幂等）。
 * @returns {Promise<object|null>} 新 PomodoroState
 */
function pomodoroPause() {
  return invokePomodoroStateCommand('pomodoro_pause', 'pomodoroPause');
}

/**
 * 重置计时器（回到 idle，remaining = workMinutes*60）。
 * @returns {Promise<object|null>} 新 PomodoroState
 */
function pomodoroReset() {
  return invokePomodoroStateCommand('pomodoro_reset', 'pomodoroReset');
}

/**
 * 订阅番茄钟状态变化（每 tick 与每次命令/阶段切换）。
 * @param {(state:object)=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onPomodoroChanged(cb) {
  if (typeof cb !== 'function') return () => {};
  if (runtime === 'tauri') return listenTauriEvent(POMODORO_CHANGED_EVENT, cb);
  if (runtime === 'electron') return subscribeElectronEvent('onPomodoroChanged', cb);
  return () => {};
}

/**
 * 订阅番茄钟阶段完成事件。
 * @param {(e:{finishedPhase:string,nextPhase:string,remainingSec:number})=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onPomodoroComplete(cb) {
  if (typeof cb !== 'function') return () => {};
  if (runtime === 'tauri') return listenTauriEvent(POMODORO_COMPLETE_EVENT, cb);
  if (runtime === 'electron') return subscribeElectronEvent('onPomodoroComplete', cb);
  return () => {};
}

/**
 * 归一 LLM 配置视图：**只白名单输出契约字段**，即使外壳误带明文 apiKey 也会被丢弃（R3.2/R3.3）。
 * @param {*} value 后端返回值
 * @returns {{baseUrl:string,model:string,hasKey:boolean,apiKeyMasked:string}|null}
 */
function normalizeLlmConfig(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
    model: typeof value.model === 'string' ? value.model : '',
    hasKey: value.hasKey === true,
    apiKeyMasked: typeof value.apiKeyMasked === 'string' ? value.apiKeyMasked : ''
  };
}

/**
 * 读取 LLM 配置视图（永不返回明文 key，R3.3）。
 * @returns {Promise<{baseUrl:string,model:string,hasKey:boolean,apiKeyMasked:string}|null>}
 */
async function getLlmConfig() {
  if (runtime === 'tauri') return normalizeLlmConfig(await tauriInvokeSilent('get_llm_config'));
  if (runtime === 'electron') return normalizeLlmConfig(await callElectronApi('getLlmConfig'));
  return null;
}

/**
 * 显式读取明文 API Key（**仅供设置页「小眼睛」回显**；其它场景一律用 getLlmConfig 掩码）。
 *
 * 与 `getLlmConfig` 的「永不回读明文」不同：本方法只在用户主动点击眼睛时调用，
 * 日志不打印返回值，也不得持久化到任何存储。
 * @returns {Promise<string>} 明文 key；不支持 / 失败 → ''
 */
async function getLlmApiKey() {
  try {
    if (runtime === 'tauri') {
      const value = await tauriInvokeSilent('get_llm_api_key');
      return typeof value === 'string' ? value : '';
    }
    if (runtime === 'electron') {
      const value = await callElectronApi('getLlmApiKey');
      if (value === ELECTRON_CALL_FAILED) return '';
      return typeof value === 'string' ? value : '';
    }
  } catch (_) {
    // 静默：不能把任何异常细节（可能含密钥派生信息）带进日志
  }
  return '';
}

/**
 * 局部更新 LLM 配置并持久化（C-LLM@1）。
 * 语义：apiKey 省略 = 保持原值；apiKey === '' = 清除；非空 = 更新。
 * 安全：不打印 patch（可能含 key）；baseUrl 非空时须为 http(s)://（后端仍会复校）。
 * @param {{baseUrl?:string,apiKey?:string,model?:string}} cfg
 * @returns {Promise<boolean>} 是否保存成功
 */
async function setLlmConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  /** @type {{baseUrl?:string,apiKey?:string,model?:string}} */
  const patch = {};
  if (typeof cfg.baseUrl === 'string') patch.baseUrl = cfg.baseUrl;
  if (typeof cfg.apiKey === 'string') patch.apiKey = cfg.apiKey;
  if (typeof cfg.model === 'string') patch.model = cfg.model;
  if (patch.baseUrl && !/^https?:\/\//i.test(patch.baseUrl)) return false;

  if (runtime === 'tauri') return !!(await tauriInvokeSilent('set_llm_config', patch));
  if (runtime === 'electron') {
    const res = await callElectronApi('setLlmConfig', patch);
    if (res === ELECTRON_CALL_FAILED) return false;
    return res !== false;
  }
  return false;
}

/**
 * 发起 OpenAI 兼容对话（仅由后端外发请求，渲染层不直连，R3.5）。
 * 安全：日志不打印 messages / 错误详情（可能含密钥派生信息）。
 * @param {Array<{role:'system'|'user'|'assistant',content:string}>} messages
 * @returns {Promise<{ok:true,content:string}|{ok:false,error:string}>}
 */
async function llmChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: '消息为空' };
  }
  const safeMessages = messages
    .filter((m) => m && typeof m === 'object' && typeof m.content === 'string')
    .map((m) => ({
      role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
      content: m.content
    }));
  if (safeMessages.length === 0) return { ok: false, error: '消息格式无效' };

  let result;
  if (runtime === 'tauri') {
    result = await tauriInvokeSilent('llm_chat', { messages: safeMessages });
  } else if (runtime === 'electron') {
    result = await callElectronApi('llmChat', safeMessages);
    if (result === ELECTRON_CALL_FAILED) return { ok: false, error: '聊天请求失败' };
  } else {
    return { ok: false, error: '当前环境不支持大模型聊天' };
  }

  if (!result || typeof result !== 'object') return { ok: false, error: '聊天请求失败' };
  if (result.ok === true && typeof result.content === 'string') {
    return { ok: true, content: result.content };
  }
  return {
    ok: false,
    error: typeof result.error === 'string' && result.error ? result.error : '聊天请求失败'
  };
}

/* ==========================================================================
 * C-LLM-STREAM@1 / C-BUBBLE-ZORDER@1 / C-AUTOSTART@1 / C-FRONTEND-LOG@1
 *
 * 2.0.7 新增，均为「只增不改」：
 *   1. 流式聊天：分片由外壳事件推送（Tauri `pet-chat-stream` / Electron 同名 IPC），
 *      前端边收边渲染；外壳不支持流式时自动退回一次性 `llmChat`（无分片）；
 *   2. 气泡层级：气泡显示前把桌宠主窗口重新提到置顶层，避免被聊天输入条窗口遮住；
 *   3. 开机自启：读写 HKCU\...\Run（两壳同名值），失败只返回 false，不抛到 UI；
 *   4. 前端异常：只上报 message/stack/source，由外壳落盘，绝不影响界面。
 * ========================================================================== */

/** 流式聊天分片事件名（与 Tauri llm.rs / Electron main.js 一致） */
const CHAT_STREAM_EVENT = 'pet-chat-stream';
/** 流式聊天整体超时（毫秒）：后端 180s，前端多留 10s 余量 */
const CHAT_STREAM_TIMEOUT_MS = 190000;

/**
 * 归一流式聊天消息（与 `llmChat` 同口径）。
 * @param {*} messages
 * @returns {Array<{role:'system'|'user'|'assistant',content:string}>}
 */
function normalizeStreamMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && typeof m === 'object' && typeof m.content === 'string')
    .map((m) => ({
      role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
      content: m.content
    }));
}

/**
 * 流式发起 OpenAI 兼容对话：分片经 `onDelta` 回调，最终返回 `{ok, content|error}`。
 *
 * 外壳不支持流式（浏览器 / 旧外壳）时退回一次性 `llmChat`（仍然只回调一次 `onDelta`）。
 * 日志不打印 messages / 正文；错误文本经脱敏。
 *
 * @param {Array<{role:'system'|'user'|'assistant',content:string}>} messages
 * @param {{onDelta?: (delta:string)=>void}} [options]
 * @returns {Promise<{ok:true,content:string}|{ok:false,error:string}>}
 */
async function llmChatStream(messages, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const onDelta = typeof opts.onDelta === 'function' ? opts.onDelta : null;
  const safeMessages = normalizeStreamMessages(messages);
  if (safeMessages.length === 0) return { ok: false, error: '消息格式无效' };

  if (!capabilities.streamChat) {
    const fallback = await llmChat(safeMessages);
    if (fallback && fallback.ok === true && onDelta) {
      try { onDelta(fallback.content); } catch (_) { /* 单次回调异常不影响结果 */ }
    }
    return fallback;
  }

  const requestId = createChatRequestId();
  return await new Promise((resolve) => {
    let settled = false;
    let unlisten = () => {};

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { unlisten(); } catch (_) { /* 取消订阅异常忽略 */ }
      resolve(result);
    }

    const timer = setTimeout(
      () => finish({ ok: false, error: '请求超时，请稍后重试' }),
      CHAT_STREAM_TIMEOUT_MS
    );

    const handler = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.requestId === 'string' && payload.requestId && payload.requestId !== requestId) {
        return;
      }
      if (payload.done === true) {
        if (payload.ok === true && typeof payload.content === 'string' && payload.content.trim()) {
          finish({ ok: true, content: payload.content });
        } else {
          finish({ ok: false, error: sanitizeBridgeError(payload.error) || '聊天请求失败' });
        }
        return;
      }
      if (typeof payload.delta === 'string' && payload.delta && onDelta) {
        try { onDelta(payload.delta); } catch (_) { /* 渲染异常不中断流 */ }
      }
    };

    if (runtime === 'electron') {
      unlisten = subscribeElectronEvent('onChatStream', handler);
      callElectronApi('llmChatStream', safeMessages, requestId);
    } else {
      unlisten = listenTauriEvent(CHAT_STREAM_EVENT, handler);
      tauriInvoke('llm_chat_stream', { messages: safeMessages, requestId });
    }
  });
}

/**
 * 把桌宠主窗口重新提到置顶层（`C-BUBBLE-ZORDER@1`）。
 *
 * 用于气泡显示前调用：聊天输入条是独立置顶窗口，气泡（主窗 DOM）需要重新断言
 * 置顶才能盖在输入条之上。外壳不支持时静默。
 * @returns {Promise<void>}
 */
async function raisePetWindow() {
  if (runtime === 'tauri') {
    await tauriInvokeSilent('raise_pet_window');
    return;
  }
  if (runtime === 'electron') {
    await callElectronApi('raisePetWindow');
  }
}

/**
 * 读取开机自启状态（`C-AUTOSTART@1`）。
 * @returns {Promise<boolean>} 失败 / 不支持 → false
 */
async function getAutostart() {
  if (runtime === 'tauri') return (await tauriInvokeSilent('get_autostart')) === true;
  if (runtime === 'electron') return (await callElectronApi('getAutostart')) === true;
  return false;
}

/**
 * 设置开机自启（`C-AUTOSTART@1`）。
 * @param {boolean} enabled
 * @returns {Promise<boolean>} 是否成功
 */
async function setAutostart(enabled) {
  const flag = enabled === true;
  if (runtime === 'tauri') {
    return (await tauriInvokeSilent('set_autostart', { enabled: flag })) === true;
  }
  if (runtime === 'electron') {
    return (await callElectronApi('setAutostart', flag)) === true;
  }
  return false;
}

/**
 * 上报一条前端异常（`C-FRONTEND-LOG@1`）：只传 message/stack/source，由外壳落盘。
 * 绝不在前端打印或持久化完整对象，避免密钥等敏感内容外泄。
 * @param {{message?:string, stack?:string, source?:string}} payload
 * @returns {Promise<void>}
 */
async function reportFrontendError(payload) {
  const input = payload && typeof payload === 'object' ? payload : {};
  const message = truncateUnicode(typeof input.message === 'string' ? input.message : '', 2000);
  if (!message) return;
  const stack = truncateUnicode(typeof input.stack === 'string' ? input.stack : '', 4000);
  const source = truncateUnicode(typeof input.source === 'string' ? input.source : 'main', 64);
  if (runtime === 'tauri') {
    await tauriInvokeSilent('log_frontend_error', { message, stack, source });
    return;
  }
  if (runtime === 'electron') {
    await callElectronApi('logFrontendError', { message, stack, source });
  }
}

/* ==========================================================================
 * C-LLM@2.3 / C-THEME@1.3：模型列表与主题（仅新增，不改动既有方法与返回语义）
 *
 * 设计要点（plan §2.2）：
 *   - listLlmModels(baseUrl?) **不接受也不返回任何密钥**，Key 仅由后端读取；
 *     baseUrl 只是「用户刚改但尚未保存」的可选覆盖值。
 *   - 两壳返回值统一在 bridge 归一：models 逐项 string+trim、非空、按首次出现去重、
 *     最多 500 项；失败详情必须脱敏（剔除 Bearer / sk- 令牌并截断至 400 字符）。
 *   - getTheme 只产出 'dark' | 'beige'；失败 / 缺失 / 非法值 → 'dark'（不抛错）。
 *   - setTheme 只接受 'dark' | 'beige'；非法输入直接 false 且不触发任何 IPC。
 *   - 浏览器直开：三分支安全降级（{ok:false,...} / 'dark' / false）。
 * ========================================================================== */

/** 主题白名单（与 C-THEME@1 契约一致） */
const BRIDGE_THEMES = Object.freeze(['dark', 'beige']);

/**
 * 脱敏错误文本：剔除 `Bearer <token>` 与 `sk-<token>`，并截断至 400 字符。
 *
 * 仅处理字符串；非字符串（含 null/undefined）一律视为「无可用详情」返回空串，
 * 由调用方回落到通用文案（避免把对象 JSON 或密钥派生信息带出）。
 *
 * @param {*} value 后端返回的错误详情
 * @returns {string} 可安全展示的错误文本（可能为空串）
 */
function sanitizeBridgeError(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .slice(0, 400);
}

/**
 * 归一「模型列表」结果（C-LLM@2.3）。
 *
 * 成功判定严格：`ok === true` 且 `models` 为数组，否则视为失败。
 * 成功时逐项过滤：仅保留字符串 → trim → 丢弃空值 → 按首次出现去重（保持顺序）→ ≤500。
 *
 * @param {*} result 后端返回的原始结果
 * @returns {{ok:true,models:string[]}|{ok:false,error:string}}
 */
function normalizeLlmModelsResult(result) {
  if (result && typeof result === 'object' && result.ok === true && Array.isArray(result.models)) {
    /** @type {string[]} */
    const models = [];
    const seen = new Set();
    for (const item of result.models) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push(id);
      if (models.length >= 500) break;
    }
    return { ok: true, models };
  }
  const detail = result && typeof result === 'object' ? result.error : '';
  return { ok: false, error: sanitizeBridgeError(detail) || '获取模型列表失败' };
}

/**
 * 读取当前 Base URL 提供的 OpenAI 兼容模型列表（C-LLM@2.3）。
 *
 * 安全：不接受 / 不返回任何密钥，Key 只由后端使用。
 * @param {string} [baseUrl] 可选覆盖（用户刚修改但尚未保存的 Base URL）
 * @returns {Promise<{ok:true,models:string[]}|{ok:false,error:string}>}
 */
async function listLlmModels(baseUrl) {
  // 只接受非空字符串覆盖值；其余（含 undefined / null / 对象）视为「使用后端已保存配置」
  const override = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : null;

  if (runtime === 'tauri') {
    // 严格静默：命令不存在 / 抛错 → null（错误文本可能回显 Authorization，禁止上浮）
    const result = await tauriInvokeSilent('list_llm_models', { baseUrl: override });
    if (result === null || result === undefined) {
      return { ok: false, error: '当前外壳未提供获取模型能力' };
    }
    return normalizeLlmModelsResult(result);
  }

  if (runtime === 'electron') {
    const result = await callElectronApi('listLlmModels', override || undefined);
    if (result === ELECTRON_CALL_FAILED) {
      return { ok: false, error: '当前外壳未提供获取模型能力' };
    }
    return normalizeLlmModelsResult(result);
  }

  return { ok: false, error: '浏览器预览模式下不可用' };
}

/**
 * 归一主题值：仅 'beige' 保持，其余（含 undefined / 数字 / 'light'）一律 'dark'。
 * @param {*} value
 * @returns {'dark'|'beige'}
 */
function normalizeTheme(value) {
  return value === 'beige' ? 'beige' : 'dark';
}

/**
 * 读取当前主题（C-THEME@1.3）。
 * 失败 / 缺失 / 非白名单值 → 'dark'，永不抛错（保证设置窗口总能完成初始化）。
 * @returns {Promise<'dark'|'beige'>}
 */
async function getTheme() {
  if (runtime === 'tauri') {
    // tauriInvoke 为吞错版本：命令缺失 / 抛错 → null → normalizeTheme → 'dark'
    return normalizeTheme(await tauriInvoke('get_app_theme'));
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('getTheme');
    if (result === ELECTRON_CALL_FAILED) return 'dark';
    return normalizeTheme(result);
  }
  return 'dark';
}

/**
 * 持久化主题（C-THEME@1.3）。
 * 仅接受 'dark' | 'beige'；非法输入直接 false 且不触发 IPC。写入失败 → false。
 * @param {'dark'|'beige'} theme
 * @returns {Promise<boolean>}
 */
async function setTheme(theme) {
  if (!BRIDGE_THEMES.includes(theme)) return false;
  if (runtime === 'tauri') {
    // 后端返回 bool；命令缺失 / 抛错时 tauriInvoke 返回 null → 严格比较后为 false
    return (await tauriInvoke('set_app_theme', { theme })) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('setTheme', theme);
    if (result === ELECTRON_CALL_FAILED) return false;
    return result === true;
  }
  return false;
}

/* ==========================================================================
 * C-BRIDGE-CHAT@1：角色设定 / 输入条窗口 / 聊天总线（仅新增，plan §2.2.6）
 *
 * 设计要点：
 *   1. 归一化与 C-CHAT-PREFS@2 逐字一致（后端为唯一真源，前端做二次防御）；
 *   2. setChatPrefs 只透传 6 个白名单字段，不补全未传字段（保持 patch 语义）；
 *   3. sendChatInput 在本地校验 trim / 4000 码点，非法输入不发起 IPC；
 *   4. 订阅回调做最小校验并吞掉回调异常，绝不让业务异常冒泡到外壳；
 *   5. 任何分支都不打印聊天正文；错误文本经 sanitizeBridgeError 脱敏。
 * ========================================================================== */

/** 聊天偏好默认值（与 C-CHAT-PREFS@3 契约及用户口径一致，7 字段） */
const DEFAULT_CHAT_PREFS = Object.freeze({
  petName: 'Moe',
  systemPrompt: '',
  bubbleTextColor: '#ffffff',
  bubbleStrokeColor: '#000000',
  bubbleFontFamily: 'Microsoft YaHei',
  bubbleFontSize: 18,
  bubbleStrokeWidth: 0.4
});

/** petName 最大 Unicode 字符数 */
const CHAT_PET_NAME_MAX = 32;
/** systemPrompt 最大 Unicode 字符数 */
const CHAT_SYSTEM_PROMPT_MAX = 8000;
/** bubbleFontFamily 最大 Unicode 字符数 */
const CHAT_FONT_FAMILY_MAX = 64;
/** 气泡字号合法范围（C-CHAT-PREFS@3） */
const CHAT_FONT_SIZE_MIN = 12;
const CHAT_FONT_SIZE_MAX = 48;
/** 气泡描边宽度合法范围（C-CHAT-PREFS@3）；上限另受「≤字号/8」约束 */
const CHAT_STROKE_WIDTH_MIN = 0;
const CHAT_STROKE_WIDTH_MAX = 2;
/** 聊天单条输入最大 Unicode 字符数（与后端 send_chat_input 一致） */
const CHAT_INPUT_MAX = 4000;
/** 聊天日志最多条数 / 单条内容最大 Unicode 字符数 */
const CHAT_LOG_MAX_ITEMS = 50;
const CHAT_LOG_CONTENT_MAX = 8000;

/** 气泡文字颜色：仅接受 `#rrggbb` */
const CHAT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
/**
 * 字体名允许字符：字母 / 数字 / 空格 / 中文 / 逗号 / 连字符 / 引号。
 * 其余字符（尤其 `;{}:` 等 CSS 注入字符）一律过滤。
 */
const CHAT_FONT_DISALLOWED_RE = /[^A-Za-z0-9 \u4e00-\u9fff,'"-]/g;

/** 聊天事件名（与 C-CHAT-BUS@1 契约一致，跨壳一致） */
const CHAT_INPUT_EVENT = 'pet-chat-input';
const CHAT_RESULT_EVENT = 'pet-chat-result';
const CHAT_LOG_EVENT = 'pet-chat-log';

/**
 * 按 Unicode 码点截断字符串（避免把代理对切成半个字符）。
 * @param {*} value
 * @param {number} max 最大码点数
 * @returns {string}
 */
function truncateUnicode(value, max) {
  if (typeof value !== 'string' || max <= 0) return '';
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') : value;
}

/**
 * 归一 petName：控制字符→空格、压缩空白、trim、空→Moe、≤32 码点。
 * @param {*} value
 * @returns {string}
 */
function normalizeChatPetName(value) {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateUnicode(cleaned || DEFAULT_CHAT_PREFS.petName, CHAT_PET_NAME_MAX);
}

/**
 * 归一 systemPrompt：保留换行与前后空白（trim 仅用于消费方判空），≤8000 码点。
 * @param {*} value
 * @returns {string}
 */
function normalizeChatSystemPrompt(value) {
  return truncateUnicode(typeof value === 'string' ? value : '', CHAT_SYSTEM_PROMPT_MAX);
}

/**
 * 归一气泡颜色：仅 `#rrggbb` 合法，否则回退指定默认值，统一小写。
 * @param {*} value
 * @param {string} fallback 默认颜色（#ffffff / #000000）
 * @returns {string}
 */
function normalizeChatColor(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return CHAT_COLOR_RE.test(raw) ? raw.toLowerCase() : fallback;
}

/**
 * 归一 bubbleTextColor（文字内色）：非法 → #ffffff。
 * @param {*} value
 * @returns {string}
 */
function normalizeChatTextColor(value) {
  return normalizeChatColor(value, DEFAULT_CHAT_PREFS.bubbleTextColor);
}

/**
 * 归一 bubbleStrokeColor（文字外色/描边）：非法 → #000000。
 * @param {*} value
 * @returns {string}
 */
function normalizeChatStrokeColor(value) {
  return normalizeChatColor(value, DEFAULT_CHAT_PREFS.bubbleStrokeColor);
}

/**
 * 归一 bubbleFontFamily：过滤注入字符、trim、空→Microsoft YaHei、≤64 码点。
 * @param {*} value
 * @returns {string}
 */
function normalizeChatFontFamily(value) {
  const raw = typeof value === 'string' ? value : '';
  // 注册表字体别名（`Microsoft YaHei & Microsoft YaHei UI`）里的 `&` 会让 CSS 整条声明失效：
  // 先截断到首个别名分隔符，再过滤注入字符并折叠空白（与后端 chat.rs 同式）。
  const cut = raw.search(/[&＆]/);
  const head = cut === -1 ? raw : raw.slice(0, cut);
  const filtered = head.replace(CHAT_FONT_DISALLOWED_RE, '').replace(/\s+/g, ' ').trim();
  return truncateUnicode(
    filtered || DEFAULT_CHAT_PREFS.bubbleFontFamily,
    CHAT_FONT_FAMILY_MAX
  );
}

/**
 * 归一 bubbleFontSize：仅接受整数；非整数 / 非有限数 → 18；<12 → 12；>48 → 48。
 * @param {*} value
 * @returns {number}
 */
function normalizeChatFontSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return DEFAULT_CHAT_PREFS.bubbleFontSize;
  }
  if (value < CHAT_FONT_SIZE_MIN) return CHAT_FONT_SIZE_MIN;
  if (value > CHAT_FONT_SIZE_MAX) return CHAT_FONT_SIZE_MAX;
  return value;
}

/**
 * 归一气泡描边宽度（C-CHAT-PREFS@3，与 Tauri / Electron 后端**逐字同式**）：
 *   1. 非 number / 非有限数 → 0.4；
 *   2. 先钳到 0..2；
 *   3. 再钳到 `validFontSize(fontSize) / 8`（字号非法 → 18）；
 *   4. 保留 2 位小数（0 为合法值，滑块步进 0.05）。
 * @param {*} raw 描边宽度
 * @param {*} fontSize 联动字号
 * @returns {number}
 */
function normalizeStrokeWidth(raw, fontSize) {
  const base = typeof raw === 'number' && Number.isFinite(raw)
    ? raw
    : DEFAULT_CHAT_PREFS.bubbleStrokeWidth;
  const width = Math.min(Math.max(base, CHAT_STROKE_WIDTH_MIN), CHAT_STROKE_WIDTH_MAX);
  const font = normalizeChatFontSize(fontSize);
  return Math.round(Math.min(width, font / 8) * 100) / 100;
}

/**
 * 归一 bubbleStrokeWidth：基于（可能未传入的）字号做联动钳制。
 * @param {*} value
 * @param {*} fontSize
 * @returns {number}
 */
function normalizeChatStrokeWidth(value, fontSize) {
  return normalizeStrokeWidth(value, fontSize);
}

/**
 * 归一完整 ChatPrefs 对象（7 字段；非对象 / 缺失字段 → 默认值）。
 *
 * 先归一字号，再用归一号号把描边宽度二次钳制，确保读到「宽度 ≤ 字号/8」。
 * @param {*} value 后端返回值
 * @returns {{petName:string,systemPrompt:string,bubbleTextColor:string,bubbleStrokeColor:string,bubbleFontFamily:string,bubbleFontSize:number,bubbleStrokeWidth:number}}
 */
function normalizeChatPrefs(value) {
  const src = value && typeof value === 'object' ? value : {};
  const bubbleFontSize = normalizeChatFontSize(src.bubbleFontSize);
  return {
    petName: normalizeChatPetName(src.petName),
    systemPrompt: normalizeChatSystemPrompt(src.systemPrompt),
    bubbleTextColor: normalizeChatTextColor(src.bubbleTextColor),
    bubbleStrokeColor: normalizeChatStrokeColor(src.bubbleStrokeColor),
    bubbleFontFamily: normalizeChatFontFamily(src.bubbleFontFamily),
    bubbleFontSize,
    bubbleStrokeWidth: normalizeChatStrokeWidth(src.bubbleStrokeWidth, bubbleFontSize)
  };
}

/**
 * 构造 setChatPrefs 的请求体：仅保留 7 个白名单字段中「已传且类型正确」的键。
 * 未传入的字段不补默认值（patch 语义）；无有效字段返回 null。
 *
 * bubbleStrokeWidth 的联动钳制优先使用同批次的 bubbleFontSize（已归一），
 * 未传入时按默认字号 18 钳制；后端仍会按已存字号再钳一次（双保险）。
 * @param {*} patch
 * @returns {{petName?:string,systemPrompt?:string,bubbleTextColor?:string,bubbleStrokeColor?:string,bubbleFontFamily?:string,bubbleFontSize?:number,bubbleStrokeWidth?:number}|null}
 */
function buildChatPrefsPatch(patch) {
  if (!patch || typeof patch !== 'object') return null;
  /** @type {{petName?:string,systemPrompt?:string,bubbleTextColor?:string,bubbleStrokeColor?:string,bubbleFontFamily?:string,bubbleFontSize?:number,bubbleStrokeWidth?:number}} */
  const out = {};
  let hasField = false;
  if (typeof patch.petName === 'string') {
    out.petName = normalizeChatPetName(patch.petName);
    hasField = true;
  }
  if (typeof patch.systemPrompt === 'string') {
    out.systemPrompt = normalizeChatSystemPrompt(patch.systemPrompt);
    hasField = true;
  }
  if (typeof patch.bubbleTextColor === 'string') {
    out.bubbleTextColor = normalizeChatTextColor(patch.bubbleTextColor);
    hasField = true;
  }
  if (typeof patch.bubbleStrokeColor === 'string') {
    out.bubbleStrokeColor = normalizeChatStrokeColor(patch.bubbleStrokeColor);
    hasField = true;
  }
  if (typeof patch.bubbleFontFamily === 'string') {
    out.bubbleFontFamily = normalizeChatFontFamily(patch.bubbleFontFamily);
    hasField = true;
  }
  // 非有限数（NaN/Infinity）视为类型不正确，不参与 patch（避免把无效值发给后端）
  if (typeof patch.bubbleFontSize === 'number' && Number.isFinite(patch.bubbleFontSize)) {
    out.bubbleFontSize = normalizeChatFontSize(patch.bubbleFontSize);
    hasField = true;
  }
  if (typeof patch.bubbleStrokeWidth === 'number' && Number.isFinite(patch.bubbleStrokeWidth)) {
    const linkedFontSize = out.bubbleFontSize !== undefined
      ? out.bubbleFontSize
      : DEFAULT_CHAT_PREFS.bubbleFontSize;
    out.bubbleStrokeWidth = normalizeChatStrokeWidth(patch.bubbleStrokeWidth, linkedFontSize);
    hasField = true;
  }
  return hasField ? out : null;
}

/**
 * 归一聊天结果载荷：非对象 → null；requestId 非 string → 空串；ok 仅 true 视为成功；
 * error 经脱敏，content/error 仅在为 string 时保留。
 * @param {*} payload
 * @returns {{requestId:string,ok:boolean,content?:string,error?:string}|null}
 */
function normalizeChatResultPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  /** @type {{requestId:string,ok:boolean,content?:string,error?:string}} */
  const out = {
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    ok: payload.ok === true
  };
  if (typeof payload.content === 'string') out.content = payload.content;
  if (typeof payload.error === 'string') out.error = sanitizeBridgeError(payload.error);
  return out;
}

/**
 * 归一聊天日志：仅保留 role ∈ {user, assistant} 且 content 为 string 的项，
 * 每条 ≤8000 码点，最多 50 条。
 * @param {*} messages
 * @returns {Array<{role:'user'|'assistant',content:string}>}
 */
function normalizeChatLogMessages(messages) {
  if (!Array.isArray(messages)) return [];
  /** @type {Array<{role:'user'|'assistant',content:string}>} */
  const out = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
    if (!role || typeof item.content !== 'string') continue;
    out.push({ role, content: truncateUnicode(item.content, CHAT_LOG_CONTENT_MAX) });
    if (out.length >= CHAT_LOG_MAX_ITEMS) break;
  }
  return out;
}

/**
 * 本地生成聊天请求 id（requestId 缺省 / 全空白时使用）。
 * @returns {string}
 */
function createChatRequestId() {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `chat-${Date.now().toString(36)}-${rand}`;
}

/**
 * 打开 / 关闭输入条窗口的公共实现（两壳返回值统一为布尔，不抛错）。
 * @param {string} tauriCommand Tauri 命令名
 * @param {string} electronMethod Electron preload 方法名
 * @returns {Promise<boolean>}
 */
async function callChatWindowCommand(tauriCommand, electronMethod) {
  if (!capabilities.chatWindow) return false;
  if (runtime === 'tauri') {
    // open/close 返回 Result<bool, String>；命令缺失 / 抛错 → null → false
    return (await tauriInvoke(tauriCommand)) === true;
  }
  if (runtime === 'electron') {
    const res = await callElectronApi(electronMethod);
    if (res === ELECTRON_CALL_FAILED) return false;
    if (typeof res === 'boolean') return res;
    // 兼容旧外壳返回 { ok:boolean } 的形式
    if (res && typeof res === 'object' && 'ok' in res) return res.ok === true;
    return true;
  }
  return false;
}

/**
 * 打开独立悬浮聊天输入条（单例：已存在则由外壳聚焦）。
 * @returns {Promise<boolean>} 是否成功；浏览器 / 外壳不支持 → false
 */
async function openChatInputWindow() {
  return callChatWindowCommand('open_chat_input_window', 'openChatInputWindow');
}

/**
 * 关闭悬浮聊天输入条（幂等，不影响主窗口）。
 * @returns {Promise<boolean>} 是否成功；浏览器 / 外壳不支持 → false
 */
async function closeChatInputWindow() {
  return callChatWindowCommand('close_chat_input_window', 'closeChatInputWindow');
}

/**
 * 读取角色设定与气泡样式（C-CHAT-PREFS@3，7 字段）：永远返回归一化对象，失败回退默认；
 * 描边宽度用归一后的字号做联动钳制。不含 Key。
 * @returns {Promise<{petName:string,systemPrompt:string,bubbleTextColor:string,bubbleStrokeColor:string,bubbleFontFamily:string,bubbleFontSize:number,bubbleStrokeWidth:number}>}
 */
async function getChatPrefs() {
  if (runtime === 'tauri') {
    // tauriInvoke 吞错返回 null → normalizeChatPrefs 回退默认
    return normalizeChatPrefs(await tauriInvoke('get_chat_prefs'));
  }
  if (runtime === 'electron') {
    return normalizeChatPrefs(await callElectronApi('getChatPrefs'));
  }
  return { ...DEFAULT_CHAT_PREFS };
}

/**
 * 局部保存角色设定 / 气泡样式（C-CHAT-PREFS@3：仅 7 字段白名单；无有效字段 / 失败 → false）。
 * 白名单字段「已传且类型正确」才透传，不补全缺失字段（patch 语义）。
 * 安全：不打印 patch（可能含用户文本）。
 * @param {Partial<{petName:string,systemPrompt:string,bubbleTextColor:string,bubbleStrokeColor:string,bubbleFontFamily:string,bubbleFontSize:number,bubbleStrokeWidth:number}>} patch
 * @returns {Promise<boolean>}
 */
async function setChatPrefs(patch) {
  const normalized = buildChatPrefsPatch(patch);
  if (!normalized) return false;

  if (runtime === 'tauri') {
    // Tauri 命令参数为扁平可选字段（pet_name/...），camelCase 由 Tauri 自动映射
    return (await tauriInvoke('set_chat_prefs', normalized)) === true;
  }
  if (runtime === 'electron') {
    const res = await callElectronApi('setChatPrefs', normalized);
    return res === true;
  }
  return false;
}

/**
 * 发送聊天输入（输入条 → 后端 → 主窗口）。
 * 本地校验：非 string / trim 后为空 / 超过 4000 码点 → false 且不发起 IPC。
 * requestId 全空白时本地生成并随 IPC 透传。
 * @param {string} text
 * @param {string} [requestId]
 * @returns {Promise<boolean>}
 */
async function sendChatInput(text, requestId) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (Array.from(trimmed).length > CHAT_INPUT_MAX) return false;

  const requestedId = typeof requestId === 'string' ? requestId.trim() : '';
  const safeRequestId = requestedId || createChatRequestId();

  if (runtime === 'tauri') {
    // 后端返回 Result<bool, String>；错误（空/超长/主窗口不在）均由 bridge 统一为 false
    return !!(await tauriInvoke('send_chat_input', { text: trimmed, requestId: safeRequestId }));
  }
  if (runtime === 'electron') {
    const res = await callElectronApi('sendChatInput', trimmed, safeRequestId);
    if (res === ELECTRON_CALL_FAILED) return false;
    if (typeof res === 'boolean') return res;
    if (res && typeof res === 'object') return res.ok === true;
    return false;
  }
  return false;
}

/**
 * 主窗口 → 输入条 回传聊天结果（窗口不存在由后端静默；本层不抛错）。
 * 安全：error 经脱敏，不打印正文。
 * @param {{requestId:string,ok:boolean,content?:string,error?:string}} payload
 * @returns {Promise<void>}
 */
async function reportChatResult(payload) {
  const normalized = normalizeChatResultPayload(payload);
  if (!normalized) return;

  if (runtime === 'tauri') {
    // 禁止错误文本上浮（可能含密钥派生信息）
    await tauriInvokeSilent('report_chat_result', normalized);
    return;
  }
  if (runtime === 'electron') {
    await callElectronApi('reportChatResult', normalized);
  }
}

/**
 * 主窗口 → 设置页 回传聊天历史镜像（仅内存历史，不持久化）。
 * 仅保留合法 role/content，最多 50 条，每条 ≤8000 码点。
 * @param {Array<{role:'user'|'assistant',content:string}>} messages
 * @returns {Promise<void>}
 */
async function reportChatLog(messages) {
  if (!Array.isArray(messages)) return;
  const safeMessages = normalizeChatLogMessages(messages);

  if (runtime === 'tauri') {
    await tauriInvokeSilent('report_chat_log', { messages: safeMessages });
    return;
  }
  if (runtime === 'electron') {
    // preload 接口签名为 reportChatLog(messages)，直接传数组
    await callElectronApi('reportChatLog', safeMessages);
  }
}

/**
 * 订阅「聊天输入」事件（主窗口聊天协调器使用）。
 * @param {(payload:{requestId:string,text:string})=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onChatInput(cb) {
  if (typeof cb !== 'function') return () => {};
  const handler = (payload) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.text !== 'string') return;
      cb({
        requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
        text: payload.text
      });
    } catch (_) { /* 单回调异常不冒泡到外壳 */ }
  };
  if (runtime === 'tauri') return listenTauriEvent(CHAT_INPUT_EVENT, handler);
  if (runtime === 'electron') return subscribeElectronEvent('onChatInput', handler);
  return () => {};
}

/**
 * 订阅「聊天结果」事件（输入条使用）。
 * @param {(payload:{requestId:string,ok:boolean,content?:string,error?:string})=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onChatResult(cb) {
  if (typeof cb !== 'function') return () => {};
  const handler = (payload) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      /** @type {{requestId:string,ok:boolean,content?:string,error?:string}} */
      const result = {
        requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
        ok: payload.ok === true
      };
      if (typeof payload.content === 'string') result.content = payload.content;
      if (typeof payload.error === 'string') result.error = sanitizeBridgeError(payload.error);
      cb(result);
    } catch (_) { /* 单回调异常不冒泡到外壳 */ }
  };
  if (runtime === 'tauri') return listenTauriEvent(CHAT_RESULT_EVENT, handler);
  if (runtime === 'electron') return subscribeElectronEvent('onChatResult', handler);
  return () => {};
}

/**
 * 订阅「聊天历史」事件（设置页只读镜像使用）。
 * @param {(payload:{messages:Array<{role:'user'|'assistant',content:string}>})=>void} cb
 * @returns {()=>void} 取消订阅
 */
function onChatLog(cb) {
  if (typeof cb !== 'function') return () => {};
  const handler = (payload) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      cb({ messages: normalizeChatLogMessages(payload.messages) });
    } catch (_) { /* 单回调异常不冒泡到外壳 */ }
  };
  if (runtime === 'tauri') return listenTauriEvent(CHAT_LOG_EVENT, handler);
  if (runtime === 'electron') return subscribeElectronEvent('onChatLog', handler);
  return () => {};
}

/* ==========================================================================
 * C-BRIDGE@2：系统字体 / UI 偏好 / 应用版本 / 聊天导出 / 文字样式窗（仅新增）
 *
 * 设计要点：
 *   1. 三分支统一：Tauri → invoke(命令名)；Electron → petAPI 同名方法；browser → 安全降级；
 *   2. 只增不改：既有方法与导出保持原样，新方法同时挂到 bridge 对象与具名导出；
 *   3. 读路径归一：异常 / 非对象 / 非法字段 → 默认值，绝不抛到 UI；
 *   4. 写路径白名单：只透传「已传且类型正确」的字段，无有效字段不发起 IPC；
 *   5. 安全：不打印 content / systemPrompt / apiKey / 聊天正文，错误文本经脱敏。
 * ========================================================================== */

/** 系统字体内置默认列表（顺序固定，C-FONT-LIST@1） */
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
/** 字体名最大字符数 / 列表最大项数（C-FONT-LIST@1） */
const FONT_NAME_MAX = 128;
const FONT_LIST_MAX = 500;

/** UI 偏好默认值（C-UI-PREFS@2 + T7C：4 字段） */
const DEFAULT_UI_PREFS = Object.freeze({
  uiLanguage: 'zh',
  chatStartupHintDismissed: false,
  chatOpenOnDoubleClick: true,
  showSettingsFab: false
});
/** 支持的语言白名单（C-UI-PREFS@2） */
const BRIDGE_LANGUAGES = Object.freeze(['zh', 'en']);

/** 应用版本读取失败的回退值（C-APP-INFO@1） */
const DEFAULT_APP_VERSION = '1.1.0';

/** 聊天导出格式白名单与结果文案（C-CHAT-EXPORT@1） */
const CHAT_EXPORT_FORMATS = Object.freeze(['txt', 'json', 'md']);
const CHAT_EXPORT_FAILED = '保存聊天记录失败';
const CHAT_EXPORT_UNSUPPORTED = '当前环境不支持导出';
const CHAT_EXPORT_INVALID = '导出参数无效';
/** 前端对 defaultFileName 的最大码点限制（后端仍会取 basename 并校正扩展名） */
const CHAT_EXPORT_FILE_NAME_MAX = 120;

/**
 * 系统字体枚举缓存（Promise）：进程内只枚举一次，降级结果同样缓存。
 * 并发调用共享同一个 Promise，避免重复 IPC / 重复启动 PowerShell。
 */
let systemFontsPromise = null;

/**
 * 内置字体降级结果（每次返回新对象，避免调用方修改共享数组）。
 * @returns {{fonts:string[],fallback:boolean}}
 */
function fallbackFontList() {
  return { fonts: DEFAULT_FONT_LIST.slice(), fallback: true };
}

/**
 * 归一系统字体列表（C-FONT-LIST@1）：
 * trim → 丢弃空串与长度 >128 的项 → 大小写不敏感去重（保留首次出现）
 * → `localeCompare('en')` 排序 → 截断到 500；清洗后为空 → 内置默认列表 + fallback:true。
 * @param {*} value 后端返回值
 * @returns {{fonts:string[],fallback:boolean}}
 */
function normalizeSystemFontList(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.fonts)) {
    return fallbackFontList();
  }
  /** @type {string[]} */
  const fonts = [];
  const seen = new Set();
  for (const item of value.fonts) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || Array.from(name).length > FONT_NAME_MAX) continue;
    const dedupeKey = name.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    fonts.push(name);
  }
  if (fonts.length === 0) return fallbackFontList();
  fonts.sort((a, b) => a.localeCompare(b, 'en'));
  return {
    fonts: fonts.slice(0, FONT_LIST_MAX),
    fallback: value.fallback === true
  };
}

/**
 * 复制字体列表结果，避免调用方修改缓存对象。
 * @param {{fonts:string[],fallback:boolean}} result
 * @returns {{fonts:string[],fallback:boolean}}
 */
function cloneSystemFontList(result) {
  return { fonts: result.fonts.slice(), fallback: result.fallback === true };
}

/**
 * 归一 UI 偏好（C-UI-PREFS@2 + T7C）：非对象 / 非法语言 → zh；缺失布尔 → false / true。
 * `chatOpenOnDoubleClick` 默认 true（仅显式 false 关闭），保证旧配置也能双击打开；
 * `showSettingsFab` 默认 false（仅显式 true 开启，与其他「默认关闭」布尔同口径）。
 * @param {*} value 后端返回值
 * @returns {{uiLanguage:'zh'|'en',chatStartupHintDismissed:boolean,chatOpenOnDoubleClick:boolean,showSettingsFab:boolean}}
 */
function normalizeUiPrefs(value) {
  const src = value && typeof value === 'object' ? value : {};
  return {
    uiLanguage: src.uiLanguage === 'en' ? 'en' : 'zh',
    chatStartupHintDismissed: src.chatStartupHintDismissed === true,
    chatOpenOnDoubleClick: src.chatOpenOnDoubleClick === false ? false : true,
    showSettingsFab: src.showSettingsFab === true
  };
}

/**
 * 构造 setUiPrefs 的请求体：仅 4 个白名单字段。
 * 非法语言 / 非布尔值 → null（整体拒绝，符合 C-UI-PREFS@2 写入语义）；无有效字段 → null。
 * @param {*} patch
 * @returns {{uiLanguage?:'zh'|'en',chatStartupHintDismissed?:boolean,chatOpenOnDoubleClick?:boolean,showSettingsFab?:boolean}|null}
 */
function buildUiPrefsPatch(patch) {
  if (!patch || typeof patch !== 'object') return null;
  /** @type {{uiLanguage?:'zh'|'en',chatStartupHintDismissed?:boolean,chatOpenOnDoubleClick?:boolean,showSettingsFab?:boolean}} */
  const out = {};
  let hasField = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'uiLanguage')) {
    if (!BRIDGE_LANGUAGES.includes(patch.uiLanguage)) return null;
    out.uiLanguage = patch.uiLanguage;
    hasField = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'chatStartupHintDismissed')) {
    if (typeof patch.chatStartupHintDismissed !== 'boolean') return null;
    out.chatStartupHintDismissed = patch.chatStartupHintDismissed;
    hasField = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'chatOpenOnDoubleClick')) {
    if (typeof patch.chatOpenOnDoubleClick !== 'boolean') return null;
    out.chatOpenOnDoubleClick = patch.chatOpenOnDoubleClick;
    hasField = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'showSettingsFab')) {
    if (typeof patch.showSettingsFab !== 'boolean') return null;
    out.showSettingsFab = patch.showSettingsFab;
    hasField = true;
  }
  return hasField ? out : null;
}

/**
 * 归一应用版本：非字符串 / 空串 → '1.1.0'。
 * @param {*} value
 * @returns {string}
 */
function normalizeAppVersion(value) {
  if (typeof value !== 'string') return DEFAULT_APP_VERSION;
  const trimmed = value.trim();
  return trimmed || DEFAULT_APP_VERSION;
}

/**
 * 归一聊天导出输入（C-CHAT-EXPORT@1）：content 非空、format ∈ {txt,json,md}。
 * defaultFileName 缺省时按格式生成固定文件名；超长截断到 120 码点。
 * 注意：content 可能含聊天正文，**不得打印**。
 * @param {*} input
 * @returns {{content:string,format:'txt'|'json'|'md',defaultFileName:string}|null}
 */
function normalizeChatExportInput(input) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.content !== 'string' || !input.content) return null;
  const format = typeof input.format === 'string' ? input.format.trim().toLowerCase() : '';
  if (!CHAT_EXPORT_FORMATS.includes(format)) return null;
  const rawName = typeof input.defaultFileName === 'string' ? input.defaultFileName.trim() : '';
  const defaultFileName = rawName
    ? truncateUnicode(rawName, CHAT_EXPORT_FILE_NAME_MAX)
    : `MoeDesktopPet-chat.${format}`;
  return { content: input.content, format, defaultFileName };
}

/**
 * 归一聊天导出结果：只保留布尔 ok/canceled、非空 path、脱敏 error。
 * 失败且无 error 时补通用文案；非对象 → 失败结果。
 * @param {*} value
 * @returns {{ok:boolean,canceled:boolean,path?:string,error?:string}}
 */
function normalizeChatExportResult(value) {
  if (!value || typeof value !== 'object') {
    return { ok: false, canceled: false, error: CHAT_EXPORT_FAILED };
  }
  const out = { ok: value.ok === true, canceled: value.canceled === true };
  if (typeof value.path === 'string' && value.path) out.path = value.path;
  if (typeof value.error === 'string' && value.error) {
    const safeError = sanitizeBridgeError(value.error);
    if (safeError) out.error = safeError;
  }
  if (!out.ok && !out.canceled && !out.error) out.error = CHAT_EXPORT_FAILED;
  return out;
}

/**
 * 列出系统字体（C-FONT-LIST@1）：进程内缓存；browser / 能力缺失 / 失败 → 默认 + fallback:true。
 * @returns {Promise<{fonts:string[],fallback:boolean}>}
 */
async function listSystemFonts() {
  if (runtime === 'browser' || !capabilities.systemFonts) return fallbackFontList();
  if (!systemFontsPromise) {
    systemFontsPromise = (async () => {
      if (runtime === 'tauri') {
        return normalizeSystemFontList(await tauriInvoke('list_system_fonts'));
      }
      const result = await callElectronApi('listSystemFonts');
      if (result === ELECTRON_CALL_FAILED) return fallbackFontList();
      return normalizeSystemFontList(result);
    })().catch(() => fallbackFontList());
  }
  return cloneSystemFontList(await systemFontsPromise);
}

/**
 * 读取 UI 偏好（C-UI-PREFS@2 + T7C，4 字段）：失败 / 非法 → 默认；永不抛错。
 * @returns {Promise<{uiLanguage:'zh'|'en',chatStartupHintDismissed:boolean,chatOpenOnDoubleClick:boolean,showSettingsFab:boolean}>}
 */
async function getUiPrefs() {
  if (runtime === 'tauri') {
    // tauriInvoke 吞错返回 null → normalizeUiPrefs 回退默认
    return normalizeUiPrefs(await tauriInvoke('get_ui_prefs'));
  }
  if (runtime === 'electron') {
    if (!capabilities.uiPrefs) return { ...DEFAULT_UI_PREFS };
    const result = await callElectronApi('getUiPrefs');
    if (result === ELECTRON_CALL_FAILED) return { ...DEFAULT_UI_PREFS };
    return normalizeUiPrefs(result);
  }
  return { ...DEFAULT_UI_PREFS };
}

/**
 * 局部保存 UI 偏好（C-UI-PREFS@2 + T7C）：仅 4 个白名单字段；非法输入 / 失败 → false。
 * @param {{uiLanguage?:'zh'|'en',chatStartupHintDismissed?:boolean,chatOpenOnDoubleClick?:boolean,showSettingsFab?:boolean}} patch
 * @returns {Promise<boolean>}
 */
async function setUiPrefs(patch) {
  const normalized = buildUiPrefsPatch(patch);
  if (!normalized) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('set_ui_prefs', normalized)) === true;
  }
  if (runtime === 'electron') {
    if (!capabilities.uiPrefs) return false;
    const result = await callElectronApi('setUiPrefs', normalized);
    return result === true;
  }
  return false;
}

/**
 * 读取真实应用版本（C-APP-INFO@1）：失败 / 非字符串 / 空串 → '1.1.0'。
 * @returns {Promise<string>}
 */
async function getAppVersion() {
  if (runtime === 'tauri') {
    return normalizeAppVersion(await tauriInvoke('get_app_version'));
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('getAppVersion');
    if (result === ELECTRON_CALL_FAILED) return DEFAULT_APP_VERSION;
    return normalizeAppVersion(result);
  }
  return DEFAULT_APP_VERSION;
}

/**
 * 保存聊天记录（C-CHAT-EXPORT@1）：后端弹系统保存对话框并写 UTF-8 文件。
 * 前端只做参数白名单与结果归一；browser → 不支持；任何异常 → 失败结果。
 * 安全：content 可能含正文，本函数不打印任何入参 / 返回值。
 * @param {{content:string,format:'txt'|'json'|'md',defaultFileName:string}} input
 * @returns {Promise<{ok:boolean,canceled:boolean,path?:string,error?:string}>}
 */
async function saveChatExport(input) {
  const normalized = normalizeChatExportInput(input);
  if (!normalized) return { ok: false, canceled: false, error: CHAT_EXPORT_INVALID };

  if (runtime === 'tauri') {
    // 后端返回 Result<ExportResult, String>；命令缺失 / 抛错 → null
    const result = await tauriInvoke('save_chat_export', normalized);
    if (result === null || result === undefined) {
      return { ok: false, canceled: false, error: CHAT_EXPORT_FAILED };
    }
    return normalizeChatExportResult(result);
  }
  if (runtime === 'electron') {
    if (!capabilities.chatExport) return { ok: false, canceled: false, error: CHAT_EXPORT_FAILED };
    const result = await callElectronApi('saveChatExport', normalized);
    if (result === ELECTRON_CALL_FAILED) {
      return { ok: false, canceled: false, error: CHAT_EXPORT_FAILED };
    }
    return normalizeChatExportResult(result);
  }
  return { ok: false, canceled: false, error: CHAT_EXPORT_UNSUPPORTED };
}

/**
 * 打开独立「文字样式」窗口（单例，已存在则聚焦）。
 * @returns {Promise<boolean>} 是否成功；browser / 能力缺失 → false
 */
async function openTextStyleWindow() {
  if (!capabilities.textStyleWindow) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('open_text_style_window')) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('openTextStyleWindow');
    if (result === ELECTRON_CALL_FAILED) return false;
    if (typeof result === 'boolean') return result;
    if (result && typeof result === 'object' && 'ok' in result) return result.ok === true;
    return false;
  }
  return false;
}

/**
 * 关闭「文字样式」窗口（幂等，不影响其它窗口）。
 * @returns {Promise<boolean>} 是否成功；browser / 能力缺失 → false
 */
async function closeTextStyleWindow() {
  if (!capabilities.textStyleWindow) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('close_text_style_window')) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('closeTextStyleWindow');
    if (result === ELECTRON_CALL_FAILED) return false;
    if (typeof result === 'boolean') return result;
    if (result && typeof result === 'object' && 'ok' in result) return result.ok === true;
    return false;
  }
  return false;
}

/* ==========================================================================
 * C-BRIDGE@3：记忆 / 更新检查 / 外链（仅新增，plan §2.2）
 *
 * 设计要点：
 *   1. 三分支统一：Tauri → invoke(命令名)；Electron → petAPI 同名方法；browser → 安全降级；
 *   2. 读路径归一：异常 / 非对象 / 非法字段 → 默认值，绝不抛到 UI；
 *   3. 写路径白名单：只透传「已传且类型正确」的字段，无有效字段不发起 IPC；
 *   4. checkLatestRelease 永远返回三态对象（update / latest / error），不抛错；
 *   5. openExternalUrl 前端二次白名单校验，与后端同口径（严格前缀 + 长度上限）；
 *   6. 安全：不打印 content / summary / systemPrompt / apiKey。
 * ========================================================================== */

/** 记忆角色白名单（C-MEMORY@1） */
const MEMORY_ROLES = Object.freeze(['user', 'assistant']);
/** 记忆历史条数默认值 / 允许上限（C-MEMORY@1） */
const MEMORY_HISTORY_LIMIT_DEFAULT = 20;
const MEMORY_HISTORY_LIMIT_MAX = 50;
/** 记忆历史最多保留条数（超出从最旧淘汰） */
const MEMORY_HISTORY_MAX_ITEMS = 200;
/** 单条记忆内容最大 Unicode 字符数 */
const MEMORY_CONTENT_MAX = 4000;
/** 长期记忆摘要最大 Unicode 字符数 */
const MEMORY_SUMMARY_MAX = 8000;

/** 更新检查：GitHub release 最新页固定 URL（C-UPDATE-CHECK@1） */
const UPDATE_RELEASE_URL = 'https://github.com/Aerdgareo/MoeDesktopPet/releases/latest';
/** 更新检查状态三元组 */
const UPDATE_STATUSES = Object.freeze(['update', 'latest', 'error']);
/** 更新检查失败时的通用脱敏文案 */
const UPDATE_ERROR_MESSAGE = '网络失败';

/** 外链白名单前缀 / 最大长度（C-EXTERNAL-LINK@1） */
const EXTERNAL_LINK_PREFIX = 'https://github.com/Aerdgareo/MoeDesktopPet';
const EXTERNAL_LINK_MAX = 2048;

/**
 * 构造记忆默认状态（每次返回新对象，避免调用方修改共享数组）。
 * @returns {{enabled:boolean,historyLimit:number,history:Array<{id:string,role:'user'|'assistant',content:string,createdAtMs:number}>,summary:string}}
 */
function defaultMemoryState() {
  return {
    enabled: true,
    historyLimit: MEMORY_HISTORY_LIMIT_DEFAULT,
    history: [],
    summary: ''
  };
}

/**
 * 归一记忆历史条数：非整数 / 非法 → 20；<0 → 0；>50 → 50。
 * @param {*} value
 * @returns {number}
 */
function normalizeMemoryHistoryLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return MEMORY_HISTORY_LIMIT_DEFAULT;
  }
  if (value < 0) return 0;
  if (value > MEMORY_HISTORY_LIMIT_MAX) return MEMORY_HISTORY_LIMIT_MAX;
  return value;
}

/**
 * 归一单条记忆：role 必须 ∈ {user,assistant}；content 非空字符串且截断 4000；
 * id 必须为非空字符串；createdAtMs 必须为有限数字；否则返回 null（调用方丢弃）。
 * 注意：content 保留原始换行，仅用 trim 判空。
 * @param {*} item
 * @returns {{id:string,role:'user'|'assistant',content:string,createdAtMs:number}|null}
 */
function normalizeMemoryItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (!MEMORY_ROLES.includes(item.role)) return null;
  if (typeof item.content !== 'string') return null;
  if (typeof item.id !== 'string' || !item.id.trim()) return null;
  if (typeof item.createdAtMs !== 'number' || !Number.isFinite(item.createdAtMs)) return null;
  const content = truncateUnicode(item.content, MEMORY_CONTENT_MAX);
  if (!content.trim()) return null;
  return { id: item.id, role: item.role, content, createdAtMs: item.createdAtMs };
}

/**
 * 归一完整记忆状态（C-MEMORY@1）：
 *   - 非对象 / 缺失 → 默认（enabled true / limit 20 / 空 / 摘要空）；
 *   - enabled 仅显式 false 视为关闭（缺失 → true）；
 *   - history 过滤非法项 → 按 createdAtMs 升序 → 最多保留最后 200 条；
 *   - summary 截断 8000。
 * @param {*} value 后端返回值
 * @returns {{enabled:boolean,historyLimit:number,history:Array<{id:string,role:'user'|'assistant',content:string,createdAtMs:number}>,summary:string}}
 */
function normalizeMemoryState(value) {
  if (!value || typeof value !== 'object') return defaultMemoryState();
  const history = [];
  if (Array.isArray(value.history)) {
    for (const item of value.history) {
      const normalized = normalizeMemoryItem(item);
      if (normalized) history.push(normalized);
    }
  }
  // 升序（相同时间保持原顺序，现代 JS Array#sort 稳定）
  history.sort((a, b) => a.createdAtMs - b.createdAtMs);
  return {
    enabled: value.enabled === false ? false : true,
    historyLimit: normalizeMemoryHistoryLimit(value.historyLimit),
    history: history.length > MEMORY_HISTORY_MAX_ITEMS
      ? history.slice(history.length - MEMORY_HISTORY_MAX_ITEMS)
      : history,
    summary: truncateUnicode(typeof value.summary === 'string' ? value.summary : '', MEMORY_SUMMARY_MAX)
  };
}

/**
 * 构造 setMemorySettings 的请求体：仅布尔 enabled / 有限整数 historyLimit（钳 0..50）。
 * 非法字段被忽略；无有效字段 → null。
 * @param {*} patch
 * @returns {{enabled?:boolean,historyLimit?:number}|null}
 */
function buildMemorySettingsPatch(patch) {
  if (!patch || typeof patch !== 'object') return null;
  /** @type {{enabled?:boolean,historyLimit?:number}} */
  const out = {};
  let hasField = false;
  if (typeof patch.enabled === 'boolean') {
    out.enabled = patch.enabled;
    hasField = true;
  }
  if (typeof patch.historyLimit === 'number'
    && Number.isFinite(patch.historyLimit)
    && Number.isInteger(patch.historyLimit)) {
    out.historyLimit = normalizeMemoryHistoryLimit(patch.historyLimit);
    hasField = true;
  }
  return hasField ? out : null;
}

/**
 * 归一待写入的记忆条目：过滤非法 role / 空内容，每条截断 4000；非数组 → []。
 * @param {*} items
 * @returns {Array<{role:'user'|'assistant',content:string}>}
 */
function normalizeMemoryItemsInput(items) {
  if (!Array.isArray(items)) return [];
  /** @type {Array<{role:'user'|'assistant',content:string}>} */
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (!MEMORY_ROLES.includes(item.role)) continue;
    if (typeof item.content !== 'string') continue;
    const content = truncateUnicode(item.content, MEMORY_CONTENT_MAX);
    if (!content.trim()) continue;
    out.push({ role: item.role, content });
  }
  return out;
}

/**
 * 读取 AI 记忆状态（C-MEMORY@1）：失败 / 非法 → 默认；永不抛错。
 * @returns {Promise<{enabled:boolean,historyLimit:number,history:Array<{id:string,role:'user'|'assistant',content:string,createdAtMs:number}>,summary:string}>}
 */
async function getMemoryState() {
  if (runtime === 'tauri') {
    // tauriInvoke 吞错返回 null → normalizeMemoryState 回退默认
    return normalizeMemoryState(await tauriInvoke('get_memory_state'));
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('getMemoryState');
    if (result === ELECTRON_CALL_FAILED) return defaultMemoryState();
    return normalizeMemoryState(result);
  }
  return defaultMemoryState();
}

/**
 * 局部保存记忆设置（C-MEMORY@1）：仅 enabled / historyLimit；无有效字段 / 失败 → false。
 * @param {{enabled?:boolean,historyLimit?:number}} patch
 * @returns {Promise<boolean>}
 */
async function setMemorySettings(patch) {
  const normalized = buildMemorySettingsPatch(patch);
  if (!normalized) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('set_memory_settings', normalized)) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('setMemorySettings', normalized);
    return result === true;
  }
  return false;
}

/**
 * 追加记忆条目（C-MEMORY@1）：过滤非法 role / 空内容、截断 4000；空数组 / 失败 → false。
 * @param {Array<{role:'user'|'assistant',content:string}>} items
 * @returns {Promise<boolean>}
 */
async function appendMemoryItems(items) {
  const normalized = normalizeMemoryItemsInput(items);
  if (normalized.length === 0) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('append_memory_items', { items: normalized })) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('appendMemoryItems', normalized);
    return result === true;
  }
  return false;
}

/**
 * 删除单条记忆（C-MEMORY@1）：id 非空字符串才发起 IPC，否则 false。
 * @param {string} id
 * @returns {Promise<boolean>}
 */
async function deleteMemoryItem(id) {
  const safeId = typeof id === 'string' ? id.trim() : '';
  if (!safeId) return false;
  if (runtime === 'tauri') {
    return (await tauriInvoke('delete_memory_item', { id: safeId })) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('deleteMemoryItem', safeId);
    return result === true;
  }
  return false;
}

/**
 * 清空记忆历史（保留 enabled / historyLimit / summary）。
 * @returns {Promise<boolean>}
 */
async function clearMemoryHistory() {
  if (runtime === 'tauri') {
    return (await tauriInvoke('clear_memory_history')) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('clearMemoryHistory');
    return result === true;
  }
  return false;
}

/**
 * 设置长期记忆摘要（C-MEMORY@1）：仅 string；截断 8000；空字符串 = 清空摘要。
 * @param {string} summary
 * @returns {Promise<boolean>}
 */
async function setMemorySummary(summary) {
  if (typeof summary !== 'string') return false;
  const safeSummary = truncateUnicode(summary, MEMORY_SUMMARY_MAX);
  if (runtime === 'tauri') {
    return (await tauriInvoke('set_memory_summary', { summary: safeSummary })) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('setMemorySummary', safeSummary);
    return result === true;
  }
  return false;
}

/**
 * 清空全部记忆（history + summary，保留 enabled / historyLimit）。
 * @returns {Promise<boolean>}
 */
async function clearAllMemory() {
  if (runtime === 'tauri') {
    return (await tauriInvoke('clear_all_memory')) === true;
  }
  if (runtime === 'electron') {
    const result = await callElectronApi('clearAllMemory');
    return result === true;
  }
  return false;
}

/**
 * 构造更新检查失败结果（三态之一，error 文案非空且脱敏）。
 * @param {*} currentVersion
 * @param {*} error
 * @returns {{status:'error',currentVersion:string,releaseUrl:string,error:string}}
 */
function buildUpdateErrorResult(currentVersion, error) {
  return {
    status: 'error',
    currentVersion: normalizeAppVersion(currentVersion),
    releaseUrl: UPDATE_RELEASE_URL,
    error: sanitizeBridgeError(error) || UPDATE_ERROR_MESSAGE
  };
}

/**
 * 归一更新检查结果（C-UPDATE-CHECK@1）：
 *   - status 不在三态白名单 → error；
 *   - releaseUrl 固定为白名单 release 页，不采用后端回传的任意 URL；
 *   - update / latest 必须有非空 latestVersion（去前缀 v），否则降级 error；
 *   - error 状态统一非空脱敏文案。
 * @param {*} value 后端返回值
 * @param {*} fallbackCurrentVersion 后端未回传版本时的兜底版本
 * @returns {{status:'update'|'latest',currentVersion:string,latestVersion:string,releaseUrl:string}|{status:'error',currentVersion:string,releaseUrl:string,error:string}}
 */
function normalizeUpdateResult(value, fallbackCurrentVersion) {
  if (!value || typeof value !== 'object') return buildUpdateErrorResult(fallbackCurrentVersion, '');
  const status = UPDATE_STATUSES.includes(value.status) ? value.status : 'error';
  const currentVersion = normalizeAppVersion(
    typeof value.currentVersion === 'string' ? value.currentVersion : fallbackCurrentVersion
  );
  if (status === 'error') {
    return buildUpdateErrorResult(currentVersion, value.error);
  }
  const latestVersion = typeof value.latestVersion === 'string'
    ? value.latestVersion.trim().replace(/^v/i, '')
    : '';
  if (!latestVersion) return buildUpdateErrorResult(currentVersion, '');
  return {
    status,
    currentVersion,
    latestVersion,
    releaseUrl: UPDATE_RELEASE_URL
  };
}

/**
 * 检查 GitHub 最新 release（C-UPDATE-CHECK@1）。
 *
 * 永远返回三态对象（update / latest / error），任何异常 / 外壳缺失都降级为 error，
 * 绝不抛错。browser 分支直接返回 error；不下载、不写配置。
 * @returns {Promise<{status:'update'|'latest'|'error',currentVersion:string,latestVersion?:string,releaseUrl:string,error?:string}>}
 */
async function checkLatestRelease() {
  let currentVersion = DEFAULT_APP_VERSION;
  try {
    currentVersion = await getAppVersion();
  } catch (_) {
    currentVersion = DEFAULT_APP_VERSION;
  }

  try {
    if (runtime === 'tauri') {
      const result = await tauriInvoke('check_latest_release');
      return normalizeUpdateResult(result, currentVersion);
    }
    if (runtime === 'electron') {
      if (!capabilities.updateCheck) return buildUpdateErrorResult(currentVersion, '');
      const result = await callElectronApi('checkLatestRelease');
      if (result === ELECTRON_CALL_FAILED) return buildUpdateErrorResult(currentVersion, '');
      return normalizeUpdateResult(result, currentVersion);
    }
  } catch (_) {
    return buildUpdateErrorResult(currentVersion, '');
  }
  return buildUpdateErrorResult(currentVersion, '');
}

/**
 * 前端外链白名单校验（C-EXTERNAL-LINK@1）：
 *   - 非空字符串、长度 ≤2048；
 *   - 必须严格以白名单前缀开头，且前缀之后为结尾 / `/` / `?` / `#`（防止 `DesktopPetWeb.evil` 之类绕过）。
 * 非法 → 空串（调用方直接拒绝）；不抛错。
 * @param {*} url
 * @returns {string}
 */
function normalizeExternalUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > EXTERNAL_LINK_MAX) return '';
  if (!trimmed.startsWith(EXTERNAL_LINK_PREFIX)) return '';
  const rest = trimmed.slice(EXTERNAL_LINK_PREFIX.length);
  if (rest && !/^[/?#]/.test(rest)) return '';
  return trimmed;
}

/**
 * 用系统默认浏览器打开白名单链接（C-EXTERNAL-LINK@1）。
 *
 * 前端先校验白名单，再按运行时映射：Tauri → invoke('open_external_url')；
 * Electron → petAPI.openExternalUrl；browser → window.open(..., 'noopener')。
 * 任何异常 / 被拦截 → false；不打开应用内窗口、不改配置。
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function openExternalUrl(url) {
  const safeUrl = normalizeExternalUrl(url);
  if (!safeUrl) return false;

  try {
    if (runtime === 'tauri') {
      if (!capabilities.externalLink) return false;
      return (await tauriInvoke('open_external_url', { url: safeUrl })) === true;
    }
    if (runtime === 'electron') {
      if (!capabilities.externalLink) return false;
      const result = await callElectronApi('openExternalUrl', safeUrl);
      return result === true;
    }
    // 浏览器：尝试新窗口打开；被弹窗拦截（返回 null）视为失败
    if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
    const opened = window.open(safeUrl, '_blank', 'noopener');
    return !!opened;
  } catch (_) {
    return false;
  }
}

/**
 * 统一桥对象（导出给渲染层使用）。
 */
export const bridge = {
  /** 'electron' | 'tauri' | 'browser' */
  runtime,
  /** 是否运行在桌面外壳中 */
  isDesktop: runtime !== 'browser',
  /**
   * 外壳能否在「穿透」状态下转发 mousemove。
   * 仅 Electron(forward:true) 具备；决定交互层是否启用「悬停自动穿透」。
   */
  canForwardMouseMove: runtime === 'electron',

  /**
   * 外壳能否轮询「窗口内光标位置」（Tauri 的 poll_cursor 命令）。
   * Tauri 无 mousemove 转发，改用「光标轮询 + 前端命中判定」实现逐区穿透。
   */
  canPollCursor: !!capabilities.pollCursor,

  setInteractive,
  setAlwaysOnTop,
  quit,
  getModelList,
  importModel,
  deleteModel,
  // 导入根目录（R2）：读 / 选 / 清；Electron 与浏览器降级为 null
  getImportRoot,
  pickImportRoot,
  clearImportRoot,
  pollCursor,
  scanModelResources,
  pickExternalModelsDir,
  getExternalModelsDirs,
  removeExternalModelsDir,
  clearExternalModelsDirs,
  // 兼容旧接口
  getExternalModelsDir,
  clearExternalModelsDir,

  // ── C-BRIDGE-RUNTIME@1：设置窗口 / 窗口总线 / 番茄钟 / 大模型（仅新增） ──
  openSettingsWindow,
  closeSettingsWindow,
  sendSettingsCommand,
  onSettingsCommand,
  reportPetState,
  getPetState,
  onPetStateChanged,
  getPomodoroState,
  getPomodoroConfig,
  setPomodoroConfig,
  pomodoroStart,
  pomodoroPause,
  pomodoroReset,
  onPomodoroChanged,
  onPomodoroComplete,
  getLlmConfig,
  getLlmApiKey,
  setLlmConfig,
  llmChat,
  // ── C-LLM@2.3 / C-THEME@1.3：模型列表 + 主题（仅新增） ──
  listLlmModels,
  getTheme,
  setTheme,

  // ── C-BRIDGE-CHAT@1：输入条窗口 / 角色设定 / 聊天总线（仅新增） ──
  openChatInputWindow,
  closeChatInputWindow,
  getChatPrefs,
  setChatPrefs,
  sendChatInput,
  reportChatResult,
  reportChatLog,
  onChatInput,
  onChatResult,
  onChatLog,

  // ── C-BRIDGE@2：系统字体 / UI 偏好 / 版本 / 导出 / 文字样式窗（仅新增） ──
  listSystemFonts,
  getUiPrefs,
  setUiPrefs,
  getAppVersion,
  saveChatExport,
  openTextStyleWindow,
  closeTextStyleWindow,

  // ── C-BRIDGE@3：记忆 / 更新检查 / 外链（仅新增） ──
  getMemoryState,
  setMemorySettings,
  appendMemoryItems,
  deleteMemoryItem,
  clearMemoryHistory,
  setMemorySummary,
  clearAllMemory,
  checkLatestRelease,
  openExternalUrl,

  // ── C-LLM-STREAM@1 / C-BUBBLE-ZORDER@1 / C-AUTOSTART@1 / C-FRONTEND-LOG@1（2.0.7 新增） ──
  llmChatStream,
  raisePetWindow,
  getAutostart,
  setAutostart,
  reportFrontendError,

  /** 外部模型协议基址（Electron：'petmodels://local/'；Tauri / 浏览器为空串） */
  modelsBaseUrl,

  /** 将绝对磁盘路径转为外壳可加载的 URL（Tauri：asset 协议；其它：原样） */
  toAssetUrl,

  /** 能力探测（按外壳真实方法派生），供设置面板决定按钮是否可用/置灰 */
  capabilities,

  /** 当前记录的交互状态（null = 尚未设置） */
  getInteractiveState() {
    return lastInteractive;
  }
};

// 便于诊断外壳契约：打印一次运行环境与派生出的能力集（verbose 级别）
console.debug('[bridge] runtime=%s capabilities=%o', runtime, capabilities);

// C-BRIDGE-CHAT@1 / C-BRIDGE@2：同时提供具名导出（与 bridge 对象上的同名方法指向同一实现）
export {
  openChatInputWindow,
  closeChatInputWindow,
  getChatPrefs,
  setChatPrefs,
  sendChatInput,
  reportChatResult,
  reportChatLog,
  onChatInput,
  onChatResult,
  onChatLog,
  // C-BRIDGE@2 新增（getChatPrefs/setChatPrefs 已在上方，扩展为 6 字段）
  listSystemFonts,
  getUiPrefs,
  setUiPrefs,
  getAppVersion,
  saveChatExport,
  openTextStyleWindow,
  closeTextStyleWindow,
  // C-BRIDGE@3 新增：记忆 / 更新检查 / 外链
  getMemoryState,
  setMemorySettings,
  appendMemoryItems,
  deleteMemoryItem,
  clearMemoryHistory,
  setMemorySummary,
  clearAllMemory,
  checkLatestRelease,
  openExternalUrl,
  // C-LLM-STREAM@1 / C-AUTOSTART@1 / C-FRONTEND-LOG@1（2.0.7 新增）
  llmChatStream,
  raisePetWindow,
  getAutostart,
  setAutostart,
  reportFrontendError
};

export default bridge;