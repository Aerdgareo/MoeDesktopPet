/**
 * main.js —— 桌宠 Web 渲染前端入口（Electron / Tauri 共用）
 *
 * 编排：PIXI.Application（全屏透明）→ 模型加载 → 齿轮入口（打开独立设置窗口）
 *       → 交互（视线/拖拽/点击/穿透）→ 外壳桥。
 *
 * 本版本新增设置窗口接线（提供契约 C-WINDOW-BUS@2 的主窗口侧；@1 的 16 类命令不变，新增 5 类共 21 类）：
 *  - **齿轮入口**：主窗口只保留一个齿轮 FAB，点击 → `bridge.openSettingsWindow()`（单例窗口由外壳保证）；
 *    它同时是交互层 `isPointerOverUI` 的**最小命中源**（悬停齿轮时窗口可点，其余区域穿透）。
 *  - **命令分派器**：订阅 `bridge.onSettingsCommand`，把设置窗口经后端中转发来的命令
 *    （`set-scale` / `set-alpha` / `switch-model` / `add-instance` / `set-rain` / ... 共 21 类，
 *     含 `reset-model-position` / `next-expression` / `select-expression` / `next-pose` / `select-pose`）
 *    映射到既有流程函数（`switchTo` / `addInstanceFlow` / `applyRainPatch` / `applyEffectsPatch` / ...）。
 *  - **PetState 上报器**：按契约组装快照（变化即报 + 启动即报 + 2s 兜底），上报后端缓存后
 *    由外壳推给设置窗口回显。
 *  - **不再内嵌设置面板**：`ui/settingsPanel.js` 的 `createSettingsPanel` 及其全部 `panel.*` 调用已移除
 *    （面板改在独立设置窗口中复用），既有模型加载/交互/雨效/特效/实例流程保持不变。
 *
 * 本版本新增应用接线（提供契约 C-APP-SHELL@1）：
 *  1. 多模型实例：启动恢复（`app/instances.js`）→ 失败/为空回退单模型；切换=替换活动实例、
 *     「以新实例显示」= 新增实例；移除/选中/拖拽位置回写。
 *  2. 全屏雨效：启动读取 `pet.rain.*` 缓存 → 配置并初始化 `effects/rain.js`；设置命令变更即持久化；
 *     resize 同步、退出清理。
 *  3. 氛围特效（下雪 / 樱花 / 群星 / 音符）：启动读取 `pet.effects.v1` → 初始化
 *     `effects/effects.js` → 应用；设置命令变更即持久化；resize / 退出同步；
 *     与全屏雨效**互斥**（同一时刻只生效一种氛围特效，特效优先）。
 *  4. 导入根目录：读/刷新均经 `bridge.getImportRoot()`（数据真源在后端 config.json，**不写 localStorage**）。
 *
 * 降级原则（N2/N4）：任一新增模块缺失或初始化失败时，仅关闭该能力并 `console.warn`，
 * 既有「单模型 + 模型列表/切换/外部模型/穿透」行为必须保持不变。
 */

import { bridge } from './bridge.js';
import * as modelLoader from './live2d/modelLoader.js';
import { createPetInteraction } from './interaction/petInteraction.js';
import { createBubbleLayer } from './chat/bubble.js';
import { createChatController } from './chat/chatController.js';
import {
  CHAT_EXPORT_FORMATS,
  normalizeExportMessages,
  buildChatExportContent,
  sanitizeExportText
} from './chat/chatExport.js';
import { createStartupHint } from './ui/startupHint.js';
import { createPetContextMenu } from './ui/contextMenu.js';
import {
  initI18n,
  onLanguageChange,
  applyI18n as applyI18nDom,
  getBubblePrefix,
  getLang,
  t
} from './i18n/index.js';
// 主窗体消息资源（startupHint.* / main.*）：必须在 initI18n/applyI18n 之前注册
import './i18n.main.js';

import { createInstanceStore } from './app/instances.js';
import { installGlobalErrorLogger } from './ui/errorLog.js';

// 全局前端异常落盘（C-FRONTEND-LOG@1）：主窗捕获不到壳层崩溃，但能留下 JS 异常线索
installGlobalErrorLogger(bridge, 'main');

/** localStorage 键名（实例键由 app/instances.js 独占，此处不得读写） */
const LS = {
  modelUrl: 'pet.modelUrl',
  alpha: 'pet.alpha',
  scale: 'pet.scalePercent',
  alwaysOnTop: 'pet.alwaysOnTop',
  // 雨效配置：计划 2.3.4 规定的三个独立键（T14 验收读取）
  rainEnabled: 'pet.rain.enabled',
  rainLevel: 'pet.rain.level',
  rainSound: 'pet.rain.sound',
  // 雨效配置：聚合对象键（兼容以该键持久化的实现，读写与上面三个键保持同值）
  rainV1: 'pet.rain.v1',
  // 氛围特效配置（下雪 / 樱花 / 群星 / 音符）：{enabled, kind}
  effectsV1: 'pet.effects.v1'
};

/** 实例数量上限（R3-1 / R3-8，与 modelLoader MAX_INSTANCES 一致） */
const INSTANCE_LIMIT = 6;

/** 齿轮入口（打开独立设置窗口）的元素 id：交互层据此做 UI 命中判定 */
const SETTINGS_FAB_ID = 'pet-settings-fab';

/** PetState 上报节流（ms）：「变化即报」的合并窗口，避免连续拖动滑条时刷爆 IPC */
const PET_STATE_THROTTLE_MS = 120;

/** PetState 兜底上报周期（ms）：契约建议每 2s 一次完整快照 */
const PET_STATE_FALLBACK_MS = 2000;

/** 雨量档位 → 中文标签（PetState.rain.level 按 C-WINDOW-BUS@1 示例用中文；levelId 保留枚举） */
const RAIN_LEVEL_LABELS = Object.freeze({
  light: '小雨',
  moderate: '中雨',
  heavy: '大雨',
  thunder: '雷雨'
});

/**
 * 主窗口运行时可上报状态（PetState 的本地真源）。
 *
 * 说明：`applyInteractiveMode()` / 齿轮入口等模块级函数无法访问 `start()` 闭包，
 * 故把「可被跨作用域读写的运行时状态」集中在此对象；`start()` 负责初始化。
 */
const petRuntime = {
  /** 主窗口运行时是否就绪（模型/交互层已完成初始化） */
  ready: false,
  /** 透明度（0..1，与 modelLoader.setAlpha 同口径） */
  alpha: 1,
  /** 缩放百分比（10..300） */
  scalePercent: 100,
  /** 是否置顶 */
  alwaysOnTop: true,
  /** 交互（穿透）模式：true = 悬停自动穿透 */
  interactiveAuto: true,
  /** 最近一次状态/提示文本（上报给设置窗口显示） */
  status: ''
};

/** 齿轮 FAB 元素（由 `ensureSettingsFab()` 创建；交互层命中判定读取） */
let settingsFab = null;

/**
 * 启动使用提示实例（R3，由 `start()` 在模型就绪后创建）。
 * `hitTest` 纳入交互层的窗口内 UI 命中，保证穿透态下提示卡片可点击。
 * @type {{hitTest?:(x:number,y:number)=>boolean}|null}
 */
let startupHint = null;

/**
 * 模块级 PetState 变化通知钩子：由 `start()` 注入（上报器位于其闭包内）。
 * 未注入时为空操作，便于模块级流程函数（`switchTo` / `applyInteractiveMode`）触发上报。
 * @type {(immediate?:boolean)=>void}
 */
let notifyPetStateChanged = () => {};

/**
 * 更新「最近一次状态/提示文本」（同时作为 PetState.status 上报）。
 * @param {string} text
 */
function setPetStatus(text) {
  petRuntime.status = typeof text === 'string' ? text : String(text || '');
}

/** 雨效档位枚举（与 rain.js 的 RainLevel 一致） */
const RAIN_LEVELS = ['light', 'moderate', 'heavy', 'thunder'];

/** 雨效默认配置（决策 D5：默认关闭、小雨、音效开） */
const RAIN_DEFAULT = Object.freeze({ enabled: false, level: 'light', soundEnabled: true });

/** 雨效运行态降级值（模块不可用时的只读快照） */
const RAIN_STATE_DEFAULT = Object.freeze({
  running: false,
  particleCount: 0,
  level: 'light',
  audioPlaying: false,
  audioBlocked: false,
  reducedMotion: false
});

/** 氛围特效类型枚举（与 effects/effects.js 的 EffectKind 一致） */
const EFFECTS_KINDS = ['none', 'snow', 'sakura', 'stars', 'notes'];

/** 氛围特效默认配置（默认关闭、无类型） */
const EFFECTS_DEFAULT = Object.freeze({ enabled: false, kind: 'none' });

/** 氛围特效运行态降级值（模块不可用时的只读快照） */
const EFFECTS_STATE_DEFAULT = Object.freeze({
  enabled: false,
  kind: 'none',
  running: false,
  itemCount: 0
});

/** 内置演示模型（官方向 pixi-live2d-display 测试资源，需联网）：
 *  - shizuku：Cubism 2.1（.model.json / .moc / .mtn / .exp.json）
 *  - haru   ：Cubism 4  （.model3.json / .moc3）
 *  两者分别覆盖「2 代 / 4 代自动识别」两条路径。
 */
const DEMO_MODELS = [
  {
    id: 'shizuku',
    name: 'Shizuku（Cubism 2.1 演示）',
    url: 'https://cdn.jsdelivr.net/gh/guansss/pixi-live2d-display@v0.4.0/test/assets/shizuku/shizuku.model.json',
    type: 'Cubism2'
  },
  {
    id: 'haru',
    name: 'Haru（Cubism 4 演示）',
    url: 'https://cdn.jsdelivr.net/gh/guansss/pixi-live2d-display@v0.4.0/test/assets/haru/haru_greeter_t03.model3.json',
    type: 'Cubism4'
  }
];

/**
 * 实例状态变化通知钩子：由 `start()` 注入（原「刷新实例面板」的职责，
 * 内嵌面板退役后改为触发 PetState 上报）。
 * 原因：`switchTo()` 等模块级函数无法访问 `start()` 的闭包（instanceStore），
 *       通过该钩子把「实例变化 → 状态上报」的能力上提到模块级；未注入时为空操作。
 */
let refreshInstancePanel = () => {};

/**
 * 实例持久化钩子：由 `start()` 注入（`instanceStore` 位于其闭包内）。
 * 原因：切换模型后实例 rawUrl 已变更，必须立即落盘 —— 仅靠拖拽节流/退出前落盘不足以
 *       保证「切换即持久化」（R3-3：否则异常退出会按旧 rawUrl 恢复旧模型）。未注入时为空操作。
 */
let persistInstancesNow = () => {};

/**
 * 选出「切换模型」要写进实例 rawUrl 的原始路径（可持久化）。
 *
 * 取值口径与 `addFromCatalog` 同源（`meta.rawUrl || url`），并按可靠性依次回退：
 *   1) 清单条目自带 rawUrl；
 *   2) 按入参 url / 已解析 url 在当前模型清单中反查；
 *   3) 入参 url 本身（内置模型即相对路径）。
 * asset:// / blob: / data: 属外壳临时地址，重启后不可用 → 跳过；全部不可用则返回 undefined
 * （调用方不传 rawUrl，由 modelLoader 保留旧值并告警）。
 *
 * @param {string} url 切换目标（原始或已解析）
 * @param {object|null} modelMeta 清单条目（可能为空）
 * @param {string} [resolvedUrl] resolveModelUrl 后的可加载 URL（用于反查清单）
 * @returns {string|undefined}
 */
function pickSwitchRawUrl(url, modelMeta, resolvedUrl) {
  /** @type {Array<unknown>} */
  const candidates = [];
  if (modelMeta && typeof modelMeta === 'object') candidates.push(modelMeta.rawUrl);
  try {
    const list = (window.petApp && typeof window.petApp.getModels === 'function')
      ? window.petApp.getModels()
      : [];
    const hit = (Array.isArray(list) ? list : []).find((m) => m && (
      m.url === url || m.rawUrl === url ||
      (resolvedUrl && (m.url === resolvedUrl || m.rawUrl === resolvedUrl))
    ));
    if (hit) candidates.push(hit.rawUrl);
  } catch (err) {
    console.warn('[main] 反查模型原始路径失败（忽略）:', err);
  }
  candidates.push(url);

  for (const cand of candidates) {
    const raw = (typeof cand === 'string') ? cand.trim() : '';
    if (!raw) continue;
    // 外壳临时地址与会话内地址不可作为重启后的恢复路径
    if (/^(asset:|blob:|data:)/i.test(raw)) continue;
    return raw;
  }
  return undefined;
}

// ---------------- 工具 ----------------

function readStoredNumber(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    const value = raw == null ? NaN : Number(raw);
    return Number.isFinite(value) ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

function storeNumber(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (_) { /* 忽略隐私模式等异常 */ }
}

/** 读取原始字符串键；缺失/空串/访问异常 → null */
function readStoredRaw(key) {
  try {
    const raw = localStorage.getItem(key);
    return typeof raw === 'string' && raw ? raw : null;
  } catch (_) {
    return null;
  }
}

/**
 * 读取雨效配置（容错，非法值回落默认）。
 *
 * 读取顺序：
 *  1. 先读计划 2.3.4 的三个独立键（`pet.rain.enabled/level/sound`）—— T14 验收读取的口径；
 *  2. 任一字段缺失时，再用聚合对象 `pet.rain.v1`（{enabled,level,soundEnabled}）补齐；
 *  3. 仍缺失 → 默认值（关闭 / light / 音效开）。
 *
 * @returns {{enabled:boolean, level:string, soundEnabled:boolean}}
 */
function readRainConfig() {
  const cfg = { ...RAIN_DEFAULT };

  const enabledKey = readStoredRaw(LS.rainEnabled);
  const levelKey = readStoredRaw(LS.rainLevel);
  const soundKey = readStoredRaw(LS.rainSound);

  if (enabledKey !== null) cfg.enabled = enabledKey === '1' || enabledKey === 'true';
  if (levelKey !== null && RAIN_LEVELS.includes(levelKey)) cfg.level = levelKey;
  if (soundKey !== null) cfg.soundEnabled = soundKey === '1' || soundKey === 'true';

  if (enabledKey === null || levelKey === null || soundKey === null) {
    const text = readStoredRaw(LS.rainV1);
    if (text) {
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object') {
          if (enabledKey === null && typeof obj.enabled === 'boolean') cfg.enabled = obj.enabled;
          if (levelKey === null && RAIN_LEVELS.includes(obj.level)) cfg.level = obj.level;
          if (soundKey === null && typeof obj.soundEnabled === 'boolean') cfg.soundEnabled = obj.soundEnabled;
        }
      } catch (err) {
        console.warn('[main] 雨效配置 pet.rain.v1 解析失败，使用默认值:', err);
      }
    }
  }

  return cfg;
}

/**
 * 持久化雨效配置：三个独立键 + 聚合对象键同时写入**同一值**，避免两处来源不一致。
 * 所有写入包 try/catch：隐私模式/配额满时静默降级为「本次不持久化」。
 * @param {{enabled:boolean, level:string, soundEnabled:boolean}} cfg
 */
function persistRainConfig(cfg) {
  const safe = cfg || RAIN_DEFAULT;
  try {
    localStorage.setItem(LS.rainEnabled, safe.enabled ? '1' : '0');
    localStorage.setItem(LS.rainLevel, safe.level);
    localStorage.setItem(LS.rainSound, safe.soundEnabled ? '1' : '0');
  } catch (err) {
    console.warn('[main] 写入雨效配置失败（本次不持久化）:', err);
  }
  try {
    localStorage.setItem(LS.rainV1, JSON.stringify({
      enabled: !!safe.enabled,
      level: safe.level,
      soundEnabled: !!safe.soundEnabled
    }));
  } catch (_) {
    /* 忽略：已有独立键落盘，聚合键失败不影响恢复 */
  }
}

/**
 * 归一化雨效配置（合并 patch + 逐字段校验）。
 * @param {{enabled?:boolean, level?:string, soundEnabled?:boolean}} base
 * @param {object} [patch]
 * @returns {{enabled:boolean, level:string, soundEnabled:boolean}}
 */
function normalizeRainConfig(base, patch) {
  const merged = { ...RAIN_DEFAULT, ...(base || {}), ...(patch || {}) };
  return {
    enabled: !!merged.enabled,
    level: RAIN_LEVELS.includes(merged.level) ? merged.level : RAIN_DEFAULT.level,
    soundEnabled: merged.soundEnabled !== false
  };
}

/**
 * 动态加载雨效模块。
 *
 * 用动态 import 而非静态 import：`effects/rain.js` 由并行任务产出，
 * 静态 import 一旦文件缺失会让整个 main.js 模块解析失败（应用直接白屏）。
 * 跳过该模块只应导致「无雨效」，不得影响既有功能（计划 2.3.7 降级要求）。
 *
 * @returns {Promise<object|null>} 模块命名空间；不可用 → null
 */
async function loadRainModule() {
  try {
    const mod = await import('./effects/rain.js');
    if (!mod || typeof mod.initRain !== 'function') {
      console.warn('[main] 雨效模块缺少 initRain，按不可用降级');
      return null;
    }
    return mod;
  } catch (err) {
    console.warn('[main] 雨效模块加载失败，已降级为无雨效（不影响既有多模型/交互）:', err);
    return null;
  }
}

/**
 * 归一化氛围特效配置（合并 patch + 逐字段校验）。
 * @param {{enabled?:boolean, kind?:string}} [base]
 * @param {{enabled?:boolean, kind?:string}} [patch]
 * @returns {{enabled:boolean, kind:string}}
 */
function normalizeEffectsConfig(base, patch) {
  const merged = { ...EFFECTS_DEFAULT, ...(base || {}), ...(patch || {}) };
  return {
    enabled: !!merged.enabled,
    kind: EFFECTS_KINDS.includes(merged.kind) ? merged.kind : EFFECTS_DEFAULT.kind
  };
}

/**
 * 读取氛围特效配置（容错：缺失 / JSON 损坏 / 字段非法 → 回落默认值）。
 * @returns {{enabled:boolean, kind:string}}
 */
function readEffectsConfig() {
  const text = readStoredRaw(LS.effectsV1);
  if (!text) return { ...EFFECTS_DEFAULT };
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') return normalizeEffectsConfig(obj);
    console.warn('[main] 氛围特效配置 pet.effects.v1 不是对象，使用默认值');
  } catch (err) {
    console.warn('[main] 氛围特效配置 pet.effects.v1 解析失败，使用默认值:', err);
  }
  return { ...EFFECTS_DEFAULT };
}

/**
 * 持久化氛围特效配置（`pet.effects.v1`）。写入失败（隐私模式 / 配额满）静默降级。
 * @param {{enabled:boolean, kind:string}} cfg
 */
function persistEffectsConfig(cfg) {
  const safe = normalizeEffectsConfig(cfg);
  try {
    localStorage.setItem(LS.effectsV1, JSON.stringify(safe));
  } catch (err) {
    console.warn('[main] 写入氛围特效配置失败（本次不持久化）:', err);
  }
}

/**
 * 动态加载氛围特效模块（失败 → null，仅关闭该能力）。
 * @returns {Promise<object|null>} 模块命名空间；不可用 → null
 */
async function loadEffectsModule() {
  try {
    const mod = await import('./effects/effects.js');
    if (!mod || typeof mod.initEffects !== 'function') {
      console.warn('[main] 氛围特效模块缺少 initEffects，按不可用降级');
      return null;
    }
    return mod;
  } catch (err) {
    console.warn('[main] 氛围特效模块加载失败，已降级为无特效（不影响既有功能）:', err);
    return null;
  }
}

/**
 * 解析模型 URL（跨外壳统一）：
 *  - 已是完整地址（http(s)/file/data/blob/petmodels/asset）→ 原样返回；
 *  - 绝对磁盘路径（Windows 盘符 / UNC）：经外壳 asset 协议转换为可加载 URL
 *    （Tauri：convertFileSrc→asset://；Electron / 浏览器：原样返回）；
 *  - 相对路径：有协议基址（Electron：'petmodels://local/'）则拼接；
 *    否则退回 document.baseURI（Tauri 内置 models / 浏览器直开，保持本地可预览）。
 */
function resolveModelUrl(url) {
  if (!url) return '';
  // 已是完整 URL（含协议）→ 原样返回
  if (/^(https?:|file:|data:|petmodels:|asset:|blob:|tauri:)/i.test(url)) return url;
  // 绝对磁盘路径 → 外壳可加载 URL（Tauri asset 协议；其它外壳原样返回）
  if (/^[a-zA-Z]:[\\/]/.test(url) || /^\\\\/.test(url)) {
    return bridge.toAssetUrl ? bridge.toAssetUrl(url) : url;
  }
  // 相对路径：优先协议基址拼接，否则退回相对 baseURI
  const base = bridge.modelsBaseUrl;
  const rel = String(url).replace(/^\.?\//, '');
  if (base) return base + rel;
  try { return new URL(url, document.baseURI).href; } catch (_) { return url; }
}

function guessModelType(url) {
  if (/\.model3\.json(\?|$)/i.test(url)) return 'Cubism4';
  // Cubism2：`xxx.model.json` 或标准裸名 `model.json`
  if (/\.model\.json(\?|$)/i.test(url) || /(^|\/)model\.json(\?|$)/i.test(url)) return 'Cubism2';
  return 'Model';
}

/**
 * 归一化模型清单。
 * 同时保留 `rawUrl`（外壳返回的**原始** url：内置为相对路径、导入/外部为绝对磁盘路径），
 * 供「删除模型」时向 Rust 传递可解析的磁盘路径 —— 因为 `url` 会被 resolveModelUrl
 * 转成 asset:// 协议地址，Rust 无法据此定位目录。
 */
function normalizeList(list, source) {
  return (Array.isArray(list) ? list : [])
    .map((raw) => {
      const m = typeof raw === 'string' ? { url: raw } : (raw || {});
      const rawUrl = m.url ? String(m.url) : '';
      const url = resolveModelUrl(m.url);
      if (!url) return null;
      return {
        id: m.id || url,
        name: m.name || m.id || url,
        url,
        rawUrl,
        type: m.type || guessModelType(url),
        source: m.source || source
      };
    })
    .filter(Boolean);
}

let toastTimer = 0;
function showToast(text, ms = 2600) {
  const node = document.getElementById('pet-toast');
  if (!node) { console.info('[pet]', text); return; }
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), ms);
}

// ---------------- 聊天记录导出（R9 / C-CHAT-EXPORT@1） ----------------
//
// 内容构建/脱敏/上限归一由 chat/chatExport.js 提供（纯函数，可单测）；
// 本处只负责：广播通道（主窗 → 文字样式窗）与本窗 toast 回显。

/** 导出结果广播通道：主窗 → 文字样式窗（同源窗口共享；失败不影响导出本身） */
const CHAT_EXPORT_RESULT_CHANNEL = 'moe:chat-export-result';

/**
 * 广播导出结果给文字样式窗（BroadcastChannel 不可用 / 无接收者时静默）。
 * 载荷不包含聊天正文，只含结果元数据（ok/canceled/path/error/empty）。
 * @param {{requestId?:string, ok?:boolean, canceled?:boolean, path?:string, error?:string, empty?:boolean}} payload
 */
function broadcastChatExportResult(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  if (typeof BroadcastChannel !== 'function') return;
  let channel = null;
  try {
    channel = new BroadcastChannel(CHAT_EXPORT_RESULT_CHANNEL);
    channel.postMessage({
      requestId: typeof body.requestId === 'string' ? body.requestId : '',
      ok: body.ok === true,
      canceled: body.canceled === true,
      empty: body.empty === true,
      path: typeof body.path === 'string' ? body.path : '',
      error: typeof body.error === 'string' ? body.error : ''
    });
  } catch (_) {
    /* 广播失败不影响导出（主窗仍以 toast 回显结果） */
  } finally {
    if (channel) {
      try { channel.close(); } catch (_) { /* 忽略 */ }
    }
  }
}

// ---------------- 齿轮入口（打开独立设置窗口） ----------------

/**
 * 把模型/运行时的 Cubism 版本标识归一为 PetState 的 `cubism2|cubism4|''`。
 * 输入兼容清单里的 `Cubism2` / `Cubism4` / `Model` 与 modelLoader 的 `Cubism 2.1` / `Cubism 4` / `未知`。
 * @param {*} raw
 * @returns {'cubism2'|'cubism4'|''}
 */
function normalizePetKind(raw) {
  const s = String(raw == null ? '' : raw).toLowerCase();
  if (/cubism\s*4|model3/.test(s)) return 'cubism4';
  if (/cubism\s*2|model\.json/.test(s)) return 'cubism2';
  return '';
}

/**
 * 确保齿轮 FAB 已挂载到主窗口（透明层右下角）。
 *
 * 设计：主窗口不再内嵌设置面板（C-SETTINGS-PANEL@2 的浮层已退役），只保留这一个入口按钮。
 * 样式内联（不依赖 settingsPanel 注入的样式），避免为「一个按钮」引入 ui 模块依赖。
 *
 * @returns {HTMLButtonElement|null} 不可用（非 DOM 环境）→ null
 */
function ensureSettingsFab() {
  if (settingsFab && settingsFab.isConnected) return settingsFab;
  if (typeof document === 'undefined' || !document.body) return null;

  let fab = document.getElementById(SETTINGS_FAB_ID);
  if (!fab) {
    fab = document.createElement('button');
    fab.id = SETTINGS_FAB_ID;
    fab.type = 'button';
    fab.title = t('main.settings.tooltip', undefined, '打开设置窗口');
    fab.setAttribute('aria-label', fab.title);
    fab.textContent = '⚙';
    fab.style.cssText = [
      'position: fixed',
      'right: 16px',
      'bottom: 16px',
      'width: 36px',
      'height: 36px',
      'padding: 0',
      'display: flex',
      'align-items: center',
      'justify-content: center',
      'border-radius: 50%',
      'border: 1px solid rgba(255, 255, 255, 0.18)',
      'background: rgba(18, 20, 28, 0.72)',
      'color: #e8e8f0',
      'font-size: 18px',
      'line-height: 1',
      'cursor: pointer',
      'z-index: 10001',
      'backdrop-filter: blur(8px)',
      '-webkit-backdrop-filter: blur(8px)'
    ].join(';');
    fab.addEventListener('mouseenter', () => { fab.style.background = 'rgba(91, 157, 255, 0.3)'; });
    fab.addEventListener('mouseleave', () => { fab.style.background = 'rgba(18, 20, 28, 0.72)'; });
    fab.addEventListener('click', (ev) => {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      // 齿轮点击只做一件事：让外壳创建/聚焦独立设置窗口（单例由外壳保证）
      if (typeof bridge.openSettingsWindow !== 'function') {
        showToast('当前环境不支持打开设置窗口');
        return;
      }
      Promise.resolve(bridge.openSettingsWindow())
        .then((ok) => {
          if (!ok) showToast('当前环境不支持打开设置窗口');
        })
        .catch((err) => {
          const msg = err && err.message ? err.message : String(err);
          console.warn('[main] 打开设置窗口失败:', msg);
          showToast('打开设置窗口失败：' + msg);
        });
    });
    document.body.appendChild(fab);
  }
  settingsFab = fab;
  return fab;
}

/**
 * 显示 / 隐藏齿轮 FAB（T7D：默认隐藏，仅 `ui.showSettingsFab === true` 时显示）。
 *
 * 隐藏只做隐藏（hidden + display:none），不销毁节点：交互层 `isPointerOverSettingsFab`
 * 对隐藏节点返回 false，模型本体命中不受影响，主窗不会因此完全不可交互。
 * @param {boolean} visible
 */
function setSettingsFabVisible(visible) {
  const show = visible === true;
  if (!show) {
    const fab = settingsFab
      || (typeof document !== 'undefined' ? document.getElementById(SETTINGS_FAB_ID) : null);
    if (fab) {
      fab.hidden = true;
      fab.style.display = 'none';
    }
    return;
  }
  const fab = ensureSettingsFab();
  if (fab) {
    fab.hidden = false;
    fab.style.display = 'flex';
  }
}

/**
 * 交互层 UI 命中判定：光标是否落在齿轮 FAB 或启动使用提示卡片上。
 *
 * 退役内嵌面板后，主窗口可点 UI 为齿轮与（显示期间的）启动提示；
 * 其余区域由交互层按「是否命中模型」决定穿透。
 * @param {number} x 窗口内 CSS 像素
 * @param {number} y 窗口内 CSS 像素
 * @returns {boolean}
 */
function isPointerOverSettingsFab(x, y) {
  const fab = settingsFab;
  if (fab && fab.isConnected && !fab.hidden) {
    let fabRect = null;
    try {
      fabRect = fab.getBoundingClientRect();
    } catch (_) {
      fabRect = null;
    }
    if (fabRect && (fabRect.width !== 0 || fabRect.height !== 0)
      && x >= fabRect.left && x <= fabRect.right && y >= fabRect.top && y <= fabRect.bottom) {
      return true;
    }
  }

  // 启动提示可见时，其卡片矩形同样属于「窗口内 UI」（R3：复选框/关闭按钮需可点击）
  if (startupHint && typeof startupHint.hitTest === 'function') {
    try {
      if (startupHint.hitTest(x, y)) return true;
    } catch (_) {
      /* 命中判定异常不影响其它区域 */
    }
  }
  return false;
}

// ---------------- 模型清单 ----------------

async function loadCatalog() {
  // 汇总去重（按 url）：外壳清单 ＋ 本地 models.json ＋ 内置演示模型。
  // 说明：Tauri 外壳只扫描「外部模型目录」，内置模型仍来自本地 models/models.json，
  //       故此处采用「合并去重」而非「外壳优先覆盖」，确保内置与外部模型都进入列表；
  //       对 Electron（外壳已返回内置+外部完整清单）而言，合并结果与原来等价。
  const merged = [];
  const seen = new Set();
  const collect = (list, source) => {
    for (const m of normalizeList(list, source)) {
      if (seen.has(m.url)) continue;
      seen.add(m.url);
      merged.push(m);
    }
  };

  // 1) 外壳提供的清单（仅当外壳确实提供该能力时才调用，避免"启用却空操作"与误导）
  if (bridge.capabilities.modelList) {
    try {
      const fromShell = await bridge.getModelList();
      collect(fromShell, 'shell');
    } catch (err) {
      console.warn('[main] 读取外壳模型清单失败:', err);
    }
  } else {
    console.debug('[main] 外壳未提供模型清单能力，跳过（回退 models.json / 内置演示模型）');
  }

  // 2) 本地 models/models.json（用户可自行编辑）
  //    经外部模型协议基址读取（Electron：petmodels://local/models/models.json），
  //    无协议时退回相对路径（Tauri / 浏览器直开）。
  try {
    const manifestUrl = bridge.modelsBaseUrl
      ? (bridge.modelsBaseUrl + 'models/models.json')
      : 'models/models.json';
    const res = await fetch(manifestUrl, { cache: 'no-store' });
    if (res.ok) {
      const json = await res.json();
      const list = Array.isArray(json) ? json : (json && json.models) || [];
      collect(list, 'local');
    }
  } catch (err) {
    console.warn('[main] 读取 models/models.json 失败（将退回内置演示模型）:', err);
  }

  // 3) 内置演示模型（兜底，保证列表非空）
  if (merged.length === 0) collect(DEMO_MODELS, 'demo');

  return merged;
}

/**
 * 选出「单模型回退」要加载的目标（仅当多实例恢复为空时使用）。
 * 优先级与既有实现一致：`?model=` → `pet.modelUrl` → 清单首项。
 *
 * 注意 rawUrl 的选取：实例持久化禁止 asset:// 地址，故优先取清单里对应条目的原始路径；
 * 找不到时退回查询参数/存储原文（可能是 asset://，由 addFromCatalog 拒绝，调用方再降级）。
 *
 * @param {Array} catalog 归一化模型清单
 * @returns {{url:string, rawUrl:string, meta:object}|null}
 */
function pickInitialTarget(catalog) {
  const params = new URLSearchParams(window.location.search);
  const queryRaw = params.get('model');
  const storedRaw = readStoredRaw(LS.modelUrl);
  const findByUrl = (value) => (catalog || []).find((m) => m && (m.url === value || m.rawUrl === value)) || null;

  if (queryRaw) {
    const url = resolveModelUrl(queryRaw);
    const meta = findByUrl(url) || findByUrl(queryRaw);
    return {
      url,
      rawUrl: (meta && meta.rawUrl) || queryRaw,
      meta: meta || { name: queryRaw }
    };
  }

  if (storedRaw) {
    const meta = findByUrl(storedRaw);
    return {
      url: resolveModelUrl(storedRaw),
      rawUrl: (meta && meta.rawUrl) || storedRaw,
      meta: meta || { name: storedRaw }
    };
  }

  const first = (catalog || [])[0];
  if (first && first.url) {
    return { url: first.url, rawUrl: first.rawUrl || first.url, meta: first };
  }

  return null;
}

// ---------------- 启动 ----------------

async function start() {
  const canvas = document.getElementById('pet-canvas');
  if (!canvas) throw new Error('缺少 #pet-canvas 画布元素');
  if (!window.PIXI || !window.PIXI.Application) throw new Error('PIXI 未就绪');

  // ---------------- 主窗口语言初始化（R14.3 / R14.4） ----------------
  // 真源为 config.json.ui.uiLanguage（经 i18n 核心的 bridge.getUiPrefs）：
  // 启动时应用一次；其它窗口切换语言后，本窗获得焦点时由 i18n 核心重读并派发变化事件。
  try {
    await initI18n();
    applyI18nDom();
  } catch (err) {
    console.warn('[main] 初始化语言失败，回退中文:', err && err.message ? err.message : err);
  }
  try {
    onLanguageChange(() => {
      try {
        applyI18nDom();
      } catch (_) { /* 忽略 DOM 翻译异常 */ }
      // 启动提示 / 状态文案随语言重译（气泡前缀由 getBubblePrefix 在下次渲染时取新语言）
      if (startupHint && typeof startupHint.refresh === 'function') {
        try {
          startupHint.refresh();
        } catch (_) { /* 忽略 */ }
      }
    });
  } catch (err) {
    console.warn('[main] 订阅语言变化失败（气泡前缀将保持当前语言）:', err);
  }

  /**
   * 聊天协调器实例（在气泡/聊天接线完成后赋值）。
   * 提前声明以避免 `export-chat` 等早期命令访问时的 TDZ 异常（此时 history 为空）。
   * @type {null|{history:Function,getHistory?:Function}}
   */
  let chatController = null;

  /**
   * 桌宠右键菜单控制器（仅在桌面运行时创建；浏览器预览为 null）。
   * 提供「打开设置 / 退出」两项；在 start() 后段初始化，退出时 destroy()。
   * @type {null|{show:Function,hide:Function,destroy:Function}}
   */
  let petContextMenu = null;

  // 全屏透明应用：backgroundAlpha=0 保证窗口主体透明
  const app = new window.PIXI.Application({
    view: canvas,
    backgroundAlpha: 0,
    transparent: true,
    resizeTo: window,
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
    powerPreference: 'high-performance'
  });

  const initialAlpha = readStoredNumber(LS.alpha, 1);
  const initialScale = readStoredNumber(LS.scale, 100);

  modelLoader.init(app, { alpha: initialAlpha, scalePercent: initialScale });

  // 模型清单
  const catalog = await loadCatalog();

  // ---------------- 雨效 / 氛围特效：读缓存 → 初始化（顺序固定，失败降级） ----------------
  let rainConfig = readRainConfig();
  // 氛围特效配置先读出（与雨效互斥判定需要），模块随后初始化
  let effectsConfig = readEffectsConfig();
  const rain = await loadRainModule();
  let rainReady = false;

  if (rain) {
    // 先登记配置（对「初始化时才读取配置」的实现同样有效）
    pushRainConfig(rain, rainConfig);
    try {
      rain.initRain();
      rainReady = true;
    } catch (err) {
      console.warn('[main] 初始化雨层失败，已降级为无雨效:', err);
    }
    if (rainReady) {
      // 初始化后再同步一次：保证实际渲染态与缓存的开关/档位/音效一致
      pushRainConfig(rain, rainConfig);
      bindAudioUnlock(rain);
    }
  } else if (rainConfig.enabled) {
    console.warn('[main] 雨效缓存为开启但模块不可用，本次不渲染雨（配置保留，模块恢复后生效）');
  }

  // ---------------- 氛围特效：初始化 → 应用启动配置（失败降级为无特效） ----------------
  const effects = await loadEffectsModule();
  let effectsReady = false;

  if (effects) {
    try {
      const handle = effects.initEffects();
      if (handle && handle.element === null) {
        console.warn('[main] 氛围特效画布不可用，已降级为无特效');
      } else {
        effectsReady = true;
      }
    } catch (err) {
      console.warn('[main] 初始化氛围特效失败，已降级为无特效:', err);
    }
    if (effectsReady) {
      // initEffects 内部已按默认配置收敛；这里再下发一次缓存配置，保证与启动配置一致
      pushEffectsConfig(effectsConfig);
    }
  } else if (effectsConfig.enabled && effectsConfig.kind !== 'none') {
    console.warn('[main] 特效缓存为开启但模块不可用，本次不渲染特效（配置保留，模块恢复后生效）');
  }

  /**
   * 把配置下发给雨层（模块/方法缺失或抛错时静默降级）。
   * @param {object|null} mod 雨效模块
   * @param {{enabled:boolean, level:string, soundEnabled:boolean}} cfg
   */
  function pushRainConfig(mod, cfg) {
    if (!mod || typeof mod.configureRain !== 'function') return;
    try {
      mod.configureRain(cfg);
    } catch (err) {
      console.warn('[main] 应用雨效配置失败（保持上一次生效配置）:', err);
    }
  }

  /**
   * 首次用户手势后解锁音频（R4-9）。
   * rain.js 内部已注册一次性重试监听；此处再补一次幂等调用，覆盖内部未实现的实现版本。
   * @param {object} mod 雨效模块
   */
  function bindAudioUnlock(mod) {
    if (!mod || typeof mod.unlockAudio !== 'function') return;
    const unlock = () => {
      try {
        const ret = mod.unlockAudio();
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch (_) { /* 音频解锁失败不影响雨渲染 */ }
    };
    try {
      window.addEventListener('pointerdown', unlock, { once: true, capture: true });
      window.addEventListener('keydown', unlock, { once: true, capture: true });
    } catch (err) {
      console.warn('[main] 注册音频解锁监听失败:', err);
    }
  }

  /**
   * 应用雨效补丁：合并校验 → 下发雨层 → 持久化。返回合并后的完整配置。
   * @param {{enabled?:boolean, level?:string, soundEnabled?:boolean}} patch
   * @returns {{enabled:boolean, level:string, soundEnabled:boolean}}
   */
  function applyRainPatch(patch) {
    rainConfig = normalizeRainConfig(rainConfig, patch);
    if (rainReady) pushRainConfig(rain, rainConfig);
    persistRainConfig(rainConfig);
    // 与氛围特效互斥：下雨开启 → 特效类型归零（保留特效开关位，仅停止渲染）
    if (rainConfig.enabled) silenceEffectsKind();
    // 内嵌面板已退役：状态回显由 PetState 上报给独立设置窗口完成（C-WINDOW-BUS@1）
    notifyPetStateChanged(false);
    return { ...rainConfig };
  }

  /** 当前雨效配置（优先取雨层真实配置，模块不可用时用本地缓存） */
  function getRainConfig() {
    if (rainReady && rain && typeof rain.getRainConfig === 'function') {
      try {
        const cfg = rain.getRainConfig();
        if (cfg && typeof cfg === 'object') return { ...RAIN_DEFAULT, ...cfg };
      } catch (err) {
        console.warn('[main] 读取雨效配置失败，使用本地缓存:', err);
      }
    }
    return { ...rainConfig };
  }

  /** 雨效运行态只读快照（验收用；模块不可用 → 降级值） */
  function getRainState() {
    if (rainReady && rain && typeof rain.getRainRuntimeState === 'function') {
      try {
        const st = rain.getRainRuntimeState();
        if (st && typeof st === 'object') return st;
      } catch (err) {
        console.warn('[main] 读取雨效运行态失败:', err);
      }
    }
    return { ...RAIN_STATE_DEFAULT, level: rainConfig.level };
  }

  // ---------------- 氛围特效：应用 / 互斥收敛 ----------------

  /**
   * 把配置下发给特效层（模块/方法缺失或抛错时静默降级）。
   * @param {{enabled:boolean, kind:string}} cfg
   */
  function pushEffectsConfig(cfg) {
    if (!effectsReady || !effects || typeof effects.configureEffects !== 'function') return;
    try {
      effects.configureEffects(cfg);
    } catch (err) {
      console.warn('[main] 应用氛围特效配置失败（保持上一次生效配置）:', err);
    }
  }

  // 内嵌面板已退役：特效状态回显统一由 PetState 上报（C-WINDOW-BUS@1），此处不再同步面板。

  /**
   * 关闭特效类型（保留开关位）：开启下雨时调用，保证二者只生效一种。
   * @returns {boolean} 是否发生变更
   */
  function silenceEffectsKind() {
    if (effectsConfig.kind === 'none') return false;
    effectsConfig = normalizeEffectsConfig(effectsConfig, { kind: 'none' });
    pushEffectsConfig(effectsConfig);
    // 双保险：显式调用 setEffectKind('none')（等价于 configureEffects({kind:'none'})）
    if (effectsReady && effects && typeof effects.setEffectKind === 'function') {
      try {
        effects.setEffectKind('none');
      } catch (err) {
        console.warn('[main] 关闭特效类型失败:', err);
      }
    }
    persistEffectsConfig(effectsConfig);
    notifyPetStateChanged(false);
    return true;
  }

  /**
   * 氛围特效与「全屏下雨」互斥（特效优先）：
   * 特效开启且类型非 none → 关闭下雨并同步雨效面板。
   */
  function syncAmbienceExclusion() {
    const effectsActive = effectsConfig.enabled && effectsConfig.kind !== 'none';
    if (!effectsActive || !rainConfig.enabled) return;
    rainConfig = normalizeRainConfig(rainConfig, { enabled: false });
    if (rainReady) {
      pushRainConfig(rain, rainConfig);
      // 双保险：显式调用 setRainEnabled(false)（等价于 configureRain({enabled:false})）
      if (typeof rain.setRainEnabled === 'function') {
        try {
          rain.setRainEnabled(false);
        } catch (err) {
          console.warn('[main] 关闭下雨失败:', err);
        }
      }
    }
    persistRainConfig(rainConfig);
    // 内嵌面板已退役：雨效回显由 PetState 上报（互斥收敛也属于状态变化）
    notifyPetStateChanged(false);
  }

  /**
   * 应用氛围特效补丁：合并校验 → 下发特效层 → 持久化 → 与雨效互斥 → 同步面板。
   * @param {{enabled?:boolean, kind?:string}} patch
   * @returns {{enabled:boolean, kind:string}}
   */
  function applyEffectsPatch(patch) {
    effectsConfig = normalizeEffectsConfig(effectsConfig, patch);
    pushEffectsConfig(effectsConfig);
    persistEffectsConfig(effectsConfig);
    syncAmbienceExclusion();
    notifyPetStateChanged(false);
    return { ...effectsConfig };
  }

  /** 当前特效配置（优先取特效层真实配置，模块不可用时用本地缓存） */
  function getEffectsConfig() {
    if (effectsReady && effects && typeof effects.getEffectsConfig === 'function') {
      try {
        const cfg = effects.getEffectsConfig();
        if (cfg && typeof cfg === 'object') return { ...EFFECTS_DEFAULT, ...cfg };
      } catch (err) {
        console.warn('[main] 读取特效配置失败，使用本地缓存:', err);
      }
    }
    return { ...EFFECTS_DEFAULT, ...effectsConfig };
  }

  /** 特效运行态只读快照（验收用；模块不可用 → 降级值） */
  function getEffectsState() {
    if (effectsReady && effects && typeof effects.getEffectsRuntimeState === 'function') {
      try {
        const st = effects.getEffectsRuntimeState();
        if (st && typeof st === 'object') return st;
      } catch (err) {
        console.warn('[main] 读取特效运行态失败:', err);
      }
    }
    return { ...EFFECTS_STATE_DEFAULT, enabled: effectsConfig.enabled, kind: effectsConfig.kind };
  }

  // ---------------- 实例编排（多模型） ----------------
  // 创建失败（模块缺失/接口不匹配）→ instanceStore = null，全链路退回单模型模式。
  let instanceStore = null;
  try {
    instanceStore = createInstanceStore({
      modelLoader,
      resolveUrl: resolveModelUrl,
      notify: (msg, ms) => showToast(msg, ms)
    });
  } catch (err) {
    console.warn('[main] 实例编排模块不可用，退回单模型模式:', err);
  }

  const initialTarget = pickInitialTarget(catalog);

  // —— 主窗口运行时可上报状态（PetState 的本地真源）——
  petRuntime.alpha = initialAlpha;
  petRuntime.scalePercent = Number(modelLoader.getScalePercent()) || initialScale;
  petRuntime.alwaysOnTop = readStoredNumber(LS.alwaysOnTop, 1) === 1;
  petRuntime.interactiveAuto = !!(bridge.canForwardMouseMove || bridge.canPollCursor);

  /** 导入根目录缓存：数据真源在后端 config.json；上报快照时读缓存，避免逐次跨进程 IPC */
  let importRootCache = null;
  /** 外部模型目录缓存：仅用于 PetState.externalDirs 展示 */
  let externalDirsCache = [];

  // 齿轮入口：默认隐藏（ui.showSettingsFab 默认 false）；读取 ui 偏好后按需显示。
  // 设置窗切换开关经 'set-show-settings-fab' 命令即时联动（见 handleSettingsCommand）。
  void (async () => {
    let showFab = false;
    try {
      if (bridge && typeof bridge.getUiPrefs === 'function') {
        const prefs = await bridge.getUiPrefs();
        showFab = !!(prefs && prefs.showSettingsFab === true);
      }
    } catch (err) {
      showFab = false; // 读取失败按默认隐藏
      console.warn('[main] 读取 showSettingsFab 失败，FAB 保持隐藏:', err && err.message ? err.message : err);
    }
    setSettingsFabVisible(showFab);
  })();

  // ---------------- PetState 上报器（C-WINDOW-BUS@1） ----------------

  /** 窗口总线可用性：桥暴露 reportPetState 且运行时可派生（浏览器 → false，静默降级） */
  const windowBusEnabled = !!((bridge.capabilities && bridge.capabilities.windowBus))
    && typeof bridge.reportPetState === 'function';

  /**
   * 活动实例快照（无实例 / 读取异常 → null）。
   * @returns {object|null}
   */
  function activeInstanceSnapshot() {
    try {
      const activeId = instanceStore ? instanceStore.activeId() : modelLoader.getActiveInstanceId();
      if (activeId && typeof modelLoader.getInstance === 'function') {
        const snap = modelLoader.getInstance(activeId);
        if (snap && typeof snap === 'object') return snap;
      }
    } catch (err) {
      console.warn('[main] 读取活动实例快照失败:', err);
    }
    return null;
  }

  /**
   * 采集「表情 / 姿势」循环控件状态（C-WINDOW-BUS@2.2）。
   *
   * 口径：
   *  - `names`：过滤非字符串与空串（trim 后为空）项，保持模型顺序，最多 200 项；
   *    读取抛错或方法缺失 → `[]`；
   *  - `index`：非整数 → `0`；`names` 为空 → `0`；否则 clamp 到 `[0, names.length-1]`。
   *
   * 本字段仅用于设置窗口回显与可用性判断，不写入 config.json / 前端存储。
   *
   * @param {() => string[]} readNames 名称读取函数
   * @param {() => number} readIndex 索引读取函数
   * @returns {{names: string[], index: number}}
   */
  function collectCycleState(readNames, readIndex) {
    let names = [];
    try {
      const raw = typeof readNames === 'function' ? readNames() : [];
      if (Array.isArray(raw)) {
        names = raw
          .filter((name) => typeof name === 'string' && name.trim() !== '')
          .slice(0, 200);
      }
    } catch (err) {
      console.warn('[main] 采集循环控件名称失败:', err);
      names = [];
    }

    let index = 0;
    if (names.length) {
      let rawIndex = 0;
      try {
        rawIndex = typeof readIndex === 'function' ? readIndex() : 0;
      } catch (err) {
        console.warn('[main] 采集循环控件索引失败:', err);
        rawIndex = 0;
      }
      index = Number.isInteger(rawIndex) ? rawIndex : 0;
      index = Math.min(names.length - 1, Math.max(0, index));
    }
    return { names, index };
  }

  /**
   * 组装 PetState 快照（结构严格按 C-WINDOW-BUS@2）。
   *
   * 字段口径：
   *  - `models[].type` / `currentKind`：归一为 `cubism2|cubism4|''`；
   *  - `alpha`：0..100（本地以 0..1 保存，上报时换算）；
   *  - `rain.level`：按契约示例用中文标签，另附 `levelId` 英文枚举供区块控件使用；
   *  - `effects.kind`：`none` 归一为空串（契约取值 `snow|sakura|stars|notes|''`）。
   *
   * @returns {object} PetState
   */
  function collectPetState() {
    const activeSnap = activeInstanceSnapshot();
    const rainCfg = getRainConfig();
    const effectsCfg = getEffectsConfig();

    let instanceList = [];
    try {
      instanceList = instanceStore ? instanceStore.list() : modelLoader.getInstances();
    } catch (err) {
      console.warn('[main] 收集实例快照失败:', err);
    }
    instanceList = Array.isArray(instanceList) ? instanceList : [];

    const rawLevel = RAIN_LEVELS.includes(rainCfg.level) ? rainCfg.level : RAIN_DEFAULT.level;
    const scale = Number(modelLoader.getScalePercent());

    // 活动实例缺失（单模型回退路径）时，用「已保存模型 URL + 清单反查」补齐当前模型信息
    const storedUrl = activeSnap ? '' : (readStoredRaw(LS.modelUrl) || '');
    const storedMeta = storedUrl
      ? ((catalog || []).find((m) => m && (m.url === storedUrl || m.rawUrl === storedUrl)) || null)
      : null;

    return {
      ready: !!petRuntime.ready,
      models: (catalog || []).map((m) => ({
        id: m.id || m.url || '',
        name: m.name || m.id || m.url || '',
        url: m.url || '',
        // 原始 url（未转 asset 协议）与来源：供设置窗口判断可删性、删除时定位磁盘目录
        rawUrl: m.rawUrl || m.url || '',
        type: normalizePetKind(m.type),
        source: m.source || ''
      })),
      currentModelUrl: activeSnap ? (activeSnap.url || '') : storedUrl,
      currentModelName: activeSnap ? (activeSnap.name || '') : (storedMeta ? (storedMeta.name || '') : ''),
      currentKind: normalizePetKind(modelLoader.getModelKind())
        || normalizePetKind(activeSnap && activeSnap.kind)
        || normalizePetKind(storedMeta && storedMeta.type),
      alpha: Math.round(Math.min(100, Math.max(0, petRuntime.alpha * 100))),
      scalePercent: Math.round(Math.min(300, Math.max(10, Number.isFinite(scale) ? scale : petRuntime.scalePercent))),
      alwaysOnTop: !!petRuntime.alwaysOnTop,
      interactiveAuto: !!petRuntime.interactiveAuto,
      penetrateSupported: !!(bridge.canForwardMouseMove || bridge.canPollCursor),
      instances: instanceList.map((item) => ({
        id: item.id || '',
        url: item.url || '',
        name: item.name || item.id || ''
      })),
      activeInstanceId: (instanceStore ? instanceStore.activeId() : modelLoader.getActiveInstanceId()) || null,
      instanceLimit: INSTANCE_LIMIT,
      rain: {
        enabled: !!rainCfg.enabled,
        level: RAIN_LEVEL_LABELS[rawLevel] || RAIN_LEVEL_LABELS.moderate,
        levelId: rawLevel,
        sound: !!rainCfg.soundEnabled
      },
      effects: {
        enabled: !!effectsCfg.enabled,
        kind: effectsCfg.kind === 'none' ? '' : (effectsCfg.kind || '')
      },
      // 表情 / 姿势循环控件状态（C-WINDOW-BUS@2.2，与 rain/effects 同级）
      expressions: collectCycleState(
        () => modelLoader.getExpressionNames(),
        () => modelLoader.getExpressionIndex()
      ),
      poses: collectCycleState(
        () => modelLoader.getPoseNames(),
        () => modelLoader.getPoseIndex()
      ),
      importRoot: importRootCache || null,
      externalDirs: externalDirsCache.map((dir) => ({ id: dir.id || '', path: dir.path || '' })),
      status: petRuntime.status || ''
    };
  }

  /** 节流定时器 / 是否有待报变化 / 是否正在上报 */
  let petStateReportTimer = 0;
  let petStateReportPending = false;
  let petStateReporting = false;
  /** 后端明确不支持 report_pet_state 时置位（本会话停止上报，避免反复刷日志） */
  let petStateReportSuppressed = false;

  /**
   * 请求上报 PetState。
   * @param {boolean} [immediate] true = 立即上报（命令执行后/启动/兜底周期）；false = 走节流合并
   * @returns {void}
   */
  function requestPetStateReport(immediate) {
    if (!windowBusEnabled || petStateReportSuppressed) return;
    petStateReportPending = true;
    if (immediate) {
      if (petStateReportTimer) { clearTimeout(petStateReportTimer); petStateReportTimer = 0; }
      void flushPetStateReport();
      return;
    }
    if (petStateReportTimer || petStateReporting) return;
    petStateReportTimer = setTimeout(() => {
      petStateReportTimer = 0;
      void flushPetStateReport();
    }, PET_STATE_THROTTLE_MS);
  }

  /**
   * 执行一次上报。失败不抛错：保留待报标记，交由 2s 兜底周期重试（R4.3 降级）。
   * 若后端明确「命令不存在」，则本会话停止上报（仅一次 warn），避免每 2s 刷日志。
   * @returns {Promise<void>}
   */
  async function flushPetStateReport() {
    if (!windowBusEnabled || !petStateReportPending || petStateReporting) return;
    if (petStateReportSuppressed) {
      petStateReportPending = false;
      return;
    }
    petStateReportPending = false;
    petStateReporting = true;
    let ok = true;
    try {
      await bridge.reportPetState(collectPetState());
    } catch (err) {
      ok = false;
      petStateReportPending = true;
      const message = err && err.message ? err.message : String(err);
      if (/not found|unknown command|invalid command|未找到|不存在/i.test(message)) {
        petStateReportSuppressed = true;
        petStateReportPending = false;
        console.warn('[main] 后端未提供 report_pet_state（窗口总线不可用），本会话停止上报 PetState:', message);
        return;
      }
      console.warn('[main] 上报 PetState 失败（将由兜底周期重试）:', message);
      return;
    } finally {
      petStateReporting = false;
    }
    // 上报期间又产生变化 → 补报一次，保证最终一致（失败重试只走兜底周期，避免忙等）
    if (ok && petStateReportPending) {
      petStateReportTimer = setTimeout(() => {
        petStateReportTimer = 0;
        void flushPetStateReport();
      }, 0);
    }
  }

  // 注入模块级钩子：switchTo / applyInteractiveMode / 雨效特效补丁等流程触发上报
  notifyPetStateChanged = (immediate) => requestPetStateReport(immediate === true);

  // ---------------- 设置命令分派器（C-WINDOW-BUS@2） ----------------

  /**
   * 按清单条目查找模型元信息（url / rawUrl / id 三者任一匹配）。
   * @param {string} url
   * @returns {object|null}
   */
  function findCatalogModel(url) {
    if (!url) return null;
    return (catalog || []).find((m) => m && (
      m.url === url || m.rawUrl === url || m.id === url
    )) || null;
  }

  /**
   * 设置命令分派器：把设置窗口经后端中转发来的命令映射到既有流程函数。
   *
   * 语义：fire-and-forget（设置窗口不等结果），执行后立即上报一次完整快照；
   * 失败只提示 + 告警，不抛出（避免中断后续命令处理）。
   *
   * 命令 → 既有函数映射（对应 §2.2 C-WINDOW-BUS@2 命令枚举，共 21 类；既有 16 类不变）：
   *  - set-scale          → modelLoader.setScalePercent + 持久化
   *  - set-alpha          → modelLoader.setAlpha + 持久化
   *  - set-always-on-top  → bridge.setAlwaysOnTop + 持久化
   *  - set-interactive    → applyInteractiveMode
   *  - switch-model       → switchTo
   *  - add-instance       → addInstanceFlow
   *  - remove-instance    → removeInstanceFlow
   *  - select-instance    → selectInstanceFlow
   *  - import-model       → importModelFlow（文件对话框由主窗口发起）
   *  - delete-model       → deleteModelFlow
   *  - refresh-models     → refreshModelList
   *  - set-rain           → applyRainPatch
   *  - set-effects        → applyEffectsPatch
   *  - pick-import-root   → bridge.pickImportRoot + refreshImportRoot
   *  - quit               → bridge.quit
   *  - pet-say            → 与聊天回复同款气泡显示（C-BUBBLE@2；空文本无操作）
   *  - reset-model-position → modelLoader.resetModelPosition（保持缩放）
   *  - next-expression    → modelLoader.nextExpression
   *  - select-expression  → 校验 payload.index 后 modelLoader.selectExpression
   *  - next-pose          → modelLoader.nextPose
   *  - select-pose        → 校验 payload.index 后 modelLoader.selectPose
   *
* @param {{type:string,payload:object}} msg
    * @returns {Promise<void>}
    */
  // —— pet-say 气泡引用（C-BUBBLE@2 / C-WINDOW-BUS@2）——
  // 设置命令订阅发生在气泡创建之前，命令可能提前到达；这里用可空引用 + 待补发文本，
  // 避免在初始化前访问 const/let 造成 TDZ 异常（plan T7 要求）。
  /** @type {({show:(petName:string,text:string,style?:object)=>void}|null)} */
  let chatBubbleRef = null;
  /** 气泡初始化前收到的最新 pet-say 文本（仅保留最后一条） */
  let pendingPetSay = '';
  /** pet-say 请求序号：连续触发时丢弃过期结果，保证「最后一条替换旧气泡」 */
  let petSaySeq = 0;

  async function handleSettingsCommand(msg) {
    const type = msg && typeof msg.type === 'string' ? msg.type : '';
    const payload = (msg && msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
    if (!type) return;

    try {
      switch (type) {
        case 'set-scale': {
          const percent = Number(payload.percent);
          if (Number.isFinite(percent)) {
            const next = Math.min(300, Math.max(10, percent));
            petRuntime.scalePercent = next;
            storeNumber(LS.scale, next);
            modelLoader.setScalePercent(next);
          }
          break;
        }
        case 'set-alpha': {
          const alpha = Number(payload.alpha);
          if (Number.isFinite(alpha)) {
            const next = Math.min(100, Math.max(0, alpha));
            petRuntime.alpha = next / 100;
            storeNumber(LS.alpha, petRuntime.alpha);
            modelLoader.setAlpha(petRuntime.alpha);
          }
          break;
        }
        case 'set-always-on-top': {
          const value = !!payload.value;
          petRuntime.alwaysOnTop = value;
          storeNumber(LS.alwaysOnTop, value ? 1 : 0);
          await bridge.setAlwaysOnTop(value);
          break;
        }
        case 'set-interactive': {
          applyInteractiveMode(!!payload.auto);
          break;
        }
        case 'switch-model': {
          const url = typeof payload.url === 'string' ? payload.url.trim() : '';
          const instanceId = typeof payload.instanceId === 'string' ? payload.instanceId : '';
          if (url) await switchTo(url, findCatalogModel(url), false, instanceId);
          break;
        }
        case 'add-instance': {
          const url = typeof payload.url === 'string' ? payload.url.trim() : '';
          if (url) await addInstanceFlow(url, findCatalogModel(url) || { name: url });
          break;
        }
        case 'remove-instance': {
          const id = typeof payload.id === 'string' ? payload.id : '';
          if (id) removeInstanceFlow(id);
          break;
        }
        case 'select-instance': {
          const id = typeof payload.id === 'string' ? payload.id : '';
          if (id) selectInstanceFlow(id);
          break;
        }
        case 'import-model': {
          await importModelFlow();
          break;
        }
        case 'delete-model': {
          const model = (payload.model && typeof payload.model === 'object') ? payload.model : {};
          if (model.url || model.id || model.rawUrl) await deleteModelFlow(model);
          break;
        }
        case 'refresh-models': {
          await refreshModelList();
          // 立即上报一次快照：设置窗口的「刷新」按钮无需再等节流窗口
          notifyPetStateChanged(true);
          break;
        }
        case 'set-rain': {
          applyRainPatch((payload.patch && typeof payload.patch === 'object') ? payload.patch : {});
          break;
        }
        case 'set-effects': {
          applyEffectsPatch((payload.patch && typeof payload.patch === 'object') ? payload.patch : {});
          break;
        }
        case 'pick-import-root': {
          if (typeof bridge.pickImportRoot !== 'function') {
            showToast('当前外壳不支持设置导入根目录');
            break;
          }
          await bridge.pickImportRoot();   // 用户取消时返回 null
          await refreshImportRoot();
          break;
        }
        case 'clear-import-root': {
          // 恢复默认导入落点（程序目录 models/）：清后端 config.json 的 importRoot
          if (typeof bridge.clearImportRoot !== 'function') {
            showToast('当前外壳不支持恢复默认模型存放目录');
            break;
          }
          try {
            await bridge.clearImportRoot();
          } catch (err) {
            showToast('恢复默认模型存放目录失败：' + ((err && err.message) || err));
            break;
          }
          await refreshImportRoot();
          break;
        }
        case 'pick-external-model-dir': {
          // 选择（追加）外部模型文件夹：弹框 → 持久化 → 刷新缓存与模型列表
          if (!bridge.capabilities || !bridge.capabilities.externalModelsDir
            || typeof bridge.pickExternalModelsDir !== 'function') {
            showToast('当前外壳不支持外部模型文件夹');
            break;
          }
          try {
            await bridge.pickExternalModelsDir(); // 取消 → null，列表不变
          } catch (err) {
            showToast('选择外部模型文件夹失败：' + ((err && err.message) || err));
            break;
          }
          await refreshExternalDirsCache();
          try { await refreshModelList(); } catch (_) { /* 列表刷新失败不影响地址保存 */ }
          notifyPetStateChanged(true);
          break;
        }
        case 'remove-external-model-dir': {
          // 移除指定外部模型文件夹（只改引用，不删磁盘文件）
          const target = typeof payload.idOrPath === 'string' ? payload.idOrPath.trim() : '';
          if (!target) break;
          if (typeof bridge.removeExternalModelsDir !== 'function') {
            showToast('当前外壳不支持外部模型文件夹');
            break;
          }
          try {
            await bridge.removeExternalModelsDir(target);
          } catch (err) {
            showToast('移除外部模型文件夹失败：' + ((err && err.message) || err));
            break;
          }
          await refreshExternalDirsCache();
          try { await refreshModelList(); } catch (_) { /* 同上 */ }
          notifyPetStateChanged(true);
          break;
        }
        case 'clear-external-model-dirs': {
          if (typeof bridge.clearExternalModelsDirs !== 'function') {
            showToast('当前外壳不支持外部模型文件夹');
            break;
          }
          try {
            const ok = await bridge.clearExternalModelsDirs();
            if (!ok) {
              showToast('清空外部模型文件夹失败');
              break;
            }
          } catch (err) {
            showToast('清空外部模型文件夹失败：' + ((err && err.message) || err));
            break;
          }
          await refreshExternalDirsCache();
          try { await refreshModelList(); } catch (_) { /* 同上 */ }
          notifyPetStateChanged(true);
          break;
        }
        case 'quit': {
          const ok = await bridge.quit();
          if (!ok) showToast('当前环境不支持退出');
          break;
        }
        case 'clear-chat': {
          // 清空会话：重置聊天协调器，使下一轮 system 重新发送「完整版」角色提示（首轮语义）
          if (chatController && typeof chatController.resetSession === 'function') {
            chatController.resetSession();
          }
          break;
        }
        case 'pet-say': {
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          // R4.3：空/纯空白不渲染气泡、不报错
          if (!text) break;
          // 保留原触发方式的状态回显（气泡本身承担主要反馈，不再只用旧 toast）
          setPetStatus(text);
          if (chatBubbleRef) {
            await showPetSay(text);
          } else {
            // 气泡尚未初始化：暂存最后一条，初始化完成后补发
            pendingPetSay = text;
          }
          break;
        }
        case 'export-chat': {
          // R9：设置窗 / 文字样式窗下发导出请求，由主窗构建内容后调用 saveChatExport。
          // 结果经 toast 回显，并广播给文字样式窗（BroadcastChannel）用于其状态行。
          const rawFormat = typeof payload.format === 'string' ? payload.format.trim().toLowerCase() : '';
          const format = CHAT_EXPORT_FORMATS.includes(rawFormat) ? rawFormat : 'json';
          const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
          const history = chatController ? chatController.history() : [];
          const messages = normalizeExportMessages(history);

          if (!messages.length) {
            // 无历史：明确提示，不伪造导出成功
            const emptyText = t('main.export.empty', undefined, '暂无聊天记录');
            showToast(emptyText, 3200);
            broadcastChatExportResult({ requestId, ok: false, empty: true, error: emptyText });
            break;
          }

          const content = buildChatExportContent(messages, format, { t });
          /** @type {{ok?:boolean,canceled?:boolean,path?:string,error?:string}|null} */
          let result = null;
          try {
            if (typeof bridge.saveChatExport !== 'function') {
              result = { ok: false, canceled: false, error: String(t('main.export.unsupported', undefined, '当前环境不支持导出')) };
            } else {
              result = await bridge.saveChatExport({
                content,
                format,
                defaultFileName: `MoeDesktopPet-chat.${format}`
              });
            }
          } catch (err) {
            const message = err && err.message ? String(err.message) : '';
            result = { ok: false, canceled: false, error: sanitizeExportText(message) || String(t('main.export.failed', undefined, '导出失败')) };
          }

          if (result && result.canceled === true) {
            showToast(t('main.export.canceled', undefined, '已取消导出'));
            broadcastChatExportResult({ requestId, ok: false, canceled: true });
          } else if (result && result.ok === true) {
            const path = typeof result.path === 'string' ? result.path : '';
            showToast(path
              ? t('main.export.successPath', { path }, '聊天记录已导出：{path}')
              : t('main.export.success', undefined, '聊天记录已导出'), 3600);
            broadcastChatExportResult({ requestId, ok: true, path });
          } else {
            const error = (result && typeof result.error === 'string' && result.error)
              || String(t('main.export.failed', undefined, '导出失败'));
            showToast(error, 3600);
            broadcastChatExportResult({ requestId, ok: false, error });
          }
          break;
        }
        case 'reset-model-position': {
          try {
            if (typeof modelLoader.resetModelPosition === 'function') {
              modelLoader.resetModelPosition();
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            console.warn('[main] 重置模型位置失败:', message);
            showToast('重置模型位置失败：' + message);
          }
          break;
        }
        case 'next-expression': {
          try {
            // 无表情数据时底层返回 false，UI 保持空态（不额外提示）
            if (typeof modelLoader.nextExpression === 'function') {
              modelLoader.nextExpression();
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            console.warn('[main] 切换表情失败:', message);
            showToast('切换表情失败：' + message);
          }
          break;
        }
        case 'select-expression': {
          try {
            const index = payload.index;
            if (Number.isInteger(index) && index >= 0) {
              // 索引越界由底层方法返回 false
              if (typeof modelLoader.selectExpression === 'function') {
                modelLoader.selectExpression(index);
              }
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            console.warn('[main] 选择表情失败:', message);
            showToast('选择表情失败：' + message);
          }
          break;
        }
        case 'next-pose': {
          try {
            // 无动作组时底层返回 false，UI 保持空态（不额外提示）
            if (typeof modelLoader.nextPose === 'function') {
              modelLoader.nextPose();
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            console.warn('[main] 切换姿势失败:', message);
            showToast('切换姿势失败：' + message);
          }
          break;
        }
        case 'select-pose': {
          try {
            const index = payload.index;
            if (Number.isInteger(index) && index >= 0) {
              // 索引越界由底层方法返回 false
              if (typeof modelLoader.selectPose === 'function') {
                modelLoader.selectPose(index);
              }
            }
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            console.warn('[main] 选择姿势失败:', message);
            showToast('选择姿势失败：' + message);
          }
          break;
        }
        case 'set-show-settings-fab': {
          // 设置窗「常驻显示设置按钮」开关变更 → 即时显隐（持久化由设置窗 setUiPrefs 完成）
          const visible = payload.visible === true || payload.show === true;
          setSettingsFabVisible(visible);
          break;
        }
        default:
          console.warn('[main] 未识别的设置命令（已忽略）:', type);
          return;
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      console.warn(`[main] 执行设置命令失败（${type}）:`, message);
      showToast('设置操作失败：' + message);
    } finally {
      // 无论成功/失败都上报一次，设置窗口据此回显（最终一致）
      requestPetStateReport(true);
    }
  }

  // 订阅设置命令（bridge 缺失/浏览器环境返回 noop 取消函数）
  let unsubscribeSettingsCommand = () => {};
  if (typeof bridge.onSettingsCommand === 'function') {
    try {
      unsubscribeSettingsCommand = bridge.onSettingsCommand(handleSettingsCommand);
    } catch (err) {
      console.warn('[main] 订阅设置命令失败（设置窗口将无法控制主窗口）:', err);
    }
  }

  /**
   * 刷新外部模型目录缓存（用于 PetState.externalDirs；能力缺失 → 保持为空）。
   * @returns {Promise<void>}
   */
  async function refreshExternalDirsCache() {
    if (!bridge.capabilities || !bridge.capabilities.externalModelsDir) return;
    if (typeof bridge.getExternalModelsDirs !== 'function') return;
    try {
      const dirs = await bridge.getExternalModelsDirs();
      externalDirsCache = (Array.isArray(dirs) ? dirs : []).filter((d) => d && typeof d === 'object');
    } catch (err) {
      console.warn('[main] 读取外部模型目录失败（externalDirs 保持为空）:', err);
    }
  }

  /**
   * 重新加载模型清单（内置 + 外部目录 + 导入根目录）。
   * 供命令分派器（refresh-models / pick-import-root）与删除模型流程调用。
   * 注意：就地更新 catalog（保持引用），避免其它持有该数组引用的逻辑失效。
   * @returns {Promise<Array>} 重新加载后的归一化模型清单
   */
  async function refreshModelList() {
    const next = await loadCatalog();
    catalog.length = 0;
    catalog.push(...next);
    await refreshExternalDirsCache();
    notifyPetStateChanged(false);
    return catalog;
  }

  /**
   * 实例变化后触发一次状态上报（原「刷新实例面板」职责，改由设置窗口经 PetState 回显）。
   * @returns {void}
   */
  function refreshInstanceUI() {
    notifyPetStateChanged(false);
  }

  // 让模块级函数（switchTo 等）在实例变化后触发 PetState 上报
  refreshInstancePanel = refreshInstanceUI;

  // 让模块级函数（switchTo 等）能在切换模型后立即落盘（含新 rawUrl）
  persistInstancesNow = () => {
    if (!instanceStore) return;
    try {
      instanceStore.persistNow();
    } catch (err) {
      console.warn('[main] 持久化实例失败:', err);
    }
  };

  // 首帧同步实例区块（面板创建后即显示 0/6 或恢复前状态）
  refreshInstanceUI();

  // 启动时收敛「氛围特效 ↔ 全屏下雨」互斥（特效优先），避免缓存里两者同时开启
  try {
    syncAmbienceExclusion();
  } catch (err) {
    console.warn('[main] 收敛氛围特效互斥失败:', err);
  }

  /**
   * 双击桌宠 → 按 `config.json.ui.chatOpenOnDoubleClick`（默认 true）打开悬浮聊天输入条。
   * 读取偏好失败按默认 true；仅双击触发，单击绝不打开（C-PET-INTERACTION@3 / R8）。
   * 打开失败仅 console.warn，不影响交互与渲染。
   * @returns {Promise<void>}
   */
  async function openChatInputOnDoubleTap() {
    let allowed = true;
    try {
      if (bridge && typeof bridge.getUiPrefs === 'function') {
        const prefs = await bridge.getUiPrefs();
        allowed = !(prefs && prefs.chatOpenOnDoubleClick === false);
      }
    } catch (_) {
      allowed = true; // 读取失败按默认值处理（默认开启）
    }
    if (!allowed) return;
    try {
      const opened = bridge.openChatInputWindow();
      if (opened && typeof opened.catch === 'function') {
        opened.catch((err) => {
          console.warn('[main] 打开聊天输入条失败:', err && err.message ? err.message : err);
        });
      }
    } catch (err) {
      console.warn('[main] 打开聊天输入条失败:', err && err.message ? err.message : err);
    }
  }

  // —— 交互（视线跟随 / 拖拽 / 点击 / 穿透）——
  const interaction = createPetInteraction({
    app,
    modelLoader,
    bridge,
    // UI 命中源：主窗口唯一的可点 UI 是齿轮 FAB（点击打开独立设置窗口）
    isPointerOverUI: isPointerOverSettingsFab,
    options: {
      // 滚轮缩放：持久化到本地并同步 PetState（设置窗口滑条回显由上报器保证）
      onScaleChange(percent) {
        const value = Number(percent);
        if (Number.isFinite(value)) petRuntime.scalePercent = value;
        storeNumber(LS.scale, percent);
        notifyPetStateChanged(false);
      },
      // 拖拽结束（或回弹收敛）：按实例回写位置（节流落盘由 instances store 负责，R3-4）
      onInstanceMoved(id, x, y) {
        if (!instanceStore) return;
        try {
          instanceStore.rememberPosition(id, x, y);
        } catch (err) {
          console.warn(`[main] 回写实例 ${id} 位置失败:`, err);
        }
      },
      // 双击桌宠（同实例 400ms 内）→ 按 ui.chatOpenOnDoubleClick 打开悬浮聊天输入条；单击不再打开
      onDoubleTap() {
        void openChatInputOnDoubleTap();
      }
    }
  });
  interaction.attach();

  // ---------------- R3 启动使用提示（模型/交互就绪后） ----------------
  // 默认显示、默认不勾选；若上次勾选「不再显示」（config.ui.chatStartupHintDismissed=true）则跳过。
  // 不阻塞启动主流程：读取偏好失败按「未勾选」处理（默认显示优先）。
  void (async () => {
    try {
      if (!startupHint) {
        startupHint = createStartupHint({
          bridge,
          i18n: { t },
          onSaveFailed(err) {
            console.warn('[main] 保存启动提示偏好失败:', err && err.message ? err.message : err);
          }
        });
      }
      let hintDismissed = false;
      try {
        if (typeof bridge.getUiPrefs === 'function') {
          const prefs = await bridge.getUiPrefs();
          hintDismissed = !!(prefs && prefs.chatStartupHintDismissed === true);
        }
      } catch (_) {
        hintDismissed = false;
      }
      if (!hintDismissed) startupHint.show();
    } catch (err) {
      console.warn('[main] 创建启动使用提示失败，已跳过:', err && err.message ? err.message : err);
    }
  })();

  // —— 聊天气泡层 + 聊天协调器（C-BUBBLE@2 / C-CHAT-BUS@1）——
  // 气泡样式取 chatPrefs 缓存（启动异步拉取一次；每次聊天 / pet-say 前后均由最新 prefs 覆盖）。
  const chatPrefsCache = {
    petName: 'Moe',
    systemPrompt: '',
    bubbleTextColor: '#ffffff',
    bubbleStrokeColor: '#000000',
    bubbleFontFamily: 'Microsoft YaHei',
    bubbleFontSize: 16,
    // C-CHAT-PREFS@3：描边宽度（0=无描边，默认 1.5）；pet-say 气泡同样依赖该字段
    bubbleStrokeWidth: 1.5
  };

  /**
   * 把 bridge 归一化后的 ChatPrefs 七字段合并进本地缓存（缺失字段保持原值）。
   * @param {object|null|undefined} prefs
   */
  function syncChatPrefsCache(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    if (typeof prefs.petName === 'string' && prefs.petName.trim()) {
      chatPrefsCache.petName = prefs.petName.trim();
    }
    if (typeof prefs.systemPrompt === 'string') chatPrefsCache.systemPrompt = prefs.systemPrompt;
    if (typeof prefs.bubbleTextColor === 'string') chatPrefsCache.bubbleTextColor = prefs.bubbleTextColor;
    if (typeof prefs.bubbleStrokeColor === 'string') chatPrefsCache.bubbleStrokeColor = prefs.bubbleStrokeColor;
    if (typeof prefs.bubbleFontFamily === 'string') chatPrefsCache.bubbleFontFamily = prefs.bubbleFontFamily;
    if (typeof prefs.bubbleFontSize === 'number' && Number.isInteger(prefs.bubbleFontSize)) {
      chatPrefsCache.bubbleFontSize = prefs.bubbleFontSize;
    }
    // 描边宽度允许 0（无描边），仅接受有限数字，异常值保持缓存原值
    if (typeof prefs.bubbleStrokeWidth === 'number' && Number.isFinite(prefs.bubbleStrokeWidth)) {
      chatPrefsCache.bubbleStrokeWidth = prefs.bubbleStrokeWidth;
    }
  }

  /**
   * 读取最新 chatPrefs（失败 → 本地缓存副本，永不抛错）。
   * @returns {Promise<object>}
   */
  async function readChatPrefsForBubble() {
    try {
      if (bridge && typeof bridge.getChatPrefs === 'function') {
        syncChatPrefsCache(await bridge.getChatPrefs());
      }
    } catch (_) { /* 回退缓存 */ }
    return { ...chatPrefsCache };
  }

  // 读取活动实例模型作为气泡锚点（currentModel 由 modelLoader 镜像活动实例，缺失 → null → 气泡隐藏）
  function getChatAnchor() {
    try {
      const model = typeof modelLoader.currentModel === 'function' ? modelLoader.currentModel() : null;
      if (!model || typeof model.getBounds !== 'function') return null;
      const b = model.getBounds();
      if (!b || !(b.width > 0) || !(b.height > 0)) return null;
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch (_) {
      return null;
    }
  }
  const chatBubble = createBubbleLayer({
    getAnchor: getChatAnchor,
    getPrefs: () => chatPrefsCache,
    // R14.4：前缀语言由 i18n 决定（zh 全角「：」/ en 半角「: 」）
    getBubblePrefix,
    ticker: app.ticker
  });
  // 命令订阅早于气泡创建：初始化完成后绑定可空引用（R4：pet-say 不再只走旧 toast）
  chatBubbleRef = chatBubble;

  /**
   * 用与聊天回复同款的气泡显示 `Petname：<text>`（R4.1/R4.2）。
   * @param {string} text 已 trim 的非空文本
   */
  async function showPetSay(text) {
    try {
      if (!chatBubbleRef) return;
      const content = typeof text === 'string' ? text.trim() : '';
      if (!content) return;
      const seq = ++petSaySeq;
      // R14.4：显示前重读一次语言（其它窗口切换语言后无需 focus 也生效）
      try {
        await initI18n();
      } catch (_) {
        /* 读取失败：沿用当前内存语言 */
      }
      const prefs = await readChatPrefsForBubble();
      // 连续点击时只让最后一次生效（新替旧 + 重置计时）
      if (seq !== petSaySeq) return;
      chatBubbleRef.show(prefs.petName, content, {
        textColor: prefs.bubbleTextColor,
        strokeColor: prefs.bubbleStrokeColor,
        fontFamily: prefs.bubbleFontFamily,
        fontSize: prefs.bubbleFontSize,
        // R14.4 / C-BUBBLE@2：完整前缀（含冒号）由 i18n 决定（zh 全角 / en 半角+空格）
        prefix: getBubblePrefix(prefs.petName)
      });
    } catch (err) {
      // 气泡渲染失败：不显示、不冒泡（R4 失败不崩溃）
      console.warn('[main] pet-say 气泡渲染失败:', err && err.message ? err.message : err);
    }
  }

  chatController = createChatController({
    bubble: chatBubble,
    bridge,
    notify: (message) => showToast(message, 3600),
    // R14.4：聊天回复气泡前缀随当前语言（zh「：」/ en「: 」）
    getBubblePrefix,
    // C-I18N@1：显式注入当前界面语言，供 system 文案组装（缺失时 controller 回退 i18n.getLang）
    getLanguage: getLang,
    // 每次回复前按 config 重读语言，保证其它窗口切换语言后无需 focus 也生效
    resolveBubblePrefix: async (petName) => {
      try {
        await initI18n();
      } catch (_) {
        /* 读取失败：沿用当前内存语言 */
      }
      return getBubblePrefix(petName);
    }
  });
  try {
    chatController.start();
  } catch (err) {
    console.warn('[main] 启动聊天协调器失败，已降级为不接收聊天输入:', err);
  }

  /** 补发气泡初始化前到达的 pet-say（仅最后一条） */
  function flushPendingPetSay() {
    if (!pendingPetSay) return;
    const text = pendingPetSay;
    pendingPetSay = '';
    Promise.resolve(showPetSay(text)).catch(() => { /* 忽略 */ });
  }

  // 启动时拉取一次角色设定，用于气泡初始样式回显（失败保留默认）
  if (typeof bridge.getChatPrefs === 'function') {
    Promise.resolve(bridge.getChatPrefs())
      .then((prefs) => {
        syncChatPrefsCache(prefs);
        flushPendingPetSay();
      })
      .catch(() => {
        /* 忽略：保留默认；仍需补发早到的 pet-say */
        flushPendingPetSay();
      });
  } else {
    flushPendingPetSay();
  }


  // 持久化的置顶状态恢复
  if (readStoredNumber(LS.alwaysOnTop, 1) === 1) {
    petRuntime.alwaysOnTop = true;
    bridge.setAlwaysOnTop(true);
  }

  // ---------------- 启动恢复：多实例优先，为空则回退单模型 ----------------
  /** @type {Array} 成功恢复的实例快照 */
  let restored = [];
  if (instanceStore) {
    try {
      restored = await instanceStore.restoreAll();
    } catch (err) {
      console.warn('[main] 恢复多实例失败，回退单模型:', err);
      restored = [];
    }
  }

  if (restored.length > 0) {
    // 多实例恢复成功 → 不再走单模型路径
    refreshInstanceUI();
    const activeId = instanceStore ? instanceStore.activeId() : modelLoader.getActiveInstanceId();
    const activeSnap = activeId ? modelLoader.getInstance(activeId) : null;
    if (activeSnap) {
      storeNumber(LS.modelUrl, activeSnap.url);
    }
    const summary = `已恢复 ${restored.length} 个模型实例`;
    setPetStatus(summary);
    showToast(summary);
  } else if (!initialTarget || !initialTarget.url) {
    setPetStatus('未找到可用模型，请编辑 web/models/models.json');
    showToast('未找到可用模型，请检查 models/models.json');
  } else {
    // 单模型回退：优先「新增为实例」（可继续多实例/位置持久化），失败再退回纯加载
    setPetStatus('正在加载模型…');
    let loaded = null;
    if (instanceStore) {
      try {
        loaded = await instanceStore.addFromCatalog(
          initialTarget.url,
          initialTarget.meta || { name: initialTarget.url },
          initialTarget.rawUrl
        );
        refreshInstanceUI();
        storeNumber(LS.modelUrl, loaded.url);
        setPetStatus(`已加载：${loaded.name}（${loaded.kind}）`);
      } catch (err) {
        console.warn('[main] 默认模型实例化失败，退回单模型加载:', err);
        loaded = null;
      }
    }
    if (!loaded) {
      try {
        // 实例化失败时的纯加载回退：同样带上原始路径，避免实例 rawUrl 退化为 asset://（R3-3 同源）
        const fallbackRawUrl = pickSwitchRawUrl(initialTarget.url, initialTarget.meta || null, initialTarget.url);
        const model = await modelLoader.loadModel(initialTarget.url, { rawUrl: fallbackRawUrl });
        storeNumber(LS.modelUrl, initialTarget.url);
        const meta = initialTarget.meta || {};
        const name = meta.name || describeModel(model);
        const kind = modelLoader.getModelKind();   // 运行时判定的 Cubism 版本
        setPetStatus(`已加载：${name}（${kind}）`);
        refreshInstanceUI();
      } catch (err) {
        console.error(err);
        setPetStatus('模型加载失败');
        showToast('模型加载失败：' + (err && err.message ? err.message : err));
      }
    }
  }

  // ---------------- 实例相关流程（供面板回调 / window.petApp 复用） ----------------

  /**
   * 「以新实例显示」：新增实例（不替换既有实例）。
   * 超限/加载失败 → 抛错（供 petApp.instances.add 透传 reject），同时给出可见提示。
   * @param {string} url 模型 URL（已解析或原始路径）
   * @param {object} [meta] 清单条目（取 name / rawUrl）
   * @returns {Promise<object>} 新实例快照
   */
  async function addInstanceFlow(url, meta) {
    if (!instanceStore) {
      showToast('当前环境不支持多模型实例');
      throw new Error('实例编排模块不可用');
    }
    const m = meta || {};
    const rawUrl = m.rawUrl || url;
    try {
      const snap = await instanceStore.addFromCatalog(url, m, rawUrl);
      refreshInstanceUI();
      setPetStatus(`已新增实例：${snap.name}`);
      storeNumber(LS.modelUrl, snap.url);
      showToast(`已新增：${snap.name}`);
      return snap;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      // 「最多同时显示 6 个模型」由实例 store 统一提示，避免重复 toast
      if (!msg.includes('最多同时显示')) showToast('新增实例失败：' + msg);
      console.warn('[main] 新增实例失败:', err);
      throw err;
    }
  }

  /**
   * 移除实例（仅移除显示与状态，不删磁盘模型文件）。
   * @param {string} id
   * @returns {boolean} 是否成功
   */
  function removeInstanceFlow(id) {
    if (!instanceStore) return false;
    try {
      const ok = instanceStore.remove(id);
      if (!ok) return false;
      refreshInstanceUI();
      // 状态文本同步失败不应被误判为「移除失败」（实例已实际移除）
      try {
        const activeId = instanceStore.activeId();
        const activeSnap = activeId ? modelLoader.getInstance(activeId) : null;
        if (activeSnap) {
          storeNumber(LS.modelUrl, activeSnap.url);
          setPetStatus(`当前模型：${activeSnap.name}`);
        } else {
          setPetStatus('已从窗口移除全部模型实例');
        }
      } catch (err) {
        console.warn('[main] 移除实例后同步状态失败:', err);
      }
      showToast('已从窗口移除（不删除模型文件）');
      return true;
    } catch (err) {
      console.warn('[main] 移除实例失败:', err);
      showToast('移除实例失败：' + (err && err.message ? err.message : err));
      return false;
    }
  }

  /**
   * 选中实例（设为活动实例；不影响其它实例）。
   * @param {string} id
   * @returns {boolean} 是否成功
   */
  function selectInstanceFlow(id) {
    if (!instanceStore) return false;
    try {
      const ok = instanceStore.select(id);
      if (!ok) return false;
      refreshInstanceUI();
      try {
        const snap = modelLoader.getInstance(id);
        if (snap) {
          storeNumber(LS.modelUrl, snap.url);
          setPetStatus(`当前模型：${snap.name}`);
        }
      } catch (err) {
        console.warn('[main] 选中实例后同步状态失败:', err);
      }
      return true;
    } catch (err) {
      console.warn('[main] 选中实例失败:', err);
      return false;
    }
  }

  // ---------------- 导入根目录（数据真源：后端 config.json） ----------------

  /**
   * 读取当前导入根目录（未设置/外壳不支持 → null）。
   * 只读：**不写** localStorage（R2-1 的数据真源约束）。
   * @returns {Promise<string|null>}
   */
  async function readImportRoot() {
    try {
      if (!bridge || typeof bridge.getImportRoot !== 'function') return null;
      const value = await bridge.getImportRoot();
      return typeof value === 'string' && value.trim() ? value : null;
    } catch (err) {
      console.warn('[main] 读取导入根目录失败:', err);
      return null;
    }
  }

  /**
   * 重新读取导入根目录并刷新模型列表（导入根目录变化后新模型需出现在列表中，R2-4）。
   * @returns {Promise<string|null>} 当前导入根目录
   */
  async function refreshImportRoot() {
    const value = await readImportRoot();
    importRootCache = value;
    try {
      await refreshModelList();
    } catch (err) {
      console.warn('[main] 导入根目录变更后刷新模型列表失败:', err);
    }
    notifyPetStateChanged(false);
    return value;
  }

  // ---------------- 对外暴露（便于外壳/调试/自动化自测） ----------------
  // 注意：必须在 applyInteractiveMode 之前赋值，后者会通过 window.petApp 访问交互控制器。
  window.petApp = {
    app,
    modelLoader,
    bridge,
    interaction,
    /** 主窗口分派器（C-WINDOW-BUS@1；供调试/自动化直接注入命令） */
    dispatchSettingsCommand: handleSettingsCommand,
    /** 齿轮 FAB 显隐（T7D 调试/验收：默认隐藏，仅 ui.showSettingsFab=true 显示） */
    setSettingsFabVisible,
    /** 当前 PetState 快照（调试/验收用；与上报后端的内容同源） */
    collectPetState,
    switchModel: (url) => switchTo(url, null, true),
    getModels: () => catalog.slice(),
    /**
     * 追加/合并模型到当前清单，并触发 PetState 上报（导入成功后调用）。
     * 同 URL 视为同一模型：以新信息覆盖旧条目，避免列表重复。
     * @returns {object|null} 归一化后的模型对象
     */
    appendModel(raw) {
      const [normalized] = normalizeList([raw], 'imported');
      if (!normalized) return null;
      const idx = catalog.findIndex((m) => m.url === normalized.url);
      if (idx >= 0) catalog[idx] = { ...catalog[idx], ...normalized };
      else catalog.push(normalized);
      notifyPetStateChanged(false);
      return normalized;
    },
    /** 导入模型流程（暴露便于外壳/自动化调用） */
    importModel: importModelFlow,
    /** 删除模型流程（暴露便于外壳/自动化调用） */
    deleteModel: deleteModelFlow,
    /** 重新加载模型清单（内置 + 外部 + 导入根目录）（暴露便于外壳/自动化调用） */
    refreshModelList,

    // —— C-APP-SHELL@1 新增：实例 / 雨效 / 导入根目录（仅用于验收与控制台断言） ——
    instances: {
      /** 实例快照数组（按创建顺序） */
      list: () => (instanceStore ? instanceStore.list() : modelLoader.getInstances()),
      /** 活动实例 id */
      activeId: () => (instanceStore ? instanceStore.activeId() : modelLoader.getActiveInstanceId()),
      /**
       * 新增实例（等价「以新实例显示」）；超限 reject Error 并 toast。
       * @param {string} url
       * @param {object} [meta]
       */
      add: (url, meta) => addInstanceFlow(url, meta),
      /** 移除实例（不删磁盘） */
      remove: (id) => removeInstanceFlow(id),
      /** 选中实例 */
      select: (id) => selectInstanceFlow(id),
      /** 立即持久化实例列表与活动实例 */
      persist: () => {
        try {
          if (instanceStore) instanceStore.persistNow();
        } catch (err) {
          console.warn('[main] 持久化实例失败:', err);
        }
      }
    },
    rain: {
      /** 当前雨效配置 */
      config: () => getRainConfig(),
      /** 应用部分配置（返回合并后的完整配置，并持久化） */
      set: (patch) => applyRainPatch(patch),
      /** 只读运行态（验收用） */
      state: () => getRainState()
    },
    effects: {
      /** 当前氛围特效配置（{enabled, kind, color}） */
      config: () => getEffectsConfig(),
      /** 应用部分配置（{enabled?, kind?}；返回合并后的完整配置，并持久化） */
      set: (patch) => applyEffectsPatch(patch),
      /** 只读运行态（验收用） */
      state: () => getEffectsState()
    },
    importRoot: {
      /** 读取当前导入根目录（不写 localStorage） */
      get: () => readImportRoot(),
      /** 重新读取并刷新模型列表 */
      refresh: () => refreshImportRoot(),
      /**
       * 选择导入根目录（实际写入由后端 config.json 完成，前端不缓存）→ 刷新模型列表。
       * 供外壳/自动化调用；产品 UI 由 `ui/importRootPanel.js` 承担。
       * @returns {Promise<string|null>}
       */
      async pick() {
        if (!bridge || typeof bridge.pickImportRoot !== 'function') {
          throw new Error('当前外壳不支持设置导入根目录');
        }
        await bridge.pickImportRoot();
        return refreshImportRoot();
      },
      /**
       * 恢复默认导入落点（清空 importRoot）→ 刷新模型列表。
       * @returns {Promise<string|null>} 清空后恒为 null
       */
      async clear() {
        if (!bridge || typeof bridge.clearImportRoot !== 'function') {
          throw new Error('当前外壳不支持设置导入根目录');
        }
        await bridge.clearImportRoot();
        return refreshImportRoot();
      }
    },

    // —— 聊天（C-BUBBLE@1 / C-CHAT-BUS@1）：供调试与验收断言 ——
    chat: {
      /** 气泡层实例（可断言 DOM / show / hide） */
      bubble: chatBubble,
      /** 内存聊天历史副本 */
      history: () => chatController.history(),
      /** 打开悬浮聊天输入条 */
      openInput() {
        try {
          const p = bridge.openChatInputWindow();
          return (p && typeof p.catch === 'function') ? p.catch(() => false) : Promise.resolve(!!p);
        } catch (_) {
          return Promise.resolve(false);
        }
      }
    },

    showToast
  };

  // —— 穿透初始状态 ——
  // Electron（mousemove 转发）/ Tauri（光标轮询）：均默认进入穿透态，交互层在悬停命中时开启可点。
  // 其它外壳（浏览器等）不具备悬停探测能力：改为常驻可点。
  applyInteractiveMode(interaction.isAutoPenetration());

  // ---------------- 启动即报 + 兜底周期（C-WINDOW-BUS@1） ----------------
  // 导入根目录 / 外部模型目录属 PetState 字段，启动时各读一次（失败保持默认值）
  importRootCache = await readImportRoot();
  await refreshExternalDirsCache();

  // 运行时已就绪（模型恢复与交互层建立完成）→ 设置窗口据此解除「桌宠未就绪」禁用态
  petRuntime.ready = true;
  requestPetStateReport(true);

  // ---------------- 桌宠右键菜单（打开设置 / 退出） ----------------
  // 仅在桌面运行时启用（浏览器预览跳过）；只响应 contextmenu，不与左键双击/拖拽/齿轮 FAB 冲突。
  if (bridge.isDesktop) {
    try {
      petContextMenu = createPetContextMenu({
        onOpenSettings: () => {
          try { bridge.openSettingsWindow(); } catch (err) {
            console.warn('[main] 右键菜单打开设置失败:', err);
          }
        },
        onQuit: () => {
          try { bridge.quit(); } catch (err) {
            console.warn('[main] 右键菜单退出失败:', err);
          }
        }
      });
      // 右键桌宠任意位置 → 阻止系统默认菜单并弹出自定义菜单
      document.addEventListener('contextmenu', (event) => {
        try { event.preventDefault(); } catch (_) { /* 忽略 */ }
        if (petContextMenu) petContextMenu.show(event.clientX, event.clientY);
      });
    } catch (err) {
      console.warn('[main] 初始化右键菜单失败（已降级为无右键菜单）:', err);
      petContextMenu = null;
    }
  }


  // 兜底周期：无论是否有显式变化，每 2s 上报一次完整快照（契约建议；窗口总线不可用时为空转）
  const petStateFallbackTimer = windowBusEnabled
    ? setInterval(() => { requestPetStateReport(true); }, PET_STATE_FALLBACK_MS)
    : 0;

  // —— 窗口尺寸变化：重新适配所有实例 + 重建雨滴 ——
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      try {
        if (typeof modelLoader.refreshFitAll === 'function') {
          modelLoader.refreshFitAll({ preservePosition: true });
        } else {
          // 旧版 modelLoader（无多实例 API）降级路径
          modelLoader.refreshFit({ preservePosition: true });
        }
      } catch (err) {
        console.warn('[main] 重新适配模型失败:', err);
      }
      if (rainReady && rain && typeof rain.resizeRain === 'function') {
        try {
          rain.resizeRain();
        } catch (err) {
          console.warn('[main] 重建雨滴失败:', err);
        }
      }
      if (effectsReady && effects && typeof effects.resizeEffects === 'function') {
        try {
          effects.resizeEffects();
        } catch (err) {
          console.warn('[main] 重建特效粒子失败:', err);
        }
      }
    });
  });

  // —— 退出前：实例位置立即落盘 + 雨效资源清理（停止绘制/音频/清画布） ——
  window.addEventListener('beforeunload', () => {
    // 停止 PetState 兜底上报与命令订阅（避免窗口销毁后再触发 IPC）
    if (petStateFallbackTimer) {
      clearInterval(petStateFallbackTimer);
    }
    if (petStateReportTimer) {
      clearTimeout(petStateReportTimer);
      petStateReportTimer = 0;
    }
    try {
      unsubscribeSettingsCommand();
    } catch (err) {
      console.warn('[main] 注销设置命令订阅失败:', err);
    }
    try {
      chatController.stop();
    } catch (err) {
      console.warn('[main] 停止聊天协调器失败:', err);
    }
    try {
      chatBubble.destroy();
    } catch (err) {
      console.warn('[main] 销毁气泡层失败:', err);
    }
    try {
      if (petContextMenu) petContextMenu.destroy();
      petContextMenu = null;
    } catch (err) {
      console.warn('[main] 销毁右键菜单失败:', err);
    }
    try {
      if (startupHint) startupHint.destroy();
      startupHint = null;
    } catch (err) {
      console.warn('[main] 销毁启动提示失败:', err);
    }
    try {
      if (instanceStore) instanceStore.persistNow();
    } catch (err) {
      console.warn('[main] 退出前持久化实例失败:', err);
    }
    if (rain && typeof rain.destroyRain === 'function') {
      try {
        rain.destroyRain();
      } catch (err) {
        console.warn('[main] 退出前清理雨效失败:', err);
      }
    }
    if (effects && typeof effects.destroyEffects === 'function') {
      try {
        effects.destroyEffects();
      } catch (err) {
        console.warn('[main] 退出前清理氛围特效失败:', err);
      }
    }
  });

  console.info(
    `[MoeDesktopPet] 渲染前端就绪 · runtime=${bridge.runtime} · 模型数=${catalog.length}` +
    ` · 实例数=${instanceStore ? instanceStore.list().length : modelLoader.getInstances().length}` +
    ` · 雨效=${rainReady ? (rainConfig.enabled ? rainConfig.level : 'off') : 'unavailable'}` +
    ` · 特效=${effectsReady ? (effectsConfig.enabled && effectsConfig.kind !== 'none' ? effectsConfig.kind : 'off') : 'unavailable'}`
  );
}

function describeModel(model) {
  try {
    const settings = (model && model.internalModel && model.internalModel.settings) || {};
    return settings.name || '未命名模型';
  } catch (_) {
    return '未命名模型';
  }
}

/**
 * 切换模型并更新 UI / 持久化。
 *
 * 语义（C-MODEL-INSTANCES@1）：`loadModel()` 在已有实例时**替换活动实例的模型**——
 * 因此本函数保持既有「点击列表=切换」心智，同时保留活动实例的位置与 id。
 *
 * @param {string} url 模型 URL（原始或已解析）
 * @param {object|null} modelMeta 清单条目（取 name）
 * @param {boolean} fromExternal 为 true 时不弹「已切换」toast（由调用方统一提示）
 * @param {string} [instanceId] 「显示模型」里选中的实例 id；缺省/无效 → 沿用当前活动实例
 * @returns {Promise<string|null>} 解析后的模型 URL
 */
async function switchTo(url, modelMeta, fromExternal, instanceId) {
  if (!url) return null;
  // 只替换「显示模型」中选中的实例：显式把活动实例切到该 id，再走 loadModel 的替换语义。
  // 不传/实例已不存在 → 保持旧行为（替换当前活动实例），避免误伤其它实例。
  const targetId = typeof instanceId === 'string' ? instanceId.trim() : '';
  if (targetId) {
    try {
      if (typeof modelLoader.getInstance === 'function' && modelLoader.getInstance(targetId)) {
        modelLoader.setActiveInstance(targetId);
      } else {
        console.warn(`[main] switchTo 指定的实例不存在，沿用当前活动实例：${targetId}`);
      }
    } catch (err) {
      console.warn('[main] switchTo 切换目标实例失败，沿用当前活动实例:', err);
    }
  }
  const resolved = resolveModelUrl(url);
  // R3-3：一并把目标模型的原始路径交给 modelLoader，替换活动实例时同步更新实例 rawUrl
  // （缺省/不可持久化 → undefined，由 modelLoader 保留旧值并告警）
  const rawUrl = pickSwitchRawUrl(url, modelMeta, resolved);
  await modelLoader.loadModel(resolved, { rawUrl });
  storeNumber(LS.modelUrl, resolved);
  // 切换成功后立即落盘：实例 rawUrl 已指向新模型，让重启恢复与新模型一致（R3-3）
  try {
    persistInstancesNow();
  } catch (err) {
    console.warn('[main] 切换模型后持久化实例失败:', err);
  }
  const meta = modelMeta || { name: resolved };
  const kind = modelLoader.getModelKind();   // 运行时判定的 Cubism 版本
  setPetStatus(`已加载：${meta.name}（${kind}）`);
  // 活动实例的模型（及运行时类型）已变化 → 触发状态上报（设置窗口回显）
  refreshInstancePanel();
  if (!fromExternal) showToast(`已切换：${meta.name}（${kind}）`);
  return resolved;
}

/**
 * 通过外壳导入模型（Tauri：复制进 `importRoot ?? exe/models`；Electron：复制进内置 models/）。
 *  - 成功：把返回的 {id,name,url,type,source} 并入当前清单并刷新列表 → **替换活动实例的模型**
 *    （决策 D1）→ 提示成功；若实际目录名与显示名不同（同名副本 `lafei (2)`）额外提示「已保存为」；
 *  - 取消：提示「已取消导入」；
 *  - 失败：展示 error 信息；
 *  - 外壳不具备 importModel 能力：提示不支持（按钮侧亦不渲染）。
 *
 * 说明：bridge.importModel 对「用户取消」与「内部失败」均以 null 返回，
 * 因此 null 统一按「已取消导入」处理；若外壳将来改为抛错，则在此展示 error。
 *
 * @returns {Promise<{ok:boolean, reason?:string, model?:object, error?:Error}>}
 */
async function importModelFlow() {
  if (!bridge.capabilities.importModel) {
    showToast('当前外壳不支持导入');
    return { ok: false, reason: 'unsupported' };
  }

  let imported;
  try {
    imported = await bridge.importModel();
  } catch (err) {
    // 外壳在导入过程中抛出异常（选择器/拷贝/解析失败等）
    showToast('导入模型失败：' + (err && err.message ? err.message : err));
    return { ok: false, reason: 'error', error: err };
  }

  if (!imported || !imported.url) {
    // 用户取消（或外壳内部失败但未抛错）→ 明确提示取消
    showToast('已取消导入');
    return { ok: false, reason: 'cancelled' };
  }

  const [normalized] = normalizeList([imported], 'imported');
  if (!normalized) {
    showToast('导入的模型信息无效');
    return { ok: false, reason: 'invalid' };
  }

  // 1) 并入当前模型清单（appendModel 内部会触发 PetState 上报）
  const app = window.petApp;
  if (app && typeof app.appendModel === 'function') {
    app.appendModel(normalized);
  }

  // 2) 替换活动实例的模型（决策 D1）
  //    fromExternal=true 抑制 switchTo 自身的 toast，改由本流程统一给出「导入成功」提示
  await switchTo(normalized.url, normalized, true);

  // 3) 同名副本（实际目录名 ≠ 显示名）时明确告知落盘名
  const savedAs = (imported && imported.id && imported.name && imported.id !== imported.name)
    ? String(imported.id)
    : '';
  const statusText = `导入成功：${normalized.name}${savedAs ? `（已保存为 ${savedAs}）` : ''}`;
  setPetStatus(statusText);
  notifyPetStateChanged(false);
  showToast(statusText);
  return { ok: true, model: normalized };
}

/**
 * 删除模型流程（Tauri：删除 exe 同级 models/<模型>，或导入根目录/外部根内模型目录）。
 * 前置：设置窗口（通用页签）已做「二次确认」（两段式防误删）。
 *
 * 删除成功后：
 *   1) 重新加载清单（get_model_list 已不含该目录）→ 列表与磁盘一致；
 *   2) 若删除的是当前正加载的模型 → 切换到列表首个可用模型（无则提示）。
 *
 * @param {object} model 被删模型（{ id, name, url, source }）
 * @returns {Promise<{ok:boolean, reason?:string, error?:Error}>}
 */
async function deleteModelFlow(model) {
  if (!bridge.capabilities.deleteModel) {
    showToast('当前外壳不支持删除模型');
    return { ok: false, reason: 'unsupported' };
  }
  // 优先传「原始磁盘路径」（rawUrl）：Rust 侧据此解析模型目录。
  // 注意：绝不能用 resolveModelUrl 后的 url（Tauri 下已被转成 asset:// 协议地址，
  // Rust 侧无法定位磁盘目录 → 删除必然失败）。缺失时回退目录名 id / 原始 url。
  const key = model && (model.rawUrl || model.id || model.url);
  if (!key) {
    showToast('无法确定要删除的模型');
    return { ok: false, reason: 'invalid' };
  }

  let ok = false;
  try {
    ok = await bridge.deleteModel(key);
  } catch (err) {
    showToast('删除模型失败：' + (err && err.message ? err.message : err));
    return { ok: false, reason: 'error', error: err };
  }
  if (!ok) {
    showToast('删除模型失败（目录可能被占用或不允许删除）');
    return { ok: false, reason: 'failed' };
  }

  const app = window.petApp;

  // 1) 重新加载清单（catalog 就地更新，被删模型不再出现）
  if (app && typeof app.refreshModelList === 'function') {
    try { await app.refreshModelList(); } catch (err) { console.warn('[main] 删除后刷新清单失败:', err); }
  }

  // 2) 若删除的是当前加载模型 → 切换到首个可用模型
  const stored = readStoredRaw(LS.modelUrl) || '';
  if (model.url && stored === model.url) {
    const list = (app && typeof app.getModels === 'function') ? app.getModels() : [];
    const next = list[0];
    if (next && next.url) {
      try {
        await switchTo(next.url, next, true);
      } catch (err) {
        console.warn('[main] 删除后切换模型失败:', err);
      }
    } else {
      setPetStatus('已删除模型，当前无可用模型');
      notifyPetStateChanged(false);
    }
  }

  showToast(`已删除模型：${model.name || key}`);
  return { ok: true };
}

/**
 * 应用「自动穿透 / 常驻可点」模式。
 * 同时把生效值写入 `petRuntime`（PetState.interactiveAuto 的数据源）并触发状态上报。
 * @param {boolean} auto true = 悬停自动穿透
 */
function applyInteractiveMode(auto) {
  const interaction = window.petApp && window.petApp.interaction;
  // Electron 经 mousemove 转发、Tauri 经光标轮询，均支持「悬停自动穿透」
  const supported = !!(bridge.canForwardMouseMove || bridge.canPollCursor);
  // 实际生效模式：外壳不支持悬停探测时恒为「常驻可点」
  petRuntime.interactiveAuto = !!auto && supported;

  if (auto && supported) {
    if (interaction) interaction.setAutoPenetration(true);
    // 初始进入穿透态；随后由（Electron）mousemove 或（Tauri）光标轮询命中时开启可点
    bridge.setInteractive(false);
  } else {
    if (interaction) interaction.setAutoPenetration(false);
    // 常驻可点（外壳不具备悬停探测能力时的安全默认）
    bridge.setInteractive(true);
  }
  // 交互模式属于 PetState 字段 → 触发一次状态上报
  notifyPetStateChanged(false);
}

// ---------------- 引导 ----------------

start().catch((err) => {
  console.error('[MoeDesktopPet] 启动失败:', err);
  const detail = err && err.message ? err.message : String(err);
  showToast(t('main.boot.failed', { error: detail }, '桌宠前端启动失败：{error}'));
  const status = document.getElementById('boot-status');
  if (status) {
    status.textContent = t('main.boot.failed', { error: detail }, '桌宠前端启动失败：{error}');
    status.classList.remove('hidden');
    status.classList.add('error');
  }
});