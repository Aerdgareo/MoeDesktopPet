/**
 * chatController.js —— 主窗口聊天协调器（C-CHAT-ORCHESTRATION@1 + C-SYSTEM-PROMPT@1 + C-BUBBLE@3）
 *
 * 职责（plan §2.3 端到端时序）：
 *  1. 订阅 `bridge.onChatInput({requestId,text})`，在同一时刻仅处理一条请求（单飞）。
 *  2. 每次聊天前读取 `bridge.getChatPrefs()`（七字段；`systemPrompt` 已由后端按当前语言解析为有效值）。
 *  3. 组装首条 `system` 消息（角色名声明 + 有效提示词 + `{petName}` 替换 + 可选长期摘要）；
 *     再拼接记忆上下文（`getMemoryState().history.slice(-historyLimit)`）或会话历史（≤20），
 *     最后追加当前 `user` 消息，调用 `bridge.llmChat(messages)`（Key 只在后端）。
 *  4. 成功：渲染气泡（7 字段样式，`strokeWidth=0` 无描边）→ 记忆开启则 `appendMemoryItems`
 *     → reportChatLog(history 副本) → reportChatResult(ok:true)。
 *  5. 失败：`reportChatResult(ok:false,error)`，并（可选）toast 脱敏错误；
 *     不渲染气泡、不追加历史/记忆。
 *  6. 并发：busy 时立即回 `聊天进行中`；请求完成（含异常）后必定释放 busy。
 *
 * 安全：不写 localStorage、不打印聊天正文全文/提示词/摘要/Key；错误文本做脱敏处理。
 * 降级：bridge / bubble 能力缺失时不抛错，安全返回。
 */

import { getLang } from '../i18n/index.js';
import { normalizeStrokeWidth } from './bubble.js';

/** 与 C-CHAT-PREFS@3 一致的默认聊天偏好（七字段） */
const DEFAULT_CHAT_PREFS = Object.freeze({
  petName: 'Moe',
  systemPrompt: '',
  bubbleTextColor: '#ffffff',
  bubbleStrokeColor: '#000000',
  bubbleFontFamily: 'Microsoft YaHei',
  bubbleFontSize: 16,
  bubbleStrokeWidth: 1.5
});

/** 气泡字号合法区间（与 C-CHAT-PREFS@3 一致） */
const BUBBLE_MIN_FONT_SIZE = 12;
const BUBBLE_MAX_FONT_SIZE = 48;
/** 字体名最大长度 */
const BUBBLE_FONT_FAMILY_MAX = 64;
/** Petname 最大长度 */
const PET_NAME_MAX = 32;
/** 控制字符（C0/DEL），归一 Petname 时替换为空格 */
const PET_NAME_CONTROL_RE = /[\u0000-\u001f\u007f]/g;

/** 角色名声明行（C-SYSTEM-PROMPT@1 冻结文本，必须逐字一致） */
const NAME_LINE_ZH = '你叫{petName}。请始终以{petName}的身份和口吻回应。';
const NAME_LINE_EN = 'Your name is {petName}. Always answer as {petName}.';
/** 长期记忆段落标签（C-SYSTEM-PROMPT@1 冻结文本） */
const MEMORY_LABEL_ZH = '[长期记忆]';
const MEMORY_LABEL_EN = '[Long-term memory]';
/** 长期摘要最大 Unicode 码点数（C-MEMORY@1） */
const MEMORY_SUMMARY_MAX = 8000;
/** 记忆历史条数上限（C-MEMORY@1） */
const MEMORY_HISTORY_LIMIT_MAX = 50;
/** 记忆历史持久化上限（C-MEMORY@1；前端只防御性过滤） */
const MEMORY_HISTORY_MAX_ITEMS = 200;

/** 内存历史最大条数（user/assistant 合计 20 条 = 10 轮） */
const HISTORY_MAX_ITEMS = 20;
/** 单条历史 content 最大 Unicode 码点数 */
const HISTORY_CONTENT_MAX = 4000;
/** 聊天输入最大 Unicode 码点数（与后端 send_chat_input 一致） */
const CHAT_INPUT_MAX = 4000;

/** #rrggbb 颜色校验 */
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** 记忆不可用/关闭时的安全默认（C-MEMORY@1 bridge 降级外的控制器兜底） */
const DISABLED_MEMORY_STATE = Object.freeze({
  enabled: false,
  historyLimit: 20,
  history: [],
  summary: ''
});

/**
 * 脱敏错误文本：剔除 Bearer / sk- 令牌并截断，避免把密钥派生信息带出。
 * @param {*} value
 * @returns {string} 可安全展示的错误文本（永不为空）
 */
function sanitizeError(value) {
  if (typeof value !== 'string' || !value.trim()) return '聊天失败';
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .slice(0, 300)
    .trim() || '聊天失败';
}

/**
 * 按 Unicode 码点截断。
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
 * 归一角色名（C-CHAT-PREFS@3 / C-SYSTEM-PROMPT@1）：控制字符→空格、trim、≤32 码点、空→`Moe`。
 * @param {*} value
 * @returns {string}
 */
function normalizePetName(value) {
  if (typeof value !== 'string') return DEFAULT_CHAT_PREFS.petName;
  const cleaned = value.replace(PET_NAME_CONTROL_RE, ' ').trim();
  const truncated = truncateByCodePoints(cleaned, PET_NAME_MAX);
  return truncated || DEFAULT_CHAT_PREFS.petName;
}

/**
 * 归一带聊天偏好（前端二次防御；与 bridge / 后端规则逐字一致，C-CHAT-PREFS@3）。
 * @param {*} value
 * @returns {{petName:string,systemPrompt:string,bubbleTextColor:string,bubbleStrokeColor:string,bubbleFontFamily:string,bubbleFontSize:number,bubbleStrokeWidth:number}}
 */
function normalizePrefs(value) {
  const src = value && typeof value === 'object' ? value : {};
  const petName = normalizePetName(src.petName);
  const systemPrompt = truncateByCodePoints(
    typeof src.systemPrompt === 'string' ? src.systemPrompt : '',
    8000
  );
  const rawTextColor = typeof src.bubbleTextColor === 'string' ? src.bubbleTextColor.trim() : '';
  const bubbleTextColor = COLOR_RE.test(rawTextColor)
    ? rawTextColor.toLowerCase()
    : DEFAULT_CHAT_PREFS.bubbleTextColor;
  const rawStrokeColor = typeof src.bubbleStrokeColor === 'string' ? src.bubbleStrokeColor.trim() : '';
  const bubbleStrokeColor = COLOR_RE.test(rawStrokeColor)
    ? rawStrokeColor.toLowerCase()
    : DEFAULT_CHAT_PREFS.bubbleStrokeColor;
  const rawFont = typeof src.bubbleFontFamily === 'string' ? src.bubbleFontFamily.trim() : '';
  const bubbleFontFamily = truncateByCodePoints(rawFont || DEFAULT_CHAT_PREFS.bubbleFontFamily, BUBBLE_FONT_FAMILY_MAX)
    || DEFAULT_CHAT_PREFS.bubbleFontFamily;
  // 字号：仅接受整数；非整数/非法 → 16；<12 → 12；>48 → 48
  const bubbleFontSize = (typeof src.bubbleFontSize === 'number'
    && Number.isFinite(src.bubbleFontSize)
    && Number.isInteger(src.bubbleFontSize))
    ? Math.min(BUBBLE_MAX_FONT_SIZE, Math.max(BUBBLE_MIN_FONT_SIZE, src.bubbleFontSize))
    : DEFAULT_CHAT_PREFS.bubbleFontSize;
  // 描边：与 bubble.js / bridge / 后端同式的字号联动钳制（0 合法）
  const bubbleStrokeWidth = normalizeStrokeWidth(src.bubbleStrokeWidth, bubbleFontSize);
  return {
    petName,
    systemPrompt,
    bubbleTextColor,
    bubbleStrokeColor,
    bubbleFontFamily,
    bubbleFontSize,
    bubbleStrokeWidth
  };
}

/**
 * 组装首条 system 消息（C-SYSTEM-PROMPT@1 冻结实现）：
 *  1. 角色名声明行（zh/en 按 lang 选择，`{petName}` 全部替换为归一角色名）；
 *  2. 有效角色提示词（后端 getChatPrefs 已按语言解析默认值），`{petName}` 同样替换；
 *  3. 长期摘要非空时追加 `[长期记忆]` / `[Long-term memory]` 段。
 * 段落之间以空行（`\n\n`）连接；即使提示词为空也保留角色名声明行。
 *
 * @param {string} petName 原始角色名（内部归一，空/非法 → Moe）
 * @param {string} effectivePrompt 有效角色提示词
 * @param {'zh'|'en'} lang 当前界面语言
 * @param {string} [memorySummary] 长期摘要（未开启/为空则不追加）
 * @returns {string} system 消息内容
 */
function composeSystemPrompt(petName, effectivePrompt, lang, memorySummary) {
  const name = normalizePetName(petName);
  const isEn = lang === 'en';
  const nameLine = (isEn ? NAME_LINE_EN : NAME_LINE_ZH).split('{petName}').join(name);
  const prompt = (typeof effectivePrompt === 'string' ? effectivePrompt : '')
    .split('{petName}').join(name)
    .trim();
  const parts = [nameLine];
  if (prompt) parts.push(prompt);
  const summary = typeof memorySummary === 'string' ? memorySummary.trim() : '';
  if (summary) {
    const label = isEn ? MEMORY_LABEL_EN : MEMORY_LABEL_ZH;
    parts.push(`${label}\n${summary}`);
  }
  return parts.join('\n\n');
}

/**
 * 归一记忆状态（C-MEMORY@1 consumer 侧防御；异常/非对象 → 视为关闭且空摘要）。
 * 仅 `enabled === true` 视为开启；history 只保留合法 role/非空 content，最多最近 200 条。
 * @param {*} value
 * @returns {{enabled:boolean,historyLimit:number,history:Array<{role:'user'|'assistant',content:string}>,summary:string}}
 */
function normalizeMemoryState(value) {
  if (!value || typeof value !== 'object') return { ...DISABLED_MEMORY_STATE, history: [] };
  const rawLimit = Number(value.historyLimit);
  const historyLimit = Number.isFinite(rawLimit)
    ? Math.min(MEMORY_HISTORY_LIMIT_MAX, Math.max(0, Math.trunc(rawLimit)))
    : DISABLED_MEMORY_STATE.historyLimit;
  const summary = truncateByCodePoints(
    typeof value.summary === 'string' ? value.summary : '',
    MEMORY_SUMMARY_MAX
  );
  /** @type {Array<{role:'user'|'assistant',content:string}>} */
  const history = [];
  if (Array.isArray(value.history)) {
    for (const item of value.history) {
      if (!item || typeof item !== 'object') continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      if (typeof item.content !== 'string' || !item.content.trim()) continue;
      history.push({ role: item.role, content: truncateByCodePoints(item.content, HISTORY_CONTENT_MAX) });
    }
  }
  return {
    enabled: value.enabled === true,
    historyLimit,
    history: history.length > MEMORY_HISTORY_MAX_ITEMS
      ? history.slice(history.length - MEMORY_HISTORY_MAX_ITEMS)
      : history,
    summary
  };
}

/**
 * 取记忆上下文：最近 `historyLimit` 条。
 * 注意：`historyLimit === 0` 表示“不携带持久化历史”，不能使用 `slice(-0)`（其语义为全部）。
 * @param {{historyLimit:number,history:Array<{role:string,content:string}>}} state
 * @returns {Array<{role:'user'|'assistant',content:string}>}
 */
function memoryContext(state) {
  if (!state || !Number.isFinite(state.historyLimit) || state.historyLimit <= 0) return [];
  const list = Array.isArray(state.history) ? state.history : [];
  if (!list.length) return [];
  return list.slice(-state.historyLimit).map((item) => ({ role: item.role, content: item.content }));
}

/**
 * 创建聊天协调器。
 * @param {{
 *   bubble: {show:(petName:string,text:string,style?:object)=>void, hide?:()=>void, setStyle?:Function},
 *   bridge: object,
 *   notify?: (message:string, state?:string)=>void,
 *   getBubblePrefix?: (petName:string)=>string,
 *   resolveBubblePrefix?: (petName:string)=>Promise<string>,
 *   getLanguage?: () => 'zh'|'en'
 * }} deps
 * @returns {{start:()=>void, stop:()=>void, history:()=>Array<{role:'user'|'assistant',content:string}>, getHistory:()=>Array<{role:'user'|'assistant',content:string}>}}
 */
function createChatController(deps = {}) {
  const bubble = deps.bubble || null;
  const bridge = deps.bridge || null;
  const notify = typeof deps.notify === 'function' ? deps.notify : () => {};
  const injectedPrefix = typeof deps.getBubblePrefix === 'function' ? deps.getBubblePrefix : null;
  const injectedAsyncPrefix = typeof deps.resolveBubblePrefix === 'function' ? deps.resolveBubblePrefix : null;

  /**
   * 解析当前界面语言（C-I18N@1）：优先注入的 `getLanguage`，缺失时回退 `getLang()`；
   * 两者都不可用/非法时按契约默认 `zh`。永不抛错。
   * @returns {'zh'|'en'}
   */
  function resolveLanguage() {
    if (typeof deps.getLanguage === 'function') {
      try {
        const injected = deps.getLanguage();
        if (injected === 'zh' || injected === 'en') return injected;
      } catch (_) { /* 回退全局 i18n */ }
    }
    try {
      const fallback = getLang();
      if (fallback === 'zh' || fallback === 'en') return fallback;
    } catch (_) { /* 回退默认语言 */ }
    return 'zh';
  }

  /**
   * 解析气泡完整前缀（含冒号）：优先注入的 i18n 实现，缺省中文全角 `Petname：`。
   * @param {string} petName
   * @returns {string}
   */
  function bubblePrefix(petName) {
    if (injectedPrefix) {
      try {
        const prefix = injectedPrefix(petName);
        if (typeof prefix === 'string' && prefix.trim()) return prefix;
      } catch (_) { /* 回退内置前缀 */ }
    }
    return `${petName}：`;
  }

  /**
   * 异步解析前缀（R14.4）：主窗口注入的实现会先从 config 重读 `uiLanguage`，
   * 保证其它窗口切换语言后即使未触发 focus，聊天回复气泡也使用最新语言的前缀。
   * 失败/缺失时回退同步前缀。
   * @param {string} petName
   * @returns {Promise<string>}
   */
  async function resolveBubblePrefix(petName) {
    if (injectedAsyncPrefix) {
      try {
        const prefix = await injectedAsyncPrefix(petName);
        if (typeof prefix === 'string' && prefix.trim()) return prefix;
      } catch (_) { /* 回退同步前缀 */ }
    }
    return bubblePrefix(petName);
  }

  /** 组装气泡样式（C-BUBBLE@3：内色/外色/字体/字号/描边宽度/完整前缀） */
  function buildBubbleStyle(prefs, prefix) {
    return {
      textColor: prefs.bubbleTextColor,
      strokeColor: prefs.bubbleStrokeColor,
      fontFamily: prefs.bubbleFontFamily,
      fontSize: prefs.bubbleFontSize,
      strokeWidth: prefs.bubbleStrokeWidth,
      prefix: typeof prefix === 'string' && prefix ? prefix : bubblePrefix(prefs.petName)
    };
  }

  /** @type {Array<{role:'user'|'assistant',content:string}>} 仅内存历史 */
  let historyList = [];
  let busy = false;
  let started = false;
  /** @type {null|(()=>void)} */
  let unsubscribe = null;

  /** 裁剪历史到上限（保留最近 N 条） */
  function trimHistory() {
    if (historyList.length > HISTORY_MAX_ITEMS) {
      historyList = historyList.slice(historyList.length - HISTORY_MAX_ITEMS);
    }
  }

  /**
   * 读取记忆状态（C-MEMORY@1 / C-CHAT-ORCHESTRATION@1）：
   * 方法缺失或异常一律视为「关闭」，退化为无摘要 + 会话历史，且不抛错。
   * @returns {Promise<{enabled:boolean,historyLimit:number,history:Array<{role:'user'|'assistant',content:string}>,summary:string}>}
   */
  async function readMemoryState() {
    if (!bridge || typeof bridge.getMemoryState !== 'function') {
      return { ...DISABLED_MEMORY_STATE, history: [] };
    }
    try {
      return normalizeMemoryState(await bridge.getMemoryState());
    } catch (_) {
      return { ...DISABLED_MEMORY_STATE, history: [] };
    }
  }

  /**
   * 追加本轮对话到持久化记忆（仅记忆开启时调用）。
   * 写入失败不得影响聊天结果：只记录方法名与状态，不打印正文/摘要。
   * @param {string} userText
   * @param {string} assistantText
   */
  async function appendMemory(userText, assistantText) {
    if (!bridge || typeof bridge.appendMemoryItems !== 'function') return;
    try {
      const ok = await bridge.appendMemoryItems([
        { role: 'user', content: truncateByCodePoints(userText, HISTORY_CONTENT_MAX) },
        { role: 'assistant', content: truncateByCodePoints(assistantText, HISTORY_CONTENT_MAX) }
      ]);
      if (ok !== true) {
        console.warn('[chatController] appendMemoryItems 未确认成功');
      }
    } catch (_) {
      // 静默降级（可重试/下次启动可能缺该轮，但不影响本次聊天结果）
      console.warn('[chatController] appendMemoryItems 失败');
    }
  }

  /** 安全读取 chatPrefs（异步归一；任何异常回退默认） */
  async function readPrefs() {
    try {
      if (bridge && typeof bridge.getChatPrefs === 'function') {
        const prefs = await bridge.getChatPrefs();
        return normalizePrefs(prefs);
      }
    } catch (_) { /* 回退默认 */ }
    return { ...DEFAULT_CHAT_PREFS };
  }

  /** 回传结果到输入条（异常吞掉，不影响主流程） */
  async function reportResult(payload) {
    try {
      if (bridge && typeof bridge.reportChatResult === 'function') {
        await bridge.reportChatResult(payload);
      }
    } catch (_) { /* 输入条可能已关闭，静默 */ }
  }

  /** 上报历史镜像到设置页（异常吞掉） */
  async function reportLog() {
    try {
      if (bridge && typeof bridge.reportChatLog === 'function') {
        // 传副本，避免调用方/后续修改影响本次上报内容
        await bridge.reportChatLog(historyList.slice());
      }
    } catch (_) { /* 设置窗口可能不存在，静默 */ }
  }

  /**
   * 处理单条聊天输入。
   * @param {{requestId?:string,text?:string}} payload
   */
  async function handleInput(payload) {
    const requestId = payload && typeof payload.requestId === 'string' ? payload.requestId : '';
    const rawText = payload && typeof payload.text === 'string' ? payload.text : '';
    const text = rawText.trim();

    // 基础校验：空 / 超长（不发起 LLM 请求）
    if (!text) {
      await reportResult({ requestId, ok: false, error: '消息为空' });
      return;
    }
    if (Array.from(text).length > CHAT_INPUT_MAX) {
      await reportResult({ requestId, ok: false, error: '消息过长' });
      return;
    }

    // 单飞：同一时刻只处理一条请求
    if (busy) {
      await reportResult({ requestId, ok: false, error: '聊天进行中' });
      return;
    }

    busy = true;
    try {
      const prefs = await readPrefs();
      // 每次请求现读记忆状态：设置窗删除/清空后，下一轮立即生效
      const memory = await readMemoryState();
      const lang = resolveLanguage();

      // 首条 system：角色名声明 + 有效提示词（含 {petName} 替换）+ 长期摘要（仅记忆开启）
      const systemContent = composeSystemPrompt(
        prefs.petName,
        prefs.systemPrompt,
        lang,
        memory.enabled ? memory.summary : ''
      );

      // 上下文真源：记忆开启 → 持久化历史最近 historyLimit 条；关闭 → 会话历史（≤20）
      const context = memory.enabled ? memoryContext(memory) : historyList.slice();

      /** @type {Array<{role:'system'|'user'|'assistant',content:string}>} */
      const messages = [{ role: 'system', content: systemContent }];
      for (const item of context) {
        messages.push({ role: item.role, content: item.content });
      }
      messages.push({ role: 'user', content: text });

      /** @type {{ok:true,content:string}|{ok:false,error:string}} */
      let result;
      if (bridge && typeof bridge.llmChat === 'function') {
        result = await bridge.llmChat(messages);
      } else {
        result = { ok: false, error: '当前环境不支持聊天' };
      }

      if (result && result.ok === true && typeof result.content === 'string' && result.content.trim()) {
        const content = result.content;

        // 渲染气泡（C-BUBBLE@3：7 字段样式 + 完整前缀由 controller 传入；strokeWidth=0 无描边）
        try {
          if (bubble && typeof bubble.show === 'function') {
            // 先按主窗最新配置解析语言前缀（R14.4：其它窗口切换语言后无需 focus 也生效）
            const prefix = await resolveBubblePrefix(prefs.petName);
            bubble.show(prefs.petName, content, buildBubbleStyle(prefs, prefix));
          }
        } catch (_) { /* 气泡渲染失败不影响结果回传 */ }

        // 写回：记忆开启 → 持久化（会话历史不重复追加，下轮从记忆读取）；
        //       记忆关闭 → 仅会话历史（≤20），不读/写 memory
        if (memory.enabled) {
          await appendMemory(text, content);
        } else {
          historyList.push(
            { role: 'user', content: truncateByCodePoints(text, HISTORY_CONTENT_MAX) },
            { role: 'assistant', content: truncateByCodePoints(content, HISTORY_CONTENT_MAX) }
          );
          trimHistory();
        }

        // 先上报历史镜像，再回传结果
        await reportLog();
        await reportResult({ requestId, ok: true, content });
      } else {
        const error = sanitizeError(result && result.error);
        // 失败：不渲染气泡、不追加历史/记忆；toast 显示脱敏错误
        try { notify(error); } catch (_) { /* 忽略 toast 异常 */ }
        await reportResult({ requestId, ok: false, error });
      }
    } catch (err) {
      // 兜底：任何未预期异常都不冒泡到外壳，回传脱敏错误并释放 busy
      const error = sanitizeError(err && err.message ? err.message : '');
      try { notify(error); } catch (_) { /* 忽略 */ }
      await reportResult({ requestId, ok: false, error });
    } finally {
      busy = false;
    }
  }

  /** 建立对输入事件的订阅（幂等；能力缺失 → 安全降级为空转） */
  function start() {
    if (started || !bridge || typeof bridge.onChatInput !== 'function') return;
    started = true;
    try {
      const off = bridge.onChatInput((payload) => {
        // 不 await：事件回调保持轻量；内部已做异常兜底
        Promise.resolve(handleInput(payload)).catch(() => {});
      });
      unsubscribe = typeof off === 'function' ? off : null;
    } catch (_) {
      started = false;
      unsubscribe = null;
    }
  }

  /** 取消订阅（幂等） */
  function stop() {
    if (typeof unsubscribe === 'function') {
      try { unsubscribe(); } catch (_) { /* 忽略 */ }
    }
    unsubscribe = null;
    started = false;
  }

  return {
    start,
    stop,
    /** 返回会话历史副本（记忆开启时不追加持久化条目，调试 / 验收断言用） */
    history() {
      return historyList.map((item) => ({ role: item.role, content: item.content }));
    },
    /**
     * `history()` 的显式别名（R9：主窗口导出聊天记录时提供历史来源）。
     * @returns {Array<{role:'user'|'assistant',content:string}>}
     */
    getHistory() {
      return historyList.map((item) => ({ role: item.role, content: item.content }));
    }
  };
}

export { createChatController, composeSystemPrompt, normalizeMemoryState, DEFAULT_CHAT_PREFS };
export default createChatController;