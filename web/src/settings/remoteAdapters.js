/**
 * remoteAdapters.js —— 窗口命令总线远程适配器（设置窗口侧）
 *
 * 契约：C-WINDOW-BUS@2（扩展 @1：新增 5 类设置命令 + PetState 表情/姿势字段）
 *
 * 背景：独立设置窗口不持有 Live2D 运行时（无 modelLoader / rain / effects /
 * instanceStore 实体）。为复用既有 `ui/settingsPanel.js` 与 `ui/*Panel.js` 区块，
 * 本模块把区块对上述运行时的调用「翻译」为：
 *   - 写操作 → `bridge.sendSettingsCommand(type, payload)`（异步 fire-and-forget）
 *   - 读操作 → 读取主窗口上报的 `PetState` 快照（由本模块缓存）
 *
 * 表情/姿势（C-WINDOW-BUS@2.2/2.3）：名称与索引只能由主窗口 Live2D 运行时读取，
 * 因此设置窗口把它们做成「PetState 回显 + 命令下发」的最终一致模型：
 *   - `getExpressionNames/getExpressionIndex` 等只读本地快照；
 *   - `nextExpression/selectExpression` 等同步返回「是否已排队」，真实效果由随后的
 *     PetState 快照回填（可能滞后一个快照周期，属预期）。
 *
 * 设计要点：
 *  1. 无外壳/桥缺失 → 所有方法安全降级（不抛错），符合 R4.3。
 *  2. rain / effects 维护一份「乐观镜像」：写操作先更新镜像再下发命令，避免
 *     rainPanel/effectsPanel 内部 `refresh()` 立即回读时出现 UI 回退闪烁；
 *     PetState 到达后由 `updateState()` 用权威值覆盖镜像（最终一致）。
 *  3. 能力裁剪：C-WINDOW-BUS@1 命令枚举中未提供「外部模型文件夹增删 / 读取导入根」等
 *     命令时，对应区块在此降级（externalModelsDir=false），避免「可点却空操作」。
 */

/** C-RAIN-VISUAL@1 支持的雨量档位枚举（英文值，rainPanel 使用） */
const RAIN_LEVEL_ENUM = ['light', 'moderate', 'heavy', 'thunder'];

/** 中文档位 → 英文枚举（PetState 示例用中文，rainPanel 用英文，二者兼容） */
const RAIN_LEVEL_CN = {
  小雨: 'light',
  中雨: 'moderate',
  大雨: 'heavy',
  雷雨: 'thunder',
  小: 'light',
  中: 'moderate',
  大: 'heavy',
  雷: 'thunder'
};

/** effectsPanel 支持的特效类型枚举（英文值） */
const EFFECT_KIND_ENUM = ['none', 'snow', 'sakura', 'stars', 'notes'];

/**
 * 归一雨量档位：英文枚举直接采用；中文映射为英文；非法值回退 moderate。
 * @param {*} raw
 * @returns {'light'|'moderate'|'heavy'|'thunder'}
 */
function normalizeLevel(raw) {
  if (typeof raw === 'string') {
    if (RAIN_LEVEL_ENUM.indexOf(raw) !== -1) return raw;
    if (RAIN_LEVEL_CN[raw]) return RAIN_LEVEL_CN[raw];
  }
  return 'moderate';
}

/**
 * 归一特效类型：空串视为 none；非法值回退 none。
 * @param {*} raw
 * @returns {string}
 */
function normalizeKind(raw) {
  if (typeof raw === 'string') {
    const v = raw.trim();
    if (!v) return 'none';
    if (EFFECT_KIND_ENUM.indexOf(v) !== -1) return v;
  }
  return 'none';
}

/**
 * 归一雨效配置：兼容 `soundEnabled` 与 `sound` 两种字段命名。
 * @param {*} raw
 * @returns {{enabled:boolean, level:string, soundEnabled:boolean}}
 */
export function normalizeRain(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const sound = typeof o.soundEnabled === 'boolean'
    ? o.soundEnabled
    : (typeof o.sound === 'boolean' ? o.sound : false);
  return { enabled: o.enabled === true, level: normalizeLevel(o.level), soundEnabled: sound };
}

/**
 * 归一氛围特效配置。
 * @param {*} raw
 * @returns {{enabled:boolean, kind:string}}
 */
export function normalizeEffects(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return { enabled: o.enabled === true, kind: normalizeKind(o.kind) };
}

/** 数值归一：有限数取原值，否则回退默认 */
function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 表情/姿势列表上限：与主窗口产出侧（C-WINDOW-BUS@2.2）对齐，
 * 防止异常数据撑爆设置窗口 DOM。
 */
const CYCLE_NAMES_LIMIT = 200;

/**
 * 归一「名称列表 + 当前索引」（C-WINDOW-BUS@2.2 / 2.3）。
 *
 * 规则（与主窗口产出侧一致）：
 *  - `names` 非数组 / 含非字符串 / 空串（含纯空白）→ 过滤；
 *  - `index` 非整数 → 0；`names` 为空 → 0；
 *  - 否则 clamp 到 `[0, names.length - 1]`。
 *
 * @param {*} raw
 * @returns {{names: string[], index: number}}
 */
function normalizeCyclePair(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const names = [];
  if (Array.isArray(o.names)) {
    for (let i = 0; i < o.names.length && names.length < CYCLE_NAMES_LIMIT; i += 1) {
      const name = o.names[i];
      if (typeof name !== 'string') continue;
      if (!name.trim()) continue;
      names.push(name);
    }
  }
  let index = 0;
  if (names.length > 0 && Number.isInteger(o.index)) {
    index = Math.min(Math.max(o.index, 0), names.length - 1);
  }
  return { names, index };
}

/**
 * 归一 PetState 快照（C-WINDOW-BUS@1，含 @2 新增 expressions/poses）。
 * 任何缺失/非法字段均回退为安全默认值；`ready=false`（或快照缺失）时其余字段允许缺省。
 *
 * @param {*} raw 后端缓存的 PetState
 * @returns {object}
 */
export function normalizePetState(raw) {
  const o = raw && typeof raw === 'object' ? raw : null;
  if (!o) {
    return {
      ready: false,
      models: [],
      currentModelUrl: '',
      currentModelName: '',
      currentKind: '',
      alpha: 100,
      scalePercent: 100,
      alwaysOnTop: true,
      interactiveAuto: true,
      penetrateSupported: true,
      instances: [],
      activeInstanceId: null,
      instanceLimit: 6,
      rain: normalizeRain(null),
      effects: normalizeEffects(null),
      expressions: { names: [], index: 0 },
      poses: { names: [], index: 0 },
      importRoot: null,
      externalDirs: [],
      status: ''
    };
  }
  return {
    ready: o.ready !== false,
    models: Array.isArray(o.models) ? o.models.filter((m) => m && typeof m === 'object') : [],
    currentModelUrl: typeof o.currentModelUrl === 'string' ? o.currentModelUrl : '',
    currentModelName: typeof o.currentModelName === 'string' ? o.currentModelName : '',
    currentKind: typeof o.currentKind === 'string' ? o.currentKind : '',
    alpha: numberOr(o.alpha, 100),
    scalePercent: numberOr(o.scalePercent, 100),
    alwaysOnTop: o.alwaysOnTop !== false,
    interactiveAuto: o.interactiveAuto !== false,
    penetrateSupported: o.penetrateSupported !== false,
    instances: Array.isArray(o.instances) ? o.instances.filter((i) => i && typeof i === 'object') : [],
    activeInstanceId: typeof o.activeInstanceId === 'string' ? o.activeInstanceId : null,
    instanceLimit: numberOr(o.instanceLimit, 6),
    rain: normalizeRain(o.rain),
    effects: normalizeEffects(o.effects),
    // 旧主窗口/旧版本不产出这两个字段 → 归一为空列表（控件自动置灰，R8.3/R10.2）
    expressions: normalizeCyclePair(o.expressions),
    poses: normalizeCyclePair(o.poses),
    importRoot: typeof o.importRoot === 'string' ? o.importRoot : null,
    // 外部模型文件夹（主窗口快照 externalDirs；旧版本无该字段 → 空数组）
    externalDirs: Array.isArray(o.externalDirs)
      ? o.externalDirs
        .filter((d) => d && typeof d === 'object' && typeof d.path === 'string' && d.path)
        .map((d) => ({ id: String(d.id || ''), path: String(d.path) }))
      : [],
    status: typeof o.status === 'string' ? o.status : ''
  };
}

/**
 * 创建远程适配器集合。
 *
 * @param {{
 *   bridge?: object,                 // 统一桥（需提供 sendSettingsCommand；缺失即降级）
 *   onStatus?: (msg:string)=>void     // 可选：状态提示回调（转译失败时给出可读信息）
 * }} deps
 * @returns {{
 *   modelLoader: object,             // settingsPanel 的 modelLoader 依赖（远程代理）
 *   bridge: object,                  // settingsPanel 的 bridge 依赖（能力裁剪后的门面）
 *   rain: object,                    // rainPanel 的 rain 依赖（C-RAIN-VISUAL 子集代理）
 *   effects: object,                 // effectsPanel 的 effects 依赖代理
 *   send: (type:string, payload?:object)=>Promise<boolean>,
 *   updateState: (state:object)=>object,
 *   getState: ()=>object
 * }}
 */
export function createRemoteAdapters(deps) {
  const cfg = deps && typeof deps === 'object' ? deps : {};
  const bridge = cfg.bridge || {};
  const onStatus = typeof cfg.onStatus === 'function' ? cfg.onStatus : null;

  /** 最新 PetState（由外部 updateState 驱动） */
  let state = normalizePetState(null);
  /** 雨效 / 特效乐观镜像（写操作先更新，PetState 到达后被覆盖） */
  let rainMirror = normalizeRain(null);
  let effectsMirror = normalizeEffects(null);

  /** 输出状态提示（异常吞掉，不影响主流程） */
  function report(message) {
    if (!onStatus) return;
    try {
      onStatus(message);
    } catch (_) {
      /* 状态提示失败不影响功能 */
    }
  }

  /**
   * 桥是否具备命令下发能力（访问可能抛错的 getter 也按不可用处理）。
   * @returns {boolean}
   */
  function hasBus() {
    try {
      return typeof bridge.sendSettingsCommand === 'function';
    } catch (_) {
      return false;
    }
  }

  /**
   * 下发一条窗口命令；桥缺失或调用失败时返回 false（不抛错）。
   * @param {string} type
   * @param {object} [payload]
   * @returns {Promise<boolean>}
   */
  async function send(type, payload) {
    const commandType = typeof type === 'string' ? type : '';
    if (!commandType) return false;
    if (!hasBus()) {
      console.warn('[remoteAdapters] 当前桥不支持 sendSettingsCommand，命令已忽略:', commandType);
      return false;
    }
    try {
      const body = payload && typeof payload === 'object' ? payload : {};
      await bridge.sendSettingsCommand(commandType, body);
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn('[remoteAdapters] 下发命令失败:', commandType, msg);
      report('操作失败：' + msg);
      return false;
    }
  }

  /**
   * 同步判定「命令是否已排队」并交给 `send()` 异步下发（不等待主窗口执行结果）。
   *
   * 供表情/姿势等交互方法使用：UI 需要同步的 boolean 来决定是否给出提示，
   * 而真实效果由随后的 PetState 快照回填（C-WINDOW-BUS@2.3 最终一致）。
   *
   * @param {string} type
   * @param {object} [payload]
   * @returns {boolean} true 表示已交给桥排队；桥缺失时 false（不抛错）
   */
  function enqueue(type, payload) {
    if (!hasBus()) {
      console.warn('[remoteAdapters] 当前桥不支持 sendSettingsCommand，命令已忽略:', type);
      return false;
    }
    // send() 内部已捕获异常；此处只负责下发，不阻塞调用方
    void send(type, payload);
    return true;
  }

  /**
   * 触发一条命令后等待 PetState 回填（总线是 fire-and-forget，结果经快照最终一致）。
   * 每 120ms 检查一次，超时即返回最后一次检查结果（不阻塞 UI 太久）。
   *
   * @param {() => boolean} predicate 条件
   * @param {number} [timeoutMs] 超时（默认 3000ms）
   * @returns {Promise<boolean>} 条件最终是否成立
   */
  async function waitFor(predicate, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (predicate()) return true;
      } catch (_) { /* 忽略单次检查异常 */ }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    try {
      return !!predicate();
    } catch (_) {
      return false;
    }
  }

  // —— 远程 modelLoader 代理 ——
  // 只读方法读取本模块缓存的 PetState 快照；写方法经总线命令下发给主窗口执行。
  // `ui/settingsPanel.js` 的 createCycleControl（readCycleNames/readCycleIndex/
  // select*/next*）与「重置模型位置」按钮均按此契约调用。
  const modelLoader = {
    /** 缩放：等价主窗口 onScaleChange → set-scale 命令 */
    setScalePercent(percent) {
      const p = Number(percent);
      if (Number.isFinite(p)) send('set-scale', { percent: p });
    },
    /** 表情名称列表：来自最近的 PetState 快照（缺失为 []） */
    getExpressionNames() {
      return state.expressions.names.slice();
    },
    /** 表情当前索引：来自最近的 PetState 快照（缺失为 0） */
    getExpressionIndex() {
      return state.expressions.index;
    },
    /** 切换到下一个表情：同步返回是否已排队（真实结果由 PetState 回填） */
    nextExpression() {
      return enqueue('next-expression', {});
    },
    /** 选择指定表情：index 必须为非负整数，否则不下发并返回 false */
    selectExpression(index) {
      if (!Number.isInteger(index) || index < 0) return false;
      return enqueue('select-expression', { index });
    },
    /** 姿势/动作名称列表：来自最近的 PetState 快照（缺失为 []） */
    getPoseNames() {
      return state.poses.names.slice();
    },
    /** 姿势/动作当前索引：来自最近的 PetState 快照（缺失为 0） */
    getPoseIndex() {
      return state.poses.index;
    },
    /** 切换到下一个姿势/动作：同步返回是否已排队 */
    nextPose() {
      return enqueue('next-pose', {});
    },
    /** 选择指定姿势/动作：index 必须为非负整数，否则不下发并返回 false */
    selectPose(index) {
      if (!Number.isInteger(index) || index < 0) return false;
      return enqueue('select-pose', { index });
    },
    /** 重置模型位置（恢复底部居中，缩放不变）；面板不检查返回值 */
    resetModelPosition() {
      void send('reset-model-position', {});
    }
  };

  // —— 远程 bridge 门面（供 settingsPanel / importRootPanel 使用）——
  // 外部模型文件夹与导入根目录均经窗口总线命令完成（主窗口执行后回填 PetState）；
  // 读取值来自 PetState 快照（importRoot / externalDirs），不在设置窗口本地持久化。
  const bridgeFacade = {
    capabilities: {
      interactive: true,
      alwaysOnTop: true,
      quit: true,
      modelList: true,
      importModel: true,
      deleteModel: true,
      externalModelsDir: true,
      importRoot: true,
      windowBus: true
    },
    /** 读取导入根目录：来自主窗口 PetState 快照（只读） */
    getImportRoot() {
      return Promise.resolve(state.importRoot || null);
    },
    /** 选择导入根目录：交由主窗口弹出目录选择框（pick-import-root 命令） */
    pickImportRoot() {
      return send('pick-import-root', {});
    },
    /** 恢复默认导入位置（clear-import-root 命令；等待快照回填为 null） */
    async clearImportRoot() {
      const ok = await send('clear-import-root', {});
      if (!ok) throw new Error('当前外壳不支持恢复默认模型存放目录');
      const cleared = await waitFor(() => !state.importRoot, 3000);
      if (!cleared) throw new Error('恢复默认模型存放目录失败（配置未变化）');
      return null;
    },
    /** 读取全部外部模型文件夹：来自 PetState.externalDirs */
    getExternalModelsDirs() {
      return Promise.resolve(state.externalDirs.slice());
    },
    /** 选择外部模型文件夹（追加）：主窗口弹框后回填 externalDirs，本窗口等快照更新 */
    async pickExternalModelsDir() {
      const before = state.externalDirs.map((d) => d.path).join('\n');
      const ok = await send('pick-external-model-dir', {});
      if (!ok) return null;
      const changed = await waitFor(
        () => state.externalDirs.map((d) => d.path).join('\n') !== before,
        3000
      );
      // 用户取消（无变化）时也返回当前列表，UI 刷新后提示「未添加」即可
      return changed ? state.externalDirs.slice() : null;
    },
    /** 删除指定外部模型文件夹（id 或路径），等待快照移除该条目 */
    async removeExternalModelsDir(idOrPath) {
      const target = typeof idOrPath === 'string' ? idOrPath.trim() : '';
      if (!target) return state.externalDirs.slice();
      const ok = await send('remove-external-model-dir', { idOrPath: target });
      if (!ok) return state.externalDirs.slice();
      await waitFor(() => !state.externalDirs.some((d) => d.id === target || d.path === target), 3000);
      return state.externalDirs.slice();
    },
    /** 清空全部外部模型文件夹 */
    async clearExternalModelsDirs() {
      const ok = await send('clear-external-model-dirs', {});
      if (!ok) return false;
      return waitFor(() => state.externalDirs.length === 0, 3000);
    },
    /** 置顶：兼容 settingsPanel 的 bridge 回退路径 */
    setAlwaysOnTop(value) {
      return send('set-always-on-top', { value: !!value });
    },
    /** 退出：经总线命令让主窗口退出应用 */
    quit() {
      return send('quit', {});
    }
  };

  // —— 远程 rain 代理（C-RAIN-VISUAL@1 子集）——
  const rain = {
    getRainConfig() {
      return { ...rainMirror };
    },
    setRainEnabled(enabled) {
      const v = !!enabled;
      rainMirror = { ...rainMirror, enabled: v };
      return send('set-rain', { patch: { enabled: v } });
    },
    setRainLevel(level) {
      const l = normalizeLevel(level);
      rainMirror = { ...rainMirror, level: l };
      return send('set-rain', { patch: { level: l } });
    },
    setRainSoundEnabled(enabled) {
      const v = !!enabled;
      rainMirror = { ...rainMirror, soundEnabled: v };
      return send('set-rain', { patch: { soundEnabled: v } });
    }
  };

  // —— 远程 effects 代理 ——
  const effects = {
    getEffectsConfig() {
      return { ...effectsMirror };
    },
    setEffectsEnabled(enabled) {
      const v = !!enabled;
      effectsMirror = { ...effectsMirror, enabled: v };
      return send('set-effects', { patch: { enabled: v } });
    },
    setEffectKind(kind) {
      const k = normalizeKind(kind);
      effectsMirror = { ...effectsMirror, kind: k };
      return send('set-effects', { patch: { kind: k } });
    }
  };

  /**
   * 用最新 PetState 覆盖本地缓存与 rain/effects 镜像。
   *
   * `expressions` / `poses` 由 `normalizePetState` 一并归一（过滤非法名称、
   * clamp 索引、缺失回退 `{names:[],index:0}`），随后 `getExpressionNames()`
   * / `getPoseNames()` 立即读到新值。
   *
   * @param {*} next
   * @returns {object} 归一后的 PetState
   */
  function updateState(next) {
    state = normalizePetState(next);
    rainMirror = { ...state.rain };
    effectsMirror = { ...state.effects };
    return state;
  }

  return {
    modelLoader,
    bridge: bridgeFacade,
    rain,
    effects,
    send,
    updateState,
    getState() {
      return state;
    }
  };
}

export default createRemoteAdapters;