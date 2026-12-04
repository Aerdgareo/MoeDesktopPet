/**
 * pomodoroTab.js —— 设置窗口「番茄钟」页签
 *
 * 职责（对应需求 R2.1–R2.6）：
 *  - 配置工作 / 休息时长（分钟），默认 25 / 5，非法值拒绝并提示；
 *  - 开始 / 暂停 / 重置，按钮状态与后端状态机保持一致（幂等由后端保证）；
 *  - 订阅 C-POMODORO@1 的 `pomodoro-changed` 实时渲染剩余时间与阶段；
 *  - 订阅 C-POMODORO-NOTIFY@1 的 `pomodoro-complete`，在设置窗口打开时用 WebAudio
 *    播放短促提示音（系统通知由后端负责，关窗时仍生效）；
 *  - 时长配置一律经后端命令持久化（C-CONFIG@2.pomodoro），**禁止写 localStorage**；
 *  - 后端能力缺失时降级为只读提示（R4.3），不影响其它页签。
 *
 * 契约：实现 C-SETTINGS-PAGE@1 的页签导出签名：
 *   export function createPomodoroTab(container, deps = { bridge: object }): { dispose(): void }
 *
 * 依赖的 bridge 方法（C-BRIDGE-RUNTIME@1）：
 *   getPomodoroState / getPomodoroConfig / setPomodoroConfig
 *   pomodoroStart / pomodoroPause / pomodoroReset
 *   onPomodoroChanged / onPomodoroComplete
 *
 * i18n（R14.2）：静态文案挂 `data-i18n`（由宿主 applyI18n 更新），动态文案
 * （阶段 / 剩余时间 / 状态行）经 `pomodoro.*` 消息表按当前语言渲染；
 * 语言变化时本组件重新渲染，确保英文界面无中文残留。
 */

import { t, applyI18n, onLanguageChange } from '../i18n/index.js';
import './i18n.pomodoro.js';

/** 页签样式注入点 id（幂等注入，避免重复渲染时叠加规则） */
const STYLE_ID = 'pt-pomodoro-style';

/** 默认工作时长（分钟） */
const DEFAULT_WORK_MINUTES = 25;

/** 默认休息时长（分钟） */
const DEFAULT_BREAK_MINUTES = 5;

/** 工作时长合法区间（含端点） */
const WORK_MIN = 1;
const WORK_MAX = 180;

/** 休息时长合法区间（含端点） */
const BREAK_MIN = 1;
const BREAK_MAX = 60;

/** 依赖到 bridge 的番茄钟方法（缺任一即视为能力不可用，降级） */
const REQUIRED_METHODS = [
  'getPomodoroState',
  'getPomodoroConfig',
  'setPomodoroConfig',
  'pomodoroStart',
  'pomodoroPause',
  'pomodoroReset',
  'onPomodoroChanged',
  'onPomodoroComplete'
];

/**
 * 防御式取词：`pomodoro.*` 缺失时回退内置中文，永不返回 undefined。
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
  return params && typeof params === 'object'
    ? fallback.replace(/\{(\w+)\}/g, (whole, name) => (
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
    ))
    : fallback;
}

/** 内置中文回退（i18n 缺失 / 取词异常时使用） */
const TEXT = {
  workLabel: '工作时长（分钟，1–180）',
  breakLabel: '休息时长（分钟，1–60）',
  save: '保存时长',
  start: '开始',
  pause: '暂停',
  reset: '重置',
  phaseIdle: '待开始',
  phaseWork: '专注中',
  phaseWorkPaused: '专注（已暂停）',
  phaseBreak: '休息中',
  phaseBreakPaused: '休息（已暂停）',
  saveOk: '已保存时长配置',
  saveFail: '保存失败：后端拒绝了该配置',
  unavailable: '番茄钟不可用：后端未提供计时能力',
  statusIdle: '设置时长后点击「开始」进入专注'
};

/** 创建带类名与可选文本的元素 */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === 'string') node.textContent = text;
  return node;
}

/** 把任意异常转为可读文案 */
function toErrorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return String(err);
}

/**
 * 严格解析非负整数输入：仅接受纯数字串（含前后空白），否则返回 null。
 * 用于区分「非法输入」与「0」。
 *
 * @param {string} raw
 * @returns {number|null}
 */
function parseIntStrict(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : null;
}

/** 把秒数格式化为 mm:ss（负数按 0 处理） */
function formatRemaining(totalSec) {
  const safe = Math.max(0, Math.floor(Number(totalSec) || 0));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
}

/** 依据后端状态推导阶段文案（按当前语言） */
function phaseText(state) {
  const running = state && state.running === true;
  const phase = state && state.phase;
  if (phase === 'work') {
    return running
      ? tr('pomodoro.phase.work', TEXT.phaseWork)
      : tr('pomodoro.phase.workPaused', TEXT.phaseWorkPaused);
  }
  if (phase === 'break') {
    return running
      ? tr('pomodoro.phase.break', TEXT.phaseBreak)
      : tr('pomodoro.phase.breakPaused', TEXT.phaseBreakPaused);
  }
  return tr('pomodoro.phase.idle', TEXT.phaseIdle);
}

/** 注入本页签专用样式（幂等） */
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ID;
  // 颜色一律消费 C-THEME@1.5 主题变量（settings.css 定义），括号内保留原值作为
  // fallback（变量缺失时的安全兜底）。变量到位后 dark/beige 自动切换，无需 JS 改色。
  style.textContent = [
    '.pt-root { display: flex; flex-direction: column; gap: 18px; padding: 16px; color: var(--text, #333); }',
    '.pt-config { display: flex; flex-wrap: wrap; gap: 14px; align-items: flex-end; }',
    '.pt-field { display: flex; flex-direction: column; gap: 5px; font-size: 13px; color: var(--text-dim, #555); }',
    '.pt-field input { width: 96px; padding: 6px 8px; border: 1px solid var(--input-border, #cfcfcf); border-radius: 6px; background: var(--input-bg, #fff); color: var(--text, #333); font-size: 14px; }',
    '.pt-timer { text-align: center; padding: 20px 16px; background: var(--pt-timer-bg, #f6f7fb); border-radius: 12px; }',
    '.pt-phase { font-size: 15px; color: var(--pt-status, #666); margin-bottom: 10px; }',
    '.pt-remaining { font-size: 48px; font-weight: 600; letter-spacing: 2px; font-variant-numeric: tabular-nums; color: var(--text, #333); }',
    '.pt-controls { display: flex; gap: 12px; justify-content: center; }',
    '.pt-btn { padding: 7px 18px; border: 1px solid var(--pt-btn-border, #d0d0d0); border-radius: 6px; background: var(--pt-btn-bg, #fff); color: var(--text, #333); font-size: 14px; cursor: pointer; }',
    '.pt-btn:hover:not(:disabled) { background: var(--btn-bg-hover, #f0f2f7); }',
    '.pt-btn:disabled { opacity: 0.45; cursor: not-allowed; }',
    '.pt-btn.pt-primary { border-color: var(--pt-primary, #5b8def); color: var(--text, #2f5fce); }',
    '.pt-status { min-height: 18px; font-size: 13px; color: var(--pt-status, #888); }',
    '.pt-status[data-error="true"] { color: var(--pt-error, #d9463e); }',
    '.pt-unavailable { padding: 28px 16px; text-align: center; color: var(--pt-status, #999); font-size: 14px; }'
  ].join('\n');

  (document.head || document.documentElement).appendChild(style);
}

/**
 * 创建番茄钟页签。
 *
 * @param {HTMLElement} container 设置页 `#tab-pomodoro` 空容器
 * @param {{ bridge?: object }} [deps] 依赖，bridge 为 C-BRIDGE-RUNTIME@1 统一桥
 * @returns {{ dispose: () => void }}
 */
export function createPomodoroTab(container, deps) {
  const options = deps || {};
  const bridge = options.bridge || null;

  // 无容器：返回空实现，避免调用方崩溃
  if (!container || typeof container.appendChild !== 'function') {
    return { dispose() {} };
  }

  ensureStyle();

  /** 能力探测：所有必需方法均存在才视为可用（R4.3 降级） */
  const available = !!bridge && REQUIRED_METHODS.every(function check(name) {
    return typeof bridge[name] === 'function';
  });

  let destroyed = false;
  /** 取消订阅函数集合 */
  const unsubscribers = [];
  /** 当前后端状态（用于保存后回退校验，可选） */
  let currentState = null;
  /** 音频上下文（懒创建，首次用户交互后可用） */
  let audioCtx = null;

  // ---------------- DOM 构建 ----------------

  const root = el('div', 'pt-root');

  // 时长配置区
  const configRow = el('div', 'pt-config');

  const workField = el('label', 'pt-field');
  const workLabelText = el('span', null, tr('pomodoro.workLabel', TEXT.workLabel));
  workLabelText.setAttribute('data-i18n', 'pomodoro.workLabel');
  workField.appendChild(workLabelText);
  const workInput = el('input');
  workInput.type = 'number';
  workInput.min = String(WORK_MIN);
  workInput.max = String(WORK_MAX);
  workInput.step = '1';
  workInput.value = String(DEFAULT_WORK_MINUTES);
  workInput.setAttribute('data-role', 'work-input');
  workField.appendChild(workInput);

  const breakField = el('label', 'pt-field');
  const breakLabelText = el('span', null, tr('pomodoro.breakLabel', TEXT.breakLabel));
  breakLabelText.setAttribute('data-i18n', 'pomodoro.breakLabel');
  breakField.appendChild(breakLabelText);
  const breakInput = el('input');
  breakInput.type = 'number';
  breakInput.min = String(BREAK_MIN);
  breakInput.max = String(BREAK_MAX);
  breakInput.step = '1';
  breakInput.value = String(DEFAULT_BREAK_MINUTES);
  breakInput.setAttribute('data-role', 'break-input');
  breakField.appendChild(breakInput);

  const saveBtn = el('button', 'pt-btn', tr('pomodoro.save', TEXT.save));
  saveBtn.type = 'button';
  saveBtn.setAttribute('data-role', 'save-config');
  saveBtn.setAttribute('data-i18n', 'pomodoro.save');

  configRow.appendChild(workField);
  configRow.appendChild(breakField);
  configRow.appendChild(saveBtn);

  // 计时显示区
  const timerBox = el('div', 'pt-timer');
  const phaseLabel = el('div', 'pt-phase', tr('pomodoro.phase.idle', TEXT.phaseIdle));
  phaseLabel.setAttribute('data-role', 'phase');
  const remainingLabel = el('div', 'pt-remaining', formatRemaining(DEFAULT_WORK_MINUTES * 60));
  remainingLabel.setAttribute('data-role', 'remaining');
  timerBox.appendChild(phaseLabel);
  timerBox.appendChild(remainingLabel);

  // 控制区
  const controls = el('div', 'pt-controls');
  const startBtn = el('button', 'pt-btn pt-primary', tr('pomodoro.start', TEXT.start));
  startBtn.type = 'button';
  startBtn.setAttribute('data-role', 'start');
  startBtn.setAttribute('data-i18n', 'pomodoro.start');
  const pauseBtn = el('button', 'pt-btn', tr('pomodoro.pause', TEXT.pause));
  pauseBtn.type = 'button';
  pauseBtn.setAttribute('data-role', 'pause');
  pauseBtn.setAttribute('data-i18n', 'pomodoro.pause');
  const resetBtn = el('button', 'pt-btn', tr('pomodoro.reset', TEXT.reset));
  resetBtn.type = 'button';
  resetBtn.setAttribute('data-role', 'reset');
  resetBtn.setAttribute('data-i18n', 'pomodoro.reset');
  controls.appendChild(startBtn);
  controls.appendChild(pauseBtn);
  controls.appendChild(resetBtn);

  // 状态提示区
  const statusLabel = el(
    'div',
    'pt-status',
    available
      ? tr('pomodoro.statusIdle', TEXT.statusIdle)
      : tr('pomodoro.unavailable', TEXT.unavailable)
  );
  statusLabel.setAttribute('data-role', 'status');
  statusLabel.setAttribute('data-error', 'false');

  root.appendChild(configRow);
  root.appendChild(timerBox);
  root.appendChild(controls);
  root.appendChild(statusLabel);
  container.appendChild(root);

  // ---------------- 渲染 ----------------

  /**
   * 最近一次状态行的 i18n key（语言切换时按新语言重绘）。
   * 动态错误（含后端原文）不设 key，切换语言时保持原样。
   */
  let lastStatusKey = available ? 'pomodoro.statusIdle' : 'pomodoro.unavailable';
  let lastStatusParams = null;
  let lastStatusError = false;

  /** 更新状态提示文案；isError=true 时标红（动态文案，语言切换时保持原文） */
  function setStatus(message, isError) {
    lastStatusKey = null;
    lastStatusParams = null;
    lastStatusError = isError === true;
    statusLabel.textContent = message;
    statusLabel.setAttribute('data-error', isError ? 'true' : 'false');
  }

  /**
   * 以 i18n key 更新状态行（语言切换时自动重译）。
   * @param {string} key
   * @param {string} fallback 内置中文回退
   * @param {Record<string, string|number>|null} [params]
   * @param {boolean} [isError]
   */
  function setStatusKey(key, fallback, params, isError) {
    lastStatusKey = key;
    lastStatusParams = params || null;
    lastStatusError = isError === true;
    statusLabel.textContent = tr(key, fallback, params || undefined);
    statusLabel.setAttribute('data-error', isError === true ? 'true' : 'false');
  }

  /** 语言变化后重绘动态文案（阶段 / 状态行） */
  function refreshLocalizedState() {
    if (destroyed) return;
    applyI18n(root);
    if (currentState) {
      phaseLabel.textContent = phaseText(currentState);
    } else {
      phaseLabel.textContent = tr('pomodoro.phase.idle', TEXT.phaseIdle);
    }
    if (lastStatusKey) {
      statusLabel.textContent = tr(lastStatusKey, statusLabel.textContent, lastStatusParams || undefined);
      statusLabel.setAttribute('data-error', lastStatusError ? 'true' : 'false');
    }
  }

  /** 按后端状态渲染阶段、剩余时间与按钮可用性 */
  function renderState(state) {
    if (!state || typeof state !== 'object') return;
    currentState = state;

    const running = state.running === true;
    phaseLabel.textContent = phaseText(state);
    remainingLabel.textContent = formatRemaining(state.remainingSec);

    // 运行中禁用「开始」、暂停中禁用「暂停」（与后端幂等语义一致）
    startBtn.disabled = running;
    pauseBtn.disabled = !running;
    resetBtn.disabled = false;
  }

  /** 从后端拉取一次当前状态并渲染 */
  async function refreshState() {
    if (!available || destroyed) return;
    try {
      const state = await bridge.getPomodoroState();
      if (destroyed) return;
      if (state && typeof state === 'object') renderState(state);
    } catch (err) {
      console.warn('[pomodoroTab] 读取番茄钟状态失败:', err);
    }
  }

  /** 从后端拉取时长配置并填充输入框（保持默认值不覆盖用户已编辑值） */
  async function loadConfig() {
    if (!available || destroyed) return;
    try {
      const cfg = await bridge.getPomodoroConfig();
      if (destroyed || !cfg || typeof cfg !== 'object') return;
      if (Number.isInteger(cfg.workMinutes)) workInput.value = String(cfg.workMinutes);
      if (Number.isInteger(cfg.breakMinutes)) breakInput.value = String(cfg.breakMinutes);
      // 初始 idle 时以工作时长作为剩余时间展示
      if (!currentState) {
        remainingLabel.textContent = formatRemaining(
          (Number.isInteger(cfg.workMinutes) ? cfg.workMinutes : DEFAULT_WORK_MINUTES) * 60
        );
      }
    } catch (err) {
      console.warn('[pomodoroTab] 读取番茄钟配置失败:', err);
    }
  }

  // ---------------- 提醒音（WebAudio，无外部依赖） ----------------

  /** 懒创建 AudioContext（浏览器策略：需用户手势后才可发声） */
  function ensureAudioContext() {
    if (audioCtx) return audioCtx;
    const Ctor = (typeof window !== 'undefined')
      && (window.AudioContext || window.webkitAudioContext);
    if (!Ctor) return null;
    try {
      audioCtx = new Ctor();
    } catch (err) {
      console.warn('[pomodoroTab] 创建音频上下文失败:', err);
      audioCtx = null;
    }
    return audioCtx;
  }

  /** 用户交互时尝试恢复音频上下文（失败静默） */
  function resumeAudio() {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    if (typeof ctx.resume === 'function' && ctx.state === 'suspended') {
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(function noop() {});
      } catch (err) {
        console.warn('[pomodoroTab] 恢复音频上下文失败:', err);
      }
    }
  }

  /** 播放两音短促提示音；任何失败均静默，不影响计时（R4.3） */
  function playChime() {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    try {
      if (typeof ctx.resume === 'function' && ctx.state === 'suspended') {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(function noop() {});
      }
      const now = ctx.currentTime;
      const tones = [880, 1174.66];
      for (let i = 0; i < tones.length; i += 1) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const startAt = now + i * 0.18;
        osc.type = 'sine';
        osc.frequency.value = tones[i];
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(0.2, startAt + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(startAt + 0.24);
      }
    } catch (err) {
      console.warn('[pomodoroTab] 播放提示音失败:', err);
    }
  }

  // ---------------- 事件处理 ----------------

  /** 保存时长配置：先本地校验，再交后端持久化 */
  async function handleSave() {
    if (!available || destroyed) return;

    const work = parseIntStrict(workInput.value);
    if (work === null || work < WORK_MIN || work > WORK_MAX) {
      setStatusKey('pomodoro.invalidWork', '工作时长须为 1–180 的整数', null, true);
      return;
    }
    const rest = parseIntStrict(breakInput.value);
    if (rest === null || rest < BREAK_MIN || rest > BREAK_MAX) {
      setStatusKey('pomodoro.invalidBreak', '休息时长须为 1–60 的整数', null, true);
      return;
    }

    try {
      const ok = await bridge.setPomodoroConfig({ workMinutes: work, breakMinutes: rest });
      if (destroyed) return;
      if (ok === true) {
        setStatusKey('pomodoro.saveOk', TEXT.saveOk, null, false);
        await refreshState();
      } else {
        setStatusKey('pomodoro.saveFail', TEXT.saveFail, null, true);
      }
    } catch (err) {
      if (!destroyed) setStatusKey('pomodoro.saveError', '保存失败：{error}', { error: toErrorMessage(err) }, true);
    }
  }

  /** 开始（运行中重复点击由后端幂等处理，前端按钮已置灰） */
  async function handleStart() {
    if (!available || destroyed) return;
    resumeAudio();
    try {
      const state = await bridge.pomodoroStart();
      if (destroyed) return;
      if (state && typeof state === 'object') renderState(state);
      else await refreshState();
    } catch (err) {
      if (!destroyed) setStatusKey('pomodoro.startError', '开始失败：{error}', { error: toErrorMessage(err) }, true);
    }
  }

  /** 暂停 */
  async function handlePause() {
    if (!available || destroyed) return;
    try {
      const state = await bridge.pomodoroPause();
      if (destroyed) return;
      if (state && typeof state === 'object') renderState(state);
      else await refreshState();
    } catch (err) {
      if (!destroyed) setStatusKey('pomodoro.pauseError', '暂停失败：{error}', { error: toErrorMessage(err) }, true);
    }
  }

  /** 重置 */
  async function handleReset() {
    if (!available || destroyed) return;
    try {
      const state = await bridge.pomodoroReset();
      if (destroyed) return;
      if (state && typeof state === 'object') renderState(state);
      else await refreshState();
    } catch (err) {
      if (!destroyed) setStatusKey('pomodoro.resetError', '重置失败：{error}', { error: toErrorMessage(err) }, true);
    }
  }

  /** 后端 tick / 命令后推送的状态变化 */
  function handleChanged(state) {
    if (destroyed) return;
    renderState(state);
  }

  /** 阶段归零：播提示音 + 更新提示文案（系统通知由后端负责） */
  function handleComplete(event) {
    if (destroyed) return;
    playChime();
    const finished = event && event.finishedPhase;
    if (finished === 'work') {
      setStatusKey('pomodoro.workDone', '专注完成，休息一下吧', null, false);
    } else if (finished === 'break') {
      setStatusKey('pomodoro.breakDone', '休息结束，开始下一轮专注吧', null, false);
    } else {
      setStatusKey('pomodoro.stageDone', '本阶段已完成', null, false);
    }
  }

  saveBtn.addEventListener('click', handleSave);
  startBtn.addEventListener('click', handleStart);
  pauseBtn.addEventListener('click', handlePause);
  resetBtn.addEventListener('click', handleReset);

  // i18n：语言变化时重译静态标签与动态阶段/状态行（订阅随 dispose 释放）
  let unsubscribeLanguage = null;
  try {
    unsubscribeLanguage = onLanguageChange(() => refreshLocalizedState());
  } catch (err) {
    console.warn('[pomodoroTab] 订阅语言变化失败:', err);
    unsubscribeLanguage = null;
  }

  // ---------------- 初始化 ----------------

  if (available) {
    // 初始按钮态：未运行 → 开始可点、暂停不可点
    startBtn.disabled = false;
    pauseBtn.disabled = true;

    // 订阅（失败则降级不做实时更新，但仍保留命令式操作能力）
    try {
      const offChanged = bridge.onPomodoroChanged(handleChanged);
      if (typeof offChanged === 'function') unsubscribers.push(offChanged);
    } catch (err) {
      console.warn('[pomodoroTab] 订阅 pomodoro-changed 失败:', err);
    }
    try {
      const offComplete = bridge.onPomodoroComplete(handleComplete);
      if (typeof offComplete === 'function') unsubscribers.push(offComplete);
    } catch (err) {
      console.warn('[pomodoroTab] 订阅 pomodoro-complete 失败:', err);
    }

    // 异步拉取初始配置与状态（不阻塞页面挂载）
    loadConfig()
      .then(refreshState)
      .catch(function onInitError(err) {
        console.warn('[pomodoroTab] 初始化失败:', err);
      });
  } else {
    // 降级：禁用全部控件，显示不可用提示
    workInput.disabled = true;
    breakInput.disabled = true;
    saveBtn.disabled = true;
    startBtn.disabled = true;
    pauseBtn.disabled = true;
    resetBtn.disabled = true;
    setStatusKey('pomodoro.unavailable', TEXT.unavailable, null, true);
  }

  // ---------------- 清理 ----------------

  /** 取消订阅、移除监听、释放音频上下文并卸载 DOM */
  function dispose() {
    if (destroyed) return;
    destroyed = true;

    if (typeof unsubscribeLanguage === 'function') {
      try {
        unsubscribeLanguage();
      } catch (err) {
        console.warn('[pomodoroTab] 取消语言订阅失败:', err);
      }
      unsubscribeLanguage = null;
    }

    for (let i = 0; i < unsubscribers.length; i += 1) {
      try {
        unsubscribers[i]();
      } catch (err) {
        console.warn('[pomodoroTab] 取消订阅失败:', err);
      }
    }
    unsubscribers.length = 0;

    saveBtn.removeEventListener('click', handleSave);
    startBtn.removeEventListener('click', handleStart);
    pauseBtn.removeEventListener('click', handlePause);
    resetBtn.removeEventListener('click', handleReset);

    if (audioCtx && typeof audioCtx.close === 'function') {
      try {
        audioCtx.close();
      } catch (err) {
        console.warn('[pomodoroTab] 关闭音频上下文失败:', err);
      }
      audioCtx = null;
    }

    if (root.parentNode) {
      root.parentNode.removeChild(root);
    } else if (typeof root.remove === 'function') {
      root.remove();
    }
  }

  return { dispose };
}