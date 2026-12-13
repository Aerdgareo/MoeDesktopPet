'use strict';

/**
 * Electron 预加载脚本（Preload）
 *
 * 通过 contextBridge 向 web/ 前端暴露一个受限的、白名单式的 IPC 桥 `window.petAPI`。
 * 该命名与接口签名需与共享前端 `web/src/bridge.js` 的约定保持一致：
 *   - setInteractive(bool)   —— 切换「整窗穿透 / 可交互」，用于鼠标逐区命中
 *   - setAlwaysOnTop(bool)   —— 切换窗口置顶
 *   - quit()                 —— 退出应用
 *   - importModel()          —— 通过文件选择器导入 Live2D 模型（成功返回模型对象，取消/失败返回 null）
 *   - deleteModel(idOrPath)  —— 删除指定模型目录（入口 URL / 绝对路径 / 目录名；已删除 true，不存在/不允许/失败 false）
 *   - getModelList()         —— 读取外壳登记的模型清单（数组；不可用返回 null）
 *   - getModelsDir()         —— 模型存放目录的绝对路径（可选能力）
 *   - pickExternalModelsDir()  —— 弹目录选择器挑选「外部模型文件夹」（追加；返回地址数组或 null）
 *   - getExternalModelsDirs()  —— 当前全部外部模型地址（数组 [{id,path}]）
 *   - removeExternalModelsDir(idOrPath) —— 删除指定外部地址（返回删除后的数组）
 *   - clearExternalModelsDirs() —— 清空全部外部地址（返回布尔）
 *   - getExternalModelsDir() / clearExternalModelsDir() —— 兼容旧接口（第一个 path / 清空）
 *   - scanModelResources(u)  —— 扫描模型入口目录下的动作/表情/姿势资源（可选能力）
 *   - getImportRoot()        —— 读取「模型存放目录」（importRoot；未设置为 null）
 *   - pickImportRoot()       —— 弹目录选择器设置「模型存放目录」（取消时返回当前值；失败抛 Error）
 *   - clearImportRoot()      —— 恢复默认（清除 importRoot；失败抛 Error）
 *   - modelsBaseUrl          —— 外部模型协议基址（'petmodels://local/'），供渲染层解析模型 URL
 *
 * C-BRIDGE-RUNTIME@1（独立设置窗口 / 窗口命令总线 / 番茄钟 / 大模型）：
 *   - openSettings() / closeSettings()          —— 打开（单例聚焦）/ 关闭设置窗口
 *   - sendSettingsCommand(type, payload)        —— 设置窗口 → 主窗口 下发控制命令
 *   - onSettingsCommand(cb)                     —— 订阅设置命令（主窗口分派器使用）
 *   - reportPetState(state) / getPetState()     —— 上报 / 读取 PetState 快照
 *   - onPetStateChanged(cb)                     —— 订阅 PetState 变化（设置窗口回显）
 *   - getPomodoroState() / getPomodoroConfig() / setPomodoroConfig(cfg)
 *   - pomodoroStart() / pomodoroPause() / pomodoroReset()
 *   - onPomodoroChanged(cb) / onPomodoroComplete(cb)
 *   - getLlmConfig() / setLlmConfig(patch) / llmChat(messages)
 *   - listLlmModels(baseUrl?)                    —— 获取 OpenAI 兼容模型 id 列表（Key 只由主进程使用）
 *   - getTheme() / setTheme(theme)               —— 读取 / 写入设置窗口主题（'dark' | 'beige'）
 *
 * C-CHAT-PREFS@2 / C-CHAT-WINDOW@1 / C-CHAT-BUS@1（角色设定 / 输入条 / 聊天总线）：
 *   - getChatPrefs() / setChatPrefs(patch)       —— 读取 / 保存角色设定与气泡样式（config.json.chat，不含 Key）
 *   - openChatInputWindow() / closeChatInputWindow() —— 打开（单例聚焦）/ 关闭悬浮输入条窗口
 *   - sendChatInput(text, requestId?)            —— 输入条 → 主窗口 发送聊天输入（trim/≤4000 校验，不打印正文）
 *   - reportChatResult(payload) / reportChatLog(messages) —— 主窗口 → 输入条 / 设置页 回传结果与历史
 *   - onChatInput(cb) / onChatResult(cb) / onChatLog(cb) —— 订阅聊天事件（返回取消函数）
 *
 * C-CHAT-PREFS@2 / C-UI-PREFS@1 / C-APP-INFO@1 / C-FONT-LIST@1 /
 * C-CHAT-EXPORT@1 / C-TEXT-STYLE-WINDOW@1（UI 打磨 / i18n 增量）：
 *   - getUiPrefs() / setUiPrefs(patch)           —— 语言与启动提示偏好（config.json.ui，严格 RMW）
 *   - getAppVersion()                            —— 运行时真实应用版本（失败回退 1.1.0）
 *   - listSystemFonts()                          —— 系统字体列表（缓存；失败内置降级）
 *   - saveChatExport(payload)                    —— 系统保存对话框 + UTF-8 写聊天记录
 *   - openTextStyleWindow() / closeTextStyleWindow() —— 文字样式窗（单例打开 / 幂等关闭）
 *
 * C-CHAT-PREFS@3 / C-UI-PREFS@2 / C-MEMORY@1 / C-UPDATE-CHECK@1 / C-EXTERNAL-LINK@1：
 *   - getChatPrefs() / setChatPrefs(patch)       —— 七字段（含 bubbleStrokeWidth）
 *   - getUiPrefs() / setUiPrefs(patch)           —— 四字段（含 chatOpenOnDoubleClick / showSettingsFab）
 *   - getMemoryState() / setMemorySettings(patch) / appendMemoryItems(items)
 *   - deleteMemoryItem(id) / clearMemoryHistory() / setMemorySummary(summary) / clearAllMemory()
 *   - checkLatestRelease()                       —— GitHub 最新 release 三态结果（不下载）
 *   - openExternalUrl(url)                       —— 白名单外链用系统浏览器打开
 *
 * 安全：本脚本不打印任何入参（llmChat 的 messages / setLlmConfig 的 apiKey 均不外泄），
 * 且 getLlmConfig 只返回掩码字段（hasKey / apiKeyMasked），永不回传明文 key。
 * 记忆正文 / 摘要亦不打印。
 *
 * 渲染进程运行在 contextIsolation=true / nodeIntegration=false 下，
 * 因此前端无法直接访问 ipcRenderer，只能使用此处显式导出的方法。
 */

const { contextBridge, ipcRenderer } = require('electron');

/** 内置中文默认系统提示词（仅作 IPC 异常时的兜底，主进程会按 uiLanguage 解析）。 */
const FALLBACK_SYSTEM_PROMPT_ZH =
  '回答中不要使用 emoji；可以用颜文字。不要用「1、2、3」这类编号式总结，直接自然地聊天。';
/** 检查更新固定的发布页地址（与主进程契约一致）。 */
const UPDATE_RELEASES_LATEST_URL = 'https://github.com/Aerdgareo/MoeDesktopPet/releases/latest';
/** 外链白名单前缀（与主进程契约一致；本层再校验一次）。 */
const EXTERNAL_URL_ALLOWED_PREFIX = 'https://github.com/Aerdgareo/MoeDesktopPet';
const EXTERNAL_URL_MAX_LENGTH = 2048;

/** 记忆默认视图（与 C-MEMORY@1 的默认一致）。 */
function defaultMemoryState() {
  return { enabled: true, historyLimit: 20, history: [], summary: '' };
}

/** 按 Unicode 码点截断（避免拆断代理对）。 */
function truncateByCodePoints(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  if (chars.length <= maxChars) return chars.join('');
  return chars.slice(0, maxChars).join('');
}

/** 归一化记忆条数上限：有限数字 → 截断取整并钳制 0..50；其余 → 20。 */
function normalizeMemoryHistoryLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 20;
  return Math.min(50, Math.max(0, Math.trunc(value)));
}

/**
 * 归一化记忆状态（过滤非法 role / 空正文、按 createdAtMs 升序、最多 200 条）。
 * @param {*} raw 主进程返回值
 * @returns {{enabled:boolean, historyLimit:number, summary:string,
 *   history:Array<{id:string,role:'user'|'assistant',content:string,createdAtMs:number}>}}
 */
function normalizeMemoryState(raw) {
  const defaults = defaultMemoryState();
  if (!raw || typeof raw !== 'object') return defaults;
  const list = Array.isArray(raw.history) ? raw.history : [];
  const history = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
    if (!role || typeof item.content !== 'string' || !item.content.trim()) continue;
    if (typeof item.id !== 'string' || !item.id) continue;
    const createdAtMs = typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs)
      ? Math.trunc(item.createdAtMs)
      : 0;
    history.push({
      id: item.id,
      role,
      content: truncateByCodePoints(item.content, 4000),
      createdAtMs
    });
  }
  history.sort((a, b) => a.createdAtMs - b.createdAtMs);
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    historyLimit: normalizeMemoryHistoryLimit(raw.historyLimit),
    summary: typeof raw.summary === 'string' ? truncateByCodePoints(raw.summary, 8000) : '',
    history: history.slice(-200)
  };
}

/** 将任意输入规整为布尔值，避免前端传入非布尔导致主进程逻辑异常 */
function toBool(value) {
  return value === true || value === 1 || value === '1';
}

/** 将任意输入规整为有限数字，非法值回退为 0 */
function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 订阅主进程事件，返回取消订阅函数。
 * 单个订阅者回调抛错不会影响其它订阅者 / 主进程（异常在桥内吞掉）。
 * @param {string} channel IPC 通道
 * @param {(payload:any)=>void} callback 事件回调
 * @returns {()=>void} 取消订阅函数
 */
function subscribeChannel(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch (_err) {
      // 订阅者自身异常：忽略，避免影响其它逻辑
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('petAPI', {
  // 外部模型协议基址：模型/贴图/动作等资源经该协议读取外部 models/ 目录。
  // 开发态与打包态均注册该协议，故恒为可用（非空字符串）。
  modelsBaseUrl: 'petmodels://local/',

  // —— 核心接口（与 bridge.js 约定一致）——

  /** 切换鼠标交互：true=可交互（关闭穿透），false=整窗穿透（点击穿透到下层窗口） */
  setInteractive: (interactive) => ipcRenderer.send('pet:set-interactive', toBool(interactive)),

  /** 切换窗口置顶 */
  setAlwaysOnTop: (flag) => ipcRenderer.send('pet:set-always-on-top', toBool(flag)),

  /** 退出应用（等价于托盘「退出」） */
  quit: () => ipcRenderer.send('pet:quit'),

  // —— 窗口位置 / 显示 相关（可选能力，供前端按需使用）——

  /** 相对移动窗口：以当前左上角为基准偏移 (dx, dy) 像素 */
  moveWindow: (dx, dy) => ipcRenderer.send('pet:move-window', { dx: toNumber(dx), dy: toNumber(dy) }),

  /** 绝对移动窗口：将窗口左上角移动到 (x, y) */
  moveWindowTo: (x, y) => ipcRenderer.send('pet:move-window', { x: toNumber(x), y: toNumber(y) }),

  /** 显示 / 隐藏窗口 */
  setVisible: (visible) => ipcRenderer.send('pet:set-visible', toBool(visible)),

  /** 切换窗口显示状态 */
  toggleVisible: () => ipcRenderer.send('pet:toggle-visible'),

  /** 设置开机自启（可选） */
  setAutoLaunch: (enabled) => ipcRenderer.send('pet:set-auto-launch', toBool(enabled)),

  // —— 模型相关（与 bridge.js 契约对齐后的返回值形状）——

  /**
   * 通过文件选择器导入 Live2D 模型（.model3.json / .model.json）。
   *
   * 主进程 IPC 返回结构化结果 { ok, model } / { ok:false, canceled } / { ok:false, error }，
   * 这里抹平为 bridge.js 契约所需的形状：
   *   - 成功 → 模型对象 { id, name, url, type }
   *   - 用户取消 / 失败 → null
   *
   * @returns {Promise<{id:string,name:string,url:string,type:string}|null>}
   */
  importModel: async () => {
    const res = await ipcRenderer.invoke('pet:import-model');
    return res && res.ok === true && res.model && typeof res.model === 'object' ? res.model : null;
  },

  /**
   * 删除指定模型目录（入参为模型入口 URL / 绝对路径 / 目录名）。
   *
   * 主进程返回布尔值（true=已删除；不存在 / 不在白名单 / 失败均为 false），此处透传并兜底，
   * 便于 bridge.js 的 `capabilities.deleteModel = typeof api.deleteModel === 'function'` 能力判定生效。
   *
   * @param {string} idOrPath 模型入口 URL / 绝对路径 / 目录名
   * @returns {Promise<boolean>} 是否实际删除
   */
  deleteModel: async (idOrPath) => {
    try {
      return !!(await ipcRenderer.invoke('pet:delete-model', idOrPath));
    } catch (err) {
      console.warn('[preload] deleteModel 失败:', err);
      return false;
    }
  },

  /**
   * 读取外壳登记的模型清单。
   * bridge.js 期望数组（内部以 Array.isArray 校验），故此处解包主进程的 { ok, models }。
   * @returns {Promise<Array|null>}
   */
  getModelList: async () => {
    const res = await ipcRenderer.invoke('pet:get-model-list');
    return res && res.ok === true && Array.isArray(res.models) ? res.models : null;
  },

  /**
   * 模型文件的存放目录（绝对路径）。可选能力，便于前端向用户提示。
   * @returns {Promise<string|null>}
   */
  getModelsDir: async () => {
    const res = await ipcRenderer.invoke('pet:get-models-dir');
    return res && res.ok === true ? res.dir : null;
  },

  // —— 外部模型地址（可多个，与内置 models/ 并存；由主进程持久化于 userData/config.json）——

  /**
   * 弹出目录选择器，选择「外部模型文件夹」（追加到已添加列表，不覆盖已有）。
   * 主进程返回 { ok:true, dirs:[{id,path}] } / { ok:false, canceled:true } / { ok:false, error }，
   * 这里抹平为数组：成功 → 地址数组；取消 / 失败 → null。
   * @returns {Promise<Array<{id:string,path:string}>|null>}
   */
  pickExternalModelsDir: async () => {
    const res = await ipcRenderer.invoke('pet:pick-external-models-dir');
    return res && res.ok === true && Array.isArray(res.dirs) ? res.dirs : null;
  },

  /**
   * 读取当前全部外部模型地址（未添加 / 不可用为 []）。
   * @returns {Promise<Array<{id:string,path:string}>>}
   */
  getExternalModelsDirs: async () => {
    const res = await ipcRenderer.invoke('pet:get-external-models-dirs');
    return res && res.ok === true && Array.isArray(res.dirs) ? res.dirs : [];
  },

  /**
   * 删除指定外部模型地址（入参为稳定 id 或绝对路径）。
   * @param {string} idOrPath
   * @returns {Promise<Array<{id:string,path:string}>>} 删除后的地址数组
   */
  removeExternalModelsDir: async (idOrPath) => {
    // 同时带上 id / path，主进程任选其一匹配即可
    const res = await ipcRenderer.invoke('pet:remove-external-models-dir', {
      id: idOrPath,
      path: idOrPath
    });
    return res && res.ok === true && Array.isArray(res.dirs) ? res.dirs : [];
  },

  /**
   * 清空全部外部模型地址（持久化置空）。
   * @returns {Promise<boolean>} 是否成功清空
   */
  clearExternalModelsDirs: async () => {
    const res = await ipcRenderer.invoke('pet:clear-external-models-dirs');
    return !!(res && res.ok === true);
  },

  /**
   * （兼容旧接口）读取第一个外部模型地址的路径。
   * @returns {Promise<string|null>}
   */
  getExternalModelsDir: async () => {
    const res = await ipcRenderer.invoke('pet:get-external-models-dir');
    return res && res.ok === true && typeof res.dir === 'string' && res.dir ? res.dir : null;
  },

  /**
   * （兼容旧接口）清除全部已设置的外部模型地址（持久化置空）。
   * @returns {Promise<boolean>} 是否成功清除
   */
  clearExternalModelsDir: async () => {
    const res = await ipcRenderer.invoke('pet:clear-external-models-dir');
    return !!(res && res.ok === true);
  },

  /**
   * 扫描模型入口所在目录，列出全部动作 / 表情 / 姿势资源（含未在 .model3.json 中声明的）。
   *
   * 渲染进程在 file:// 下无法枚举目录，故由主进程读盘后回传。返回主进程的结构化结果：
   *   { ok:true, motions, expressions, poses, modelDirRel } 或 { ok:false, error }
   * 各数组元素为「相对模型目录」的 POSIX 路径（如 "motions/mission.motion3.json"）。
   *
   * @param {string} modelUrlOrPath 模型入口 URL / 相对 web/ 的路径
   * @returns {Promise<{ok:boolean, motions?:string[], expressions?:string[], poses?:string[], modelDirRel?:string, error?:string}|null>}
   */
  scanModelResources: async (modelUrlOrPath) => {
    try {
      const res = await ipcRenderer.invoke('pet:scan-model-resources', modelUrlOrPath);
      return res && typeof res === 'object' ? res : null;
    } catch (err) {
      // 主进程异常时兜底为空结果，避免渲染端 unhandled rejection
      return { ok: false, error: String((err && err.message) || err) };
    }
  },

  // —— 模型存放目录（importRoot；真源为 userData/config.json）——

  /**
   * 读取「模型存放目录」当前值（userData/config.json 的 importRoot 字段）。
   * 未设置时返回 null；主进程读取失败同样降级为 null（不打扰用户）。
   * @returns {Promise<string|null>}
   */
  getImportRoot: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:get-import-root');
      return res && res.ok === true && typeof res.dir === 'string' && res.dir ? res.dir : null;
    } catch (_err) {
      return null;
    }
  },

  /**
   * 弹出目录选择器设置「模型存放目录」，成功后立即持久化到 config.json。
   * 用户取消时主进程不改配置并回传当前值（可能是 null）。
   * @returns {Promise<string|null>} 设置后（或取消时的当前）目录；未设置为 null
   * @throws {Error} 主进程返回 { ok:false, error } 或 IPC 异常时抛出
   */
  pickImportRoot: async () => {
    let res;
    try {
      res = await ipcRenderer.invoke('pet:pick-import-root');
    } catch (err) {
      throw new Error(String((err && err.message) || err));
    }
    if (!res || res.ok !== true) {
      throw new Error(String((res && res.error) || '选择模型存放目录失败'));
    }
    return typeof res.dir === 'string' && res.dir ? res.dir : null;
  },

  /**
   * 恢复默认：清除「模型存放目录」（importRoot 置为 null），幂等。
   * @returns {Promise<null>} 恒为 null
   * @throws {Error} 主进程返回 { ok:false, error } 或 IPC 异常时抛出
   */
  clearImportRoot: async () => {
    let res;
    try {
      res = await ipcRenderer.invoke('pet:clear-import-root');
    } catch (err) {
      throw new Error(String((err && err.message) || err));
    }
    if (!res || res.ok !== true) {
      throw new Error(String((res && res.error) || '清除模型存放目录失败'));
    }
    return null;
  },

  // —— 独立设置窗口（C-SETTINGS-WINDOW-SHELL@1）——

  /**
   * 打开独立设置窗口（单例：已存在则聚焦，不重复创建）。
   * @returns {Promise<boolean>} 是否成功；IPC 异常时降级为 false
   */
  openSettings: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:open-settings');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 关闭设置窗口（不存在时幂等成功）；不影响主桌宠窗口与后端计时。
   * @returns {Promise<boolean>} 是否成功
   */
  closeSettings: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:close-settings');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  // —— 窗口命令总线（C-WINDOW-BUS@1）——

  /**
   * 设置窗口 → 主窗口 下发一条控制命令（异步 fire-and-forget）。
   * 最终结果由随后推送的 PetState 快照体现。
   * @param {string} type 命令类型（见 C-WINDOW-BUS@1 命令枚举）
   * @param {object} [payload] 命令载荷
   * @returns {Promise<void>}
   */
  sendSettingsCommand: async (type, payload) => {
    const commandType = typeof type === 'string' ? type.trim() : '';
    if (!commandType) return;
    const body = payload && typeof payload === 'object' ? payload : {};
    try {
      await ipcRenderer.invoke('pet:settings-command', { type: commandType, payload: body });
    } catch (_err) {
      // 下发失败不阻塞设置窗口（最终一致性由状态快照兜底）
    }
  },

  /**
   * 主窗口 → 后端 上报 PetState 快照（后端缓存并转发给设置窗口）。
   * @param {object} state PetState 根对象（非对象忽略）
   */
  reportPetState: (state) => {
    if (!state || typeof state !== 'object') return;
    ipcRenderer.send('pet:report-state', state);
  },

  /**
   * 读取后端缓存的 PetState 快照。
   * @returns {Promise<object|null>} 快照或 null（未就绪 / 读取失败）
   */
  getPetState: async () => {
    try {
      const state = await ipcRenderer.invoke('pet:get-state');
      return state && typeof state === 'object' ? state : null;
    } catch (_err) {
      return null;
    }
  },

  // —— 番茄钟（C-POMODORO@1）——

  /**
   * 读取当前番茄钟运行状态。
   * @returns {Promise<{phase:string,running:boolean,remainingSec:number,workMinutes:number,breakMinutes:number}|null>}
   */
  getPomodoroState: async () => {
    try {
      const state = await ipcRenderer.invoke('pet:get-pomodoro-state');
      return state && typeof state === 'object' ? state : null;
    } catch (_err) {
      return null;
    }
  },

  /**
   * 读取番茄钟时长配置（真源为 config.json.pomodoro）。
   * @returns {Promise<{workMinutes:number,breakMinutes:number}|null>}
   */
  getPomodoroConfig: async () => {
    try {
      const cfg = await ipcRenderer.invoke('pet:get-pomodoro-config');
      return cfg && typeof cfg === 'object' ? cfg : null;
    } catch (_err) {
      return null;
    }
  },

  /**
   * 校验并保存番茄钟时长（越界 / 非整数由后端拒绝）。
   * @param {{workMinutes:number,breakMinutes:number}} cfg
   * @returns {Promise<boolean>} 是否保存成功
   */
  setPomodoroConfig: async (cfg) => {
    if (!cfg || typeof cfg !== 'object') return false;
    try {
      const res = await ipcRenderer.invoke('pet:set-pomodoro-config', {
        workMinutes: Number(cfg.workMinutes),
        breakMinutes: Number(cfg.breakMinutes)
      });
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 开始 / 继续倒计时。
   * @returns {Promise<object|null>} 新 PomodoroState
   */
  pomodoroStart: async () => {
    try {
      const state = await ipcRenderer.invoke('pet:pomodoro-start');
      return state && typeof state === 'object' ? state : null;
    } catch (_err) {
      return null;
    }
  },

  /**
   * 暂停倒计时。
   * @returns {Promise<object|null>} 新 PomodoroState
   */
  pomodoroPause: async () => {
    try {
      const state = await ipcRenderer.invoke('pet:pomodoro-pause');
      return state && typeof state === 'object' ? state : null;
    } catch (_err) {
      return null;
    }
  },

  /**
   * 重置计时器（回到 idle，剩余时间回到工作时长）。
   * @returns {Promise<object|null>} 新 PomodoroState
   */
  pomodoroReset: async () => {
    try {
      const state = await ipcRenderer.invoke('pet:pomodoro-reset');
      return state && typeof state === 'object' ? state : null;
    } catch (_err) {
      return null;
    }
  },

  // —— 大模型（C-LLM@1）——

  /**
   * 读取 LLM 配置视图（**只含掩码**，永不返回明文 key）。
   * @returns {Promise<{baseUrl:string,model:string,hasKey:boolean,apiKeyMasked:string}|null>}
   */
  getLlmConfig: async () => {
    try {
      const cfg = await ipcRenderer.invoke('pet:get-llm-config');
      if (!cfg || typeof cfg !== 'object') return null;
      return {
        baseUrl: typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '',
        model: typeof cfg.model === 'string' ? cfg.model : '',
        hasKey: cfg.hasKey === true,
        apiKeyMasked: typeof cfg.apiKeyMasked === 'string' ? cfg.apiKeyMasked : ''
      };
    } catch (_err) {
      return null;
    }
  },

  /**
   * 显式读取明文 API Key（仅供设置页「小眼睛」回显；不落日志）。
   * @returns {Promise<string>} 明文 key；失败 → ''
   */
  getLlmApiKey: async () => {
    try {
      const key = await ipcRenderer.invoke('pet:get-llm-api-key');
      return typeof key === 'string' ? key : '';
    } catch (_err) {
      return '';
    }
  },

  /**
   * 局部更新 LLM 配置（apiKey 省略 = 保持；'' = 清除；非空 = 更新）。
   * 安全：不打印 patch（可能含 key）。
   * @param {{baseUrl?:string,apiKey?:string,model?:string}} patch
   * @returns {Promise<boolean>} 是否保存成功
   */
  setLlmConfig: async (patch) => {
    if (!patch || typeof patch !== 'object') return false;
    const payload = {};
    if (typeof patch.baseUrl === 'string') payload.baseUrl = patch.baseUrl;
    if (typeof patch.apiKey === 'string') payload.apiKey = patch.apiKey;
    if (typeof patch.model === 'string') payload.model = patch.model;
    try {
      const res = await ipcRenderer.invoke('pet:set-llm-config', payload);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 发起 OpenAI 兼容对话（请求只由主进程发出，key 不进入渲染网络层）。
   * 安全：异常信息不回显，统一降级为通用可读错误。
   * @param {Array<{role:'system'|'user'|'assistant',content:string}>} messages
   * @returns {Promise<{ok:boolean,content?:string,error?:string}>}
   */
  llmChat: async (messages) => {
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
    try {
      const res = await ipcRenderer.invoke('pet:llm-chat', safeMessages);
      if (!res || typeof res !== 'object') return { ok: false, error: '聊天请求失败' };
      return res;
    } catch (_err) {
      return { ok: false, error: '聊天请求失败' };
    }
  },

  /**
   * 流式发起对话（C-LLM-STREAM@1）：结果统一由 `onChatStream` 的终态事件回传。
   * @param {Array<{role:string,content:string}>} messages
   * @param {string} requestId 前端生成的请求 id（用于过滤分片归属）
   */
  llmChatStream: async (messages, requestId) => {
    try {
      await ipcRenderer.invoke('pet:llm-chat-stream', messages, requestId);
    } catch (_err) {
      // 结果由事件回传；此处不抛错
    }
  },

  /** 订阅流式聊天事件（分片 `{delta}` / 终态 `{done:true, ok, content|error}`） */
  onChatStream: (callback) => subscribeChannel('pet:chat-stream', callback),

  /** 把桌宠主窗口提到置顶层（气泡需压在聊天输入条窗口之上） */
  raisePetWindow: async () => {
    try {
      await ipcRenderer.invoke('pet:raise-pet-window');
    } catch (_err) { /* 静默 */ }
  },

  /** 读取开机自启状态（C-AUTOSTART@1）；失败 → false */
  getAutostart: async () => {
    try {
      return (await ipcRenderer.invoke('pet:get-autostart')) === true;
    } catch (_err) {
      return false;
    }
  },

  /** 设置开机自启（C-AUTOSTART@1）；失败 → false */
  setAutostart: async (enabled) => {
    try {
      return (await ipcRenderer.invoke('pet:set-autostart', enabled === true)) === true;
    } catch (_err) {
      return false;
    }
  },

  /** 上报一条前端异常（C-FRONTEND-LOG@1）：由主进程落盘，失败静默 */
  logFrontendError: async (payload) => {
    try {
      await ipcRenderer.invoke('pet:log-frontend-error', payload);
    } catch (_err) { /* 静默 */ }
  },

  // —— 大模型列模型（C-LLM@2.2）与设置窗口主题（C-THEME@1）——

  /**
   * 读取当前 Base URL 提供的 OpenAI 兼容模型列表。
   * Key 只由主进程使用；本方法既不接收也不返回任何密钥。
   *
   * 归一化：仅透传白名单字段（ok / models / error）；非对象或异常 → { ok:false, error:'获取模型列表失败' }，绝不抛出。
   * @param {string} [baseUrl] 可选覆盖（用户刚修改但尚未保存的 Base URL）
   * @returns {Promise<{ok:boolean, models?:string[], error?:string}>}
   */
  listLlmModels: async (baseUrl) => {
    try {
      const arg = typeof baseUrl === 'string' ? baseUrl : undefined;
      const res = await ipcRenderer.invoke('pet:list-llm-models', arg);
      if (!res || typeof res !== 'object') {
        return { ok: false, error: '获取模型列表失败' };
      }
      if (res.ok === true && Array.isArray(res.models)) {
        const models = res.models.filter((m) => typeof m === 'string');
        return { ok: true, models };
      }
      return {
        ok: false,
        error: typeof res.error === 'string' && res.error ? res.error : '获取模型列表失败'
      };
    } catch (_err) {
      return { ok: false, error: '获取模型列表失败' };
    }
  },

  /**
   * 读取设置窗口主题（真源为 config.json 顶层 theme）。
   * 仅返回 'dark' | 'beige'；异常 / 缺失 / 非法 → 'dark'，绝不抛出。
   * @returns {Promise<'dark'|'beige'>}
   */
  getTheme: async () => {
    try {
      const theme = await ipcRenderer.invoke('pet:get-theme');
      return theme === 'beige' ? 'beige' : 'dark';
    } catch (_err) {
      return 'dark';
    }
  },

  /**
   * 写入设置窗口主题（持久化到 config.json 顶层 theme，RMW 保留其它键）。
   * 非字符串 / 非白名单值 → 直接 false，不发起 IPC、不抛错。
   * @param {('dark'|'beige')} theme
   * @returns {Promise<boolean>} 是否成功持久化
   */
  setTheme: async (theme) => {
    if (theme !== 'dark' && theme !== 'beige') return false;
    try {
      const res = await ipcRenderer.invoke('pet:set-theme', theme);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  // —— 聊天：角色设定 / 输入条 / 聊天总线（C-CHAT-PREFS@2 / C-CHAT-WINDOW@1 / C-CHAT-BUS@1）——

  /**
   * 读取角色设定与气泡样式配置（chat 节七字段归一化对象；失败回退默认，绝不抛出）。
   *
   * 主进程已按 uiLanguage 解析有效 systemPrompt；本层仅在 IPC 异常时用中文默认兜底。
   * 注意：chat 节不含 Key。
   * @returns {Promise<{petName:string,systemPrompt:string,bubbleTextColor:string,
   *   bubbleStrokeColor:string,bubbleFontFamily:string,bubbleFontSize:number,
   *   bubbleStrokeWidth:number}>}
   */
  getChatPrefs: async () => {
    const defaults = {
      petName: 'Moe',
      systemPrompt: FALLBACK_SYSTEM_PROMPT_ZH,
      bubbleTextColor: '#ffffff',
      bubbleStrokeColor: '#000000',
      bubbleFontFamily: 'Microsoft YaHei',
      bubbleFontSize: 16,
      bubbleStrokeWidth: 1.5
    };
    try {
      const res = await ipcRenderer.invoke('pet:get-chat-prefs');
      if (!res || typeof res !== 'object') return defaults;
      return {
        petName: typeof res.petName === 'string' && res.petName ? res.petName : defaults.petName,
        systemPrompt: typeof res.systemPrompt === 'string' ? res.systemPrompt : '',
        bubbleTextColor: typeof res.bubbleTextColor === 'string' && res.bubbleTextColor
          ? res.bubbleTextColor
          : defaults.bubbleTextColor,
        bubbleStrokeColor: typeof res.bubbleStrokeColor === 'string' && res.bubbleStrokeColor
          ? res.bubbleStrokeColor
          : defaults.bubbleStrokeColor,
        bubbleFontFamily: typeof res.bubbleFontFamily === 'string' && res.bubbleFontFamily
          ? res.bubbleFontFamily
          : defaults.bubbleFontFamily,
        bubbleFontSize: typeof res.bubbleFontSize === 'number' && Number.isFinite(res.bubbleFontSize)
          ? res.bubbleFontSize
          : defaults.bubbleFontSize,
        bubbleStrokeWidth: typeof res.bubbleStrokeWidth === 'number' && Number.isFinite(res.bubbleStrokeWidth)
          ? res.bubbleStrokeWidth
          : defaults.bubbleStrokeWidth
      };
    } catch (_err) {
      return defaults;
    }
  },

  /**
   * 保存角色设定 / 气泡样式（仅透传白名单七字段；无有效字段或异常 → false，不抛错）。
   * 安全：不打印入参。
   * @param {{petName?:string,systemPrompt?:string,bubbleTextColor?:string,
   *   bubbleStrokeColor?:string,bubbleFontFamily?:string,bubbleFontSize?:number,
   *   bubbleStrokeWidth?:number}} patch
   * @returns {Promise<boolean>}
   */
  setChatPrefs: async (patch) => {
    if (!patch || typeof patch !== 'object') return false;
    const payload = {};
    if (typeof patch.petName === 'string') payload.petName = patch.petName;
    if (typeof patch.systemPrompt === 'string') payload.systemPrompt = patch.systemPrompt;
    if (typeof patch.bubbleTextColor === 'string') payload.bubbleTextColor = patch.bubbleTextColor;
    if (typeof patch.bubbleStrokeColor === 'string') payload.bubbleStrokeColor = patch.bubbleStrokeColor;
    if (typeof patch.bubbleFontFamily === 'string') payload.bubbleFontFamily = patch.bubbleFontFamily;
    if (typeof patch.bubbleFontSize === 'number') payload.bubbleFontSize = patch.bubbleFontSize;
    if (typeof patch.bubbleStrokeWidth === 'number' && Number.isFinite(patch.bubbleStrokeWidth)) {
      payload.bubbleStrokeWidth = patch.bubbleStrokeWidth;
    }
    if (Object.keys(payload).length === 0) return false;
    try {
      const res = await ipcRenderer.invoke('pet:set-chat-prefs', payload);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  // —— UI 偏好 / 版本 / 字体 / 导出 / 文字样式窗 ——
  // （C-UI-PREFS@1 / C-APP-INFO@1 / C-FONT-LIST@1 / C-CHAT-EXPORT@1 / C-TEXT-STYLE-WINDOW@1）

  /**
   * 读取 UI 偏好（ui 节四字段归一化对象；失败回退默认，绝不抛出）。
   * `chatOpenOnDoubleClick` 缺失 / 非布尔时按契约默认 true；
   * `showSettingsFab` 缺失 / 非布尔时默认 false。
   * @returns {Promise<{uiLanguage:'zh'|'en', chatStartupHintDismissed:boolean,
   *   chatOpenOnDoubleClick:boolean, showSettingsFab:boolean}>}
   */
  getUiPrefs: async () => {
    const defaults = {
      uiLanguage: 'zh',
      chatStartupHintDismissed: false,
      chatOpenOnDoubleClick: true,
      showSettingsFab: false
    };
    try {
      const res = await ipcRenderer.invoke('pet:get-ui-prefs');
      if (!res || typeof res !== 'object') return defaults;
      return {
        uiLanguage: res.uiLanguage === 'en' ? 'en' : 'zh',
        chatStartupHintDismissed: res.chatStartupHintDismissed === true,
        chatOpenOnDoubleClick: res.chatOpenOnDoubleClick === false ? false : true,
        showSettingsFab: res.showSettingsFab === true
      };
    } catch (_err) {
      return defaults;
    }
  },

  /**
   * 保存 UI 偏好（仅透传 4 个白名单字段；非法语言/非布尔 → false 且不发 IPC）。
   * @param {{uiLanguage?:'zh'|'en', chatStartupHintDismissed?:boolean,
   *   chatOpenOnDoubleClick?:boolean, showSettingsFab?:boolean}} patch
   * @returns {Promise<boolean>}
   */
  setUiPrefs: async (patch) => {
    if (!patch || typeof patch !== 'object') return false;
    const payload = {};
    if (typeof patch.uiLanguage === 'string') {
      if (patch.uiLanguage !== 'zh' && patch.uiLanguage !== 'en') return false;
      payload.uiLanguage = patch.uiLanguage;
    }
    if (typeof patch.chatStartupHintDismissed === 'boolean') {
      payload.chatStartupHintDismissed = patch.chatStartupHintDismissed;
    }
    if (typeof patch.chatOpenOnDoubleClick === 'boolean') {
      payload.chatOpenOnDoubleClick = patch.chatOpenOnDoubleClick;
    }
    if (typeof patch.showSettingsFab === 'boolean') {
      payload.showSettingsFab = patch.showSettingsFab;
    }
    if (Object.keys(payload).length === 0) return false;
    try {
      const res = await ipcRenderer.invoke('pet:set-ui-prefs', payload);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  // —— AI 记忆（C-MEMORY@1）：只写本地 memory.json；正文/摘要不打印 ——

  /**
   * 读取记忆状态（默认 enabled=true / historyLimit=20 / 空历史与摘要；异常回退默认）。
   * @returns {Promise<{enabled:boolean,historyLimit:number,summary:string,
   *   history:Array<{id:string,role:'user'|'assistant',content:string,createdAtMs:number}>}>}
   */
  getMemoryState: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:get-memory-state');
      return normalizeMemoryState(res);
    } catch (_err) {
      return defaultMemoryState();
    }
  },

  /**
   * 更新记忆设置（仅布尔 enabled / 有限数字 historyLimit；无有效字段 → false）。
   * @param {{enabled?:boolean, historyLimit?:number}} patch
   * @returns {Promise<boolean>}
   */
  setMemorySettings: async (patch) => {
    if (!patch || typeof patch !== 'object') return false;
    const payload = {};
    if (typeof patch.enabled === 'boolean') payload.enabled = patch.enabled;
    if (typeof patch.historyLimit === 'number' && Number.isFinite(patch.historyLimit)) {
      payload.historyLimit = normalizeMemoryHistoryLimit(patch.historyLimit);
    }
    if (Object.keys(payload).length === 0) return false;
    try {
      const res = await ipcRenderer.invoke('pet:set-memory-settings', payload);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 追加记忆条目（过滤非法 role / 空正文；每条截断 4000；空数组 → false）。
   * 安全：不打印正文。
   * @param {Array<{role:'user'|'assistant',content:string}>} items
   * @returns {Promise<boolean>}
   */
  appendMemoryItems: async (items) => {
    if (!Array.isArray(items)) return false;
    const payload = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const role = item.role === 'user' || item.role === 'assistant' ? item.role : null;
      if (!role || typeof item.content !== 'string' || !item.content.trim()) continue;
      payload.push({ role, content: truncateByCodePoints(item.content, 4000) });
    }
    if (payload.length === 0) return false;
    try {
      const res = await ipcRenderer.invoke('pet:append-memory-items', payload);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 按 id 删除单条记忆（id 非空字符串才调用，否则 false）。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  deleteMemoryItem: async (id) => {
    if (typeof id !== 'string' || !id.trim()) return false;
    try {
      const res = await ipcRenderer.invoke('pet:delete-memory-item', id.trim());
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 清空对话历史（保留开关 / 条数上限 / 摘要）。
   * @returns {Promise<boolean>}
   */
  clearMemoryHistory: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:clear-memory-history');
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 保存长期摘要（空字符串 = 清空；仅接受 string）。
   * @param {string} summary
   * @returns {Promise<boolean>}
   */
  setMemorySummary: async (summary) => {
    if (typeof summary !== 'string') return false;
    try {
      const res = await ipcRenderer.invoke(
        'pet:set-memory-summary',
        truncateByCodePoints(summary, 8000)
      );
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 清空全部记忆（历史 + 摘要；保留开关 / 条数上限）。
   * @returns {Promise<boolean>}
   */
  clearAllMemory: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:clear-all-memory');
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  // —— 检查更新 / 系统浏览器外链（C-UPDATE-CHECK@1 / C-EXTERNAL-LINK@1）——

  /**
   * 检查 GitHub 最新 release（永不抛出；三态 update / latest / error）。
   * 仅提示，不下载 / 不安装 / 不写配置。
   * @returns {Promise<{status:'update'|'latest'|'error', currentVersion:string,
   *   latestVersion?:string, releaseUrl:string, error?:string}>}
   */
  checkLatestRelease: async () => {
    const failure = () => ({
      status: 'error',
      currentVersion: '1.1.0',
      releaseUrl: UPDATE_RELEASES_LATEST_URL,
      error: '网络失败'
    });
    try {
      const res = await ipcRenderer.invoke('pet:check-latest-release');
      if (!res || typeof res !== 'object') return failure();
      const status = res.status === 'update' || res.status === 'latest' || res.status === 'error'
        ? res.status
        : 'error';
      const out = {
        status,
        currentVersion: typeof res.currentVersion === 'string' && res.currentVersion
          ? res.currentVersion
          : '1.1.0',
        releaseUrl: UPDATE_RELEASES_LATEST_URL
      };
      if (typeof res.latestVersion === 'string' && res.latestVersion) {
        out.latestVersion = res.latestVersion;
      }
      if (status === 'error') {
        out.error = typeof res.error === 'string' && res.error ? res.error : '网络失败';
      }
      return out;
    } catch (_err) {
      return failure();
    }
  },

  /**
   * 用系统默认浏览器打开白名单链接（仅允许 GitHub 仓库前缀；异常 → false）。
   * 不打开应用内窗口、不改配置。
   * @param {string} url
   * @returns {Promise<boolean>}
   */
  openExternalUrl: async (url) => {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.length > EXTERNAL_URL_MAX_LENGTH
      || !trimmed.startsWith(EXTERNAL_URL_ALLOWED_PREFIX)) {
      return false;
    }
    try {
      const res = await ipcRenderer.invoke('pet:open-external-url', trimmed);
      return res === true;
    } catch (_err) {
      return false;
    }
  },

  /**
   * 读取真实应用版本（失败 / 非字符串 / 空串 → '1.1.0'，绝不抛出）。
   * @returns {Promise<string>}
   */
  getAppVersion: async () => {
    try {
      const version = await ipcRenderer.invoke('pet:get-app-version');
      return typeof version === 'string' && version ? version : '1.1.0';
    } catch (_err) {
      return '1.1.0';
    }
  },

  /**
   * 列出系统字体（失败 / 空列表 → 内置默认列表 + fallback:true，绝不抛出）。
   * @returns {Promise<{fonts:string[], fallback:boolean}>}
   */
  listSystemFonts: async () => {
    const fallback = {
      fonts: ['Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'Arial', 'Segoe UI', 'Consolas', 'Times New Roman'],
      fallback: true
    };
    try {
      const res = await ipcRenderer.invoke('pet:list-system-fonts');
      if (!res || typeof res !== 'object' || !Array.isArray(res.fonts)) return fallback;
      const fonts = res.fonts.filter((name) => typeof name === 'string' && !!name.trim());
      if (fonts.length === 0) return fallback;
      return { fonts, fallback: res.fallback === true };
    } catch (_err) {
      return fallback;
    }
  },

  /**
   * 保存聊天记录（后端弹系统保存对话框并写 UTF-8 文件；不打印正文）。
   * 返回值归一化为 { ok, canceled, path?, error? }，异常 → 通用失败。
   * @param {{content:string, format:'txt'|'json'|'md', defaultFileName:string}} payload
   * @returns {Promise<{ok:boolean, canceled:boolean, path?:string, error?:string}>}
   */
  saveChatExport: async (payload) => {
    const failure = { ok: false, canceled: false, error: '保存聊天记录失败' };
    if (!payload || typeof payload !== 'object') return failure;
    const input = {};
    if (typeof payload.content === 'string') input.content = payload.content;
    if (typeof payload.format === 'string') input.format = payload.format;
    if (typeof payload.defaultFileName === 'string') input.defaultFileName = payload.defaultFileName;
    if (typeof input.content !== 'string' || typeof input.format !== 'string') return failure;
    try {
      const res = await ipcRenderer.invoke('pet:save-chat-export', input);
      if (!res || typeof res !== 'object') return failure;
      const out = { ok: res.ok === true, canceled: res.canceled === true };
      if (typeof res.path === 'string' && res.path) out.path = res.path;
      if (typeof res.error === 'string' && res.error) out.error = res.error;
      if (!out.ok && !out.error) out.error = '保存聊天记录失败';
      return out;
    } catch (_err) {
      return failure;
    }
  },

  /**
   * 打开文字样式窗口（单例：已存在则聚焦）。异常 → false。
   * @returns {Promise<boolean>}
   */
  openTextStyleWindow: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:open-text-style');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 关闭文字样式窗口（幂等）。异常 → false。
   * @returns {Promise<boolean>}
   */
  closeTextStyleWindow: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:close-text-style');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 打开聊天输入条（单例：已存在则聚焦）。异常 → false。
   * @returns {Promise<boolean>}
   */
  openChatInputWindow: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:open-chat-input');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 关闭聊天输入条（幂等）。异常 → false。
   * @returns {Promise<boolean>}
   */
  closeChatInputWindow: async () => {
    try {
      const res = await ipcRenderer.invoke('pet:close-chat-input');
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 发送聊天输入（trim 后为空 / 超过 4000 码点 → false，不发起 IPC；异常 → false）。
   * 安全：不打印正文。
   * @param {string} text
   * @param {string} [requestId] 可选请求 id（缺省由后端生成）
   * @returns {Promise<boolean>}
   */
  sendChatInput: async (text, requestId) => {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return false;
    if (Array.from(trimmed).length > 4000) return false;
    try {
      const res = await ipcRenderer.invoke(
        'pet:send-chat-input',
        trimmed,
        typeof requestId === 'string' ? requestId : undefined
      );
      return !!(res && res.ok === true);
    } catch (_err) {
      return false;
    }
  },

  /**
   * 主窗口回传聊天结果（转发到输入条；输入条不存在时后端静默）。异常吞掉。
   * @param {{requestId:string,ok:boolean,content?:string,error?:string}} payload
   * @returns {Promise<void>}
   */
  reportChatResult: async (payload) => {
    if (!payload || typeof payload !== 'object') return;
    try {
      await ipcRenderer.invoke('pet:report-chat-result', payload);
    } catch (_err) {
      // 静默：转发失败不影响主窗口
    }
  },

  /**
   * 主窗口回传聊天历史（转发到设置页；设置窗口不存在时后端静默）。异常吞掉。
   * @param {Array<{role:'user'|'assistant',content:string}>} messages
   * @returns {Promise<void>}
   */
  reportChatLog: async (messages) => {
    if (!Array.isArray(messages)) return;
    try {
      await ipcRenderer.invoke('pet:report-chat-log', messages);
    } catch (_err) {
      // 静默：转发失败不影响主窗口
    }
  },

  // —— 主进程 -> 渲染进程 事件订阅 ——

  /**
   * 订阅「置顶状态变化」事件（托盘开关或其它来源触发时同步前端状态）。
   * @param {(flag:boolean)=>void} callback
   * @returns {()=>void} 取消订阅函数
   */
  onAlwaysOnTopChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, flag) => callback(toBool(flag));
    ipcRenderer.on('pet:always-on-top-changed', listener);
    return () => ipcRenderer.removeListener('pet:always-on-top-changed', listener);
  },

  /**
   * 订阅「设置命令」事件（经主进程中转，主窗口分派器使用）。
   * @param {(msg:{type:string,payload:any})=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onSettingsCommand: (callback) => {
    if (typeof callback !== 'function') return () => {};
    return subscribeChannel('pet:settings-cmd', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      callback({
        type: typeof msg.type === 'string' ? msg.type : '',
        payload: msg.payload
      });
    });
  },

  /**
   * 订阅 PetState 快照变化（设置窗口据此回显主桌宠实时状态）。
   * @param {(state:object)=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onPetStateChanged: (callback) => subscribeChannel('pet:state-changed', (state) => {
    if (state && typeof state === 'object') callback(state);
  }),

  /**
   * 订阅番茄钟状态变化（每 tick 与每次命令 / 阶段切换）。
   * @param {(state:object)=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onPomodoroChanged: (callback) => subscribeChannel('pet:pomodoro-changed', (state) => {
    if (state && typeof state === 'object') callback(state);
  }),

  /**
   * 订阅番茄钟阶段完成事件（归零时触发；设置窗口据此播放提醒音）。
   * @param {(e:{finishedPhase:string,nextPhase:string,remainingSec:number})=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onPomodoroComplete: (callback) => subscribeChannel('pet:pomodoro-complete', (event) => {
    if (event && typeof event === 'object') callback(event);
  }),

  // —— 聊天事件订阅（C-CHAT-BUS@1）：非对象 / 非法字段忽略，异常不外泄 ——

  /**
   * 订阅「聊天输入」事件（主窗口聊天协调器使用）。
   * @param {(payload:{requestId:string,text:string})=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onChatInput: (callback) => subscribeChannel('pet:chat-input', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (!text) return;
    callback({
      requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
      text
    });
  }),

  /**
   * 订阅「聊天结果」事件（输入条使用）。
   * @param {(payload:{requestId:string,ok:boolean,content?:string,error?:string})=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onChatResult: (callback) => subscribeChannel('pet:chat-result', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    callback(payload);
  }),

  /**
   * 订阅「聊天历史」事件（设置页只读镜像使用）。
   * @param {(payload:{messages:Array<{role:string,content:string}>})=>void} callback
   * @returns {()=>void} 取消订阅
   */
  onChatLog: (callback) => subscribeChannel('pet:chat-log', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    callback(payload);
  })
});