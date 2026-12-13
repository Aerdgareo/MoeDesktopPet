'use strict';

/**
 * Electron 主进程入口 —— 桌面宠物外壳
 *
 * 职责：
 *   1. 创建「透明 / 无边框 / 置顶 / 不可缩放」的窗口，窗口铺满主显示器工作区，
 *      承载共享的 web/ 前端；
 *   2. 默认整窗鼠标穿透（setIgnoreMouseEvents(true, { forward: true })），
 *      由前端通过 mousemove 做命中检测后调用 IPC 动态开关交互；
 *   3. 提供 IPC 桥（穿透切换、置顶、移动、显示/隐藏、退出、开机自启、模型导入）；
 *   4. 提供系统托盘（显示/隐藏、设置、置顶开关、退出）；
 *   5. 独立设置窗口（单例）、窗口命令总线 + PetState 缓存、番茄钟后端计时 + 系统通知、
 *      大模型（OpenAI 兼容）请求代理与密钥保管（密钥仅存 config.json，对外只回掩码）。
 *
 * 说明：本文件仅负责「外壳」，不承载任何业务 UI；UI 全部来自 web/index.html。
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  screen,
  dialog,
  protocol,
  net,
  Notification,
  shell
} = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { execFile } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');

// ---------------------------------------------------------------------------
// 应用身份（契约 C-IDENTITY@1 / R3.3 / R3.5）
// ---------------------------------------------------------------------------
// 应用名称必须在任何 `app.getPath('userData')` 解析之前设置：userData 目录默认
// 派生自应用名（appData/<name>），此处改名后将使用全新的 `MoeDesktopPet` 配置
// 目录（旧目录不迁移、不读取，用户已接受）。
try {
  app.setName('MoeDesktopPet');
} catch (_err) {
  console.warn('[main] 设置应用名称失败（可能影响配置目录）：', _err && _err.message);
}

// 内嵌 32x32 托盘图标（PNG base64），避免依赖外部资源文件缺失
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAbklEQVR4nO3UsQ0AIAhEUfd0Jte11QFUIsKBRi6h/q8ipdeWS23UuUShmNO4GCENiyDacRYCFd9GuALQcRJhFV8i/gZYxwdEAAIQAHeA+yMKgDViGrdCkPErAEjEVhyFYMU1IcdhDYRKnIuBRJHrl4EClTWrshMAAAAASUVORK5CYII=';

// Web 前端根目录（web/ 与 electron/ 平级）；相对路径入参均以此为基准解析
const WEB_ROOT = path.join(__dirname, '..', 'web');

// Web 前端入口（由并行任务产出，与外壳解耦）
const WEB_INDEX = path.join(WEB_ROOT, 'index.html');

// ---------------------------------------------------------------------------
// 外部模型目录（模型以普通文件形式放在磁盘上，可手动增删，不压入 app.asar）
// ---------------------------------------------------------------------------
// 打包态：模型目录位于「安装目录根部」models/（exe 同级），由 electron-builder
//         extraFiles 将 web/models/ 提取到此处（win-unpacked/models、NSIS 安装根 models）。
// 开发态：models/ 仍位于 web/models/，与源码同目录，便于 `npm start` 直接调试。
const isPackaged = app.isPackaged;
let MODELS_DIR;
try {
  MODELS_DIR = isPackaged
    // macOS：electron-builder 的 extraFiles 落在 `<App>.app/Contents/` 下，
    //   而可执行文件位于 `<App>.app/Contents/MacOS/` → 模型目录取上一级 `Contents/models`。
    // Windows / Linux：extraFiles 落在安装根（与 exe 同级）→ `dirname(exe)/models`。
    ? (process.platform === 'darwin'
        ? path.join(path.dirname(app.getPath('exe')), '..', 'models')
        : path.join(path.dirname(app.getPath('exe')), 'models'))
    : path.join(WEB_ROOT, 'models');
} catch (_err) {
  MODELS_DIR = path.join(WEB_ROOT, 'models'); // 极端兜底：无法解析 exe 路径时退回 web/models
}
const MODELS_MANIFEST = path.join(MODELS_DIR, 'models.json');

// 协议映射根：使 URL 中的 `models/<dir>/<file>` 直接解析到 MODELS_DIR（其父目录即此根）。
// 由 `petmodels://local/<...>` 映射而来，见下方 registerPetModelsProtocol。
const MODELS_PARENT = path.dirname(MODELS_DIR);

// ---------------------------------------------------------------------------
// 应用配置持久化（userData/config.json）
// ---------------------------------------------------------------------------
// 持久化「外部模型地址」列表（可多个）：externalModels = [{ id, path }, ...]。
// 每个地址与内置 models/ 并存：启动/刷新时扫描各自一级子目录，把发现的外部模型
// 与内置模型合并进模型列表（外部项不写入 models.json，见 readModelsManifest）。
// id 为稳定标识（形如 r1 / r2），用于协议 URL `petmodels://external/<id>/...` 定位根。
// 空数组表示未添加任何外部地址。
let EXTERNAL_MODELS = [];

// 「模型存放目录」（导入根目录）：string | null。
// 设置后，用户导入的模型复制到 <importRoot>/<模型目录名>/，并以
// `petmodels://importroot/...` 直达；未设置时回退到内置 MODELS_DIR。
// 该字段为 config.json 的 importRoot，是唯一真源（前端不得写入 localStorage）。
let IMPORT_ROOT = null;

/** 配置文件绝对路径（userData/config.json）；依赖 app ready 后的应用路径解析 */
function getConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

/** config.json 是否处于「损坏」状态（C-CONFIG-CORRUPT@1）：true 时拒绝一切写回 */
let configCorrupt = false;
/** 是否已为损坏文件做过备份（避免每次读取都写备份） */
let configCorruptBackedUp = false;

/**
 * 读取整份配置文档（契约 C-CONFIG@1 / C-CONFIG@2）。
 *
 * 语义：文件缺失 / 读取失败 / JSON 损坏 / 顶层非对象 → 一律返回 `{}`，绝不抛错；
 * 其余未知键原样保留，供向前兼容使用。
 *
 * C-CONFIG-CORRUPT@1（2.0.7）：JSON 损坏时置 `configCorrupt = true` 并备份一次损坏文件，
 * 之后本会话**拒绝任何写回**（与 Tauri 壳一致），避免把用户其它键（含 llm.apiKey）清空。
 * @returns {Record<string, any>} 配置文档对象
 */
function loadConfigDoc() {
  let raw = null;
  try {
    raw = fs.readFileSync(getConfigPath(), 'utf8');
  } catch (_err) {
    // 文件不存在 / 不可读：视为空配置（不属于「损坏」，允许正常写回）
    configCorrupt = false;
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      configCorrupt = false;
      return parsed;
    }
    throw new Error('config.json 顶层不是对象');
  } catch (_err) {
    configCorrupt = true;
    if (!configCorruptBackedUp) {
      configCorruptBackedUp = true;
      try {
        fs.copyFileSync(getConfigPath(), `${getConfigPath()}.corrupt-${Date.now()}.bak`);
        console.warn('[main] config.json 解析失败，已备份损坏文件；本次会话拒绝写回配置');
      } catch (backupErr) {
        console.warn('[main] config.json 损坏且备份失败：', backupErr && backupErr.message);
      }
    }
    return {};
  }
}

/**
 * 写回整份配置文档（read-modify-write 的落点）：确保 userData 目录存在，pretty 写出。
 *
 * 失败只记录日志并返回 false（不抛未捕获异常；错误日志不含 llm.apiKey）。
 * 配置处于「损坏」状态时直接拒绝写回（C-CONFIG-CORRUPT@1）。
 * @param {Record<string, any>} doc
 * @returns {boolean} 是否成功写盘
 */
function saveConfigDoc(doc) {
  if (configCorrupt) {
    console.warn('[main] config.json 处于损坏状态，拒绝写回（避免覆盖用户配置）');
    return false;
  }
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getConfigPath(), JSON.stringify(doc, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('[main] 保存配置失败：', err && err.message);
    return false;
  }
}

/**
 * 规整外部地址路径：去首尾空白、去尾部斜杠 / 反斜杠。
 * 盘符根（如 `D:\`）被裁剪为 `D:` 时补回分隔符，避免误判为相对路径。
 * @param {*} p
 * @returns {string} 规整后的路径；非法（非字符串 / 空）返回 ''
 */
function normalizeRootPath(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  s = s.replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:$/.test(s)) s += path.sep; // 裸盘符 → 补回根分隔符
  return s;
}

/** 判断两个外部地址是否指向同一目录（大小写不敏感、忽略尾部斜杠） */
function sameRootPath(a, b) {
  const na = normalizeRootPath(a);
  const nb = normalizeRootPath(b);
  if (!na || !nb) return false;
  return na.toLowerCase() === nb.toLowerCase();
}

/**
 * 规整外部地址数组：逐项校验（path 为字符串且非空）、按 path 去重、
 * 补齐缺失 / 冲突的稳定 id（形如 r<n>）。
 * @param {Array<{id?:string,path:string}>} items
 * @returns {Array<{id:string,path:string}>}
 */
function normalizeRoots(items) {
  const out = [];
  const seenPaths = new Set();
  const usedIds = new Set();
  let maxId = 0;

  const list = Array.isArray(items) ? items : [];
  for (const it of list) {
    const np = normalizeRootPath(it && it.path);
    if (!np) continue; // path 非法 → 丢弃
    const key = np.toLowerCase();
    if (seenPaths.has(key)) continue; // 同路径去重
    seenPaths.add(key);

    let id = it && typeof it.id === 'string' ? it.id.trim() : '';
    if (id) {
      const m = /^r(\d+)$/.exec(id);
      if (m) maxId = Math.max(maxId, Number(m[1]));
      if (usedIds.has(id)) id = ''; // id 冲突 → 重新分配
    }
    if (id) usedIds.add(id);
    out.push({ id, path: np });
  }

  // 第二遍：为缺失 / 冲突的项分配稳定新 id
  for (const item of out) {
    if (item.id) continue;
    do { maxId += 1; } while (usedIds.has(`r${maxId}`));
    item.id = `r${maxId}`;
    usedIds.add(item.id);
  }

  return out.map(({ id, path: p }) => ({ id, path: p })); // 剥离内部临时字段
}

/** 生成不与现存 id 冲突的下一个稳定 id（`r<max+1>`） */
function nextRootId() {
  let max = 0;
  for (const r of EXTERNAL_MODELS) {
    const m = /^r(\d+)$/.exec((r && r.id) || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  let id = `r${max + 1}`;
  while (EXTERNAL_MODELS.some((r) => r && r.id === id)) {
    max += 1;
    id = `r${max + 1}`;
  }
  return id;
}

/** 按稳定 id 查找外部地址；未找到返回 null */
function findRoot(id) {
  if (typeof id !== 'string' || !id) return null;
  const found = EXTERNAL_MODELS.find((r) => r && r.id === id);
  return found ? { id: found.id, path: found.path } : null;
}

/**
 * 追加一个外部地址（按 path 去重，大小写不敏感、忽略尾部斜杠）。
 * 已存在则不重复添加，返回已存在项；path 非法（空 / 非字符串）返回 null。
 * 新增成功时持久化配置。
 * @param {string} p
 * @returns {{id:string,path:string}|null}
 */
function addExternalRoot(p) {
  const np = normalizeRootPath(p);
  if (!np) return null;
  const exist = EXTERNAL_MODELS.find((r) => r && sameRootPath(r.path, np));
  if (exist) return { id: exist.id, path: exist.path };
  const item = { id: nextRootId(), path: np };
  EXTERNAL_MODELS.push(item);
  saveConfig();
  return { id: item.id, path: item.path };
}

/**
 * 删除一个外部地址（入参可为 {id} / {path} 对象，或直接传字符串——先按 id、再按 path 匹配）。
 * 删除成功时持久化配置。
 * @param {*} arg
 * @returns {boolean} 是否实际删除
 */
function removeExternalRoot(arg) {
  let id = null;
  let p = null;
  if (arg && typeof arg === 'object') {
    if (typeof arg.id === 'string') id = arg.id;
    if (typeof arg.path === 'string') p = arg.path;
  } else if (typeof arg === 'string') {
    id = arg;
  }

  let idx = -1;
  if (id) idx = EXTERNAL_MODELS.findIndex((r) => r && r.id === id);
  if (idx < 0 && p) idx = EXTERNAL_MODELS.findIndex((r) => r && sameRootPath(r.path, p));

  if (idx < 0) return false;
  EXTERNAL_MODELS.splice(idx, 1);
  saveConfig();
  return true;
}

/** 清空全部外部地址（并持久化） */
function clearExternalRoots() {
  EXTERNAL_MODELS = [];
  saveConfig();
}

/**
 * 载入配置（须在 app ready 之后调用）。
 * 文件缺失 / JSON 损坏 / 字段非法 → 回退为默认值，绝不抛错。
 * 兼容迁移：读到旧格式 `externalModelsDir`（string）时转成 [{ id:'r1', path }] 并写回新格式（仅一次）。
 * @returns {Array<{id:string,path:string}>} 生效的外部地址列表
 */
function loadConfig() {
  EXTERNAL_MODELS = [];
  IMPORT_ROOT = null;
  const doc = loadConfigDoc();

  // importRoot：仅接受非空字符串（原样保留，不 trim 存储，避免改动用户真实路径）
  if (typeof doc.importRoot === 'string' && doc.importRoot.trim().length > 0) {
    IMPORT_ROOT = doc.importRoot;
  }
  if (Array.isArray(doc.externalModels)) {
    EXTERNAL_MODELS = normalizeRoots(doc.externalModels);
  } else if (typeof doc.externalModelsDir === 'string' && doc.externalModelsDir.trim()) {
    // 旧单目录字段 → 数组，并立即写回新格式（迁移一次）
    EXTERNAL_MODELS = normalizeRoots([{ id: 'r1', path: doc.externalModelsDir }]);
    saveConfig();
  }
  return EXTERNAL_MODELS;
}

/**
 * 写回配置（RMW：先读整份 doc → 仅替换 externalModels / importRoot → 写回整份 doc）。
 * 不得丢弃既有 `pomodoro`、`llm` 及其它未知键（R4.1）。
 * @returns {boolean} 是否成功写盘（失败仅记录日志，调用方可据此决定是否上报错误）
 */
function saveConfig() {
  const doc = loadConfigDoc();
  doc.externalModels = EXTERNAL_MODELS.map((r) => ({ id: r.id, path: r.path }));
  doc.importRoot = IMPORT_ROOT; // string | null
  return saveConfigDoc(doc);
}

// ---------------------------------------------------------------------------
// 番茄钟 / 大模型配置（契约 C-CONFIG@2：向后兼容扩展 C-CONFIG@1）
// ---------------------------------------------------------------------------
// 两个新增节都遵循同一 RMW 语义：读整份 doc → 只替换目标节 → 写回整份 doc。
// 因此老 config.json（无 pomodoro / llm）无需迁移即可读取（缺省合并）；
// 既有 externalModels / importRoot 与未知键不会因这两节的写入而丢失（R4.1）。

/** 工作时长默认值（分钟） */
const DEFAULT_WORK_MINUTES = 25;
/** 休息时长默认值（分钟） */
const DEFAULT_BREAK_MINUTES = 5;

/**
 * 是否为合法整数时长（含端点）。
 * @param {*} value 待校验值
 * @param {number} min 下界（含）
 * @param {number} max 上界（含）
 * @returns {boolean}
 */
function isIntegerInRange(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * 读取番茄钟时长配置（`config.json.pomodoro`）。
 *
 * 缺失 / 非法（非整数、越界）→ 回退默认 `{25, 5}`；不因缺失而清空其它键。
 * @param {Record<string, any>} [doc] 整份配置文档（省略时现读磁盘）
 * @returns {{workMinutes:number,breakMinutes:number}}
 */
function readPomodoroSection(doc) {
  const source = doc && typeof doc === 'object' ? doc : loadConfigDoc();
  const section = source.pomodoro && typeof source.pomodoro === 'object' ? source.pomodoro : {};
  return {
    workMinutes: isIntegerInRange(section.workMinutes, 1, 180)
      ? section.workMinutes
      : DEFAULT_WORK_MINUTES,
    breakMinutes: isIntegerInRange(section.breakMinutes, 1, 60)
      ? section.breakMinutes
      : DEFAULT_BREAK_MINUTES
  };
}

/**
 * 写入番茄钟时长配置（RMW：仅替换 `pomodoro` 节，其余键原样保留）。
 *
 * 调用方（番茄钟命令）已完成范围校验，此处再做防御性钳制。
 * @param {number} workMinutes
 * @param {number} breakMinutes
 * @returns {boolean} 是否成功写盘
 */
function writePomodoroSection(workMinutes, breakMinutes) {
  const doc = loadConfigDoc();
  doc.pomodoro = {
    workMinutes: Math.min(180, Math.max(1, Math.trunc(workMinutes))),
    breakMinutes: Math.min(60, Math.max(1, Math.trunc(breakMinutes)))
  };
  return saveConfigDoc(doc);
}

/**
 * 从整份配置文档解析 `llm` 节（缺失 / 非字符串字段统一回退空串）。
 *
 * 注意：返回值含**明文 apiKey**，只允许在主进程内部（配置视图 / 聊天代理）使用，
 * 不得直接返回给渲染进程。
 * @param {Record<string, any>} [doc]
 * @returns {{baseUrl:string, apiKey:string, model:string}}
 */
function readLlmSection(doc) {
  const source = doc && typeof doc === 'object' ? doc : loadConfigDoc();
  const section = source.llm && typeof source.llm === 'object' ? source.llm : {};
  const text = (value) => (typeof value === 'string' ? value : '');
  return {
    baseUrl: text(section.baseUrl),
    apiKey: text(section.apiKey),
    model: text(section.model)
  };
}

/**
 * 写入 `llm` 节（RMW：仅替换 `llm` 节，其余键原样保留）。
 * @param {{baseUrl:string, apiKey:string, model:string}} config
 * @returns {boolean} 是否成功写盘
 */
function writeLlmSection(config) {
  const doc = loadConfigDoc();
  doc.llm = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model
  };
  return saveConfigDoc(doc);
}

// ---------------------------------------------------------------------------
// 主题配置（契约 C-THEME@1：config.json 顶层 theme 字段）
// ---------------------------------------------------------------------------
// 允许值仅 'dark' | 'beige'（区分大小写）。
// 读取：缺失 / 非字符串 / 非法 → 'dark'，且绝不因读取而改写文件。
// 写入：RMW —— 读整份 doc → 仅设置顶层 theme → 写回整份 doc；
//       因此 llm / pomodoro / externalModels / importRoot 及其它未知键均原样保留。
const THEME_DARK = 'dark';
const THEME_BEIGE = 'beige';
const DEFAULT_THEME = THEME_DARK;

/**
 * 是否为合法主题值（白名单，区分大小写）。
 * @param {*} theme
 * @returns {boolean}
 */
function isValidTheme(theme) {
  return theme === THEME_DARK || theme === THEME_BEIGE;
}

/**
 * 读取当前主题（config.json 顶层 theme，C-THEME@1.1）。
 * 缺失 / 非字符串 / 非法值 → 'dark'；不因读取而改写配置文件。
 * @returns {'dark'|'beige'}
 */
function readTheme() {
  const doc = loadConfigDoc();
  return isValidTheme(doc.theme) ? doc.theme : DEFAULT_THEME;
}

/**
 * 写入主题（RMW：仅设置顶层 theme，其余键原样保留，C-THEME@1.2）。
 * 非法值直接返回 false 且不写盘。
 * @param {*} theme 'dark' | 'beige'
 * @returns {boolean} 是否成功写盘
 */
function applyTheme(theme) {
  if (!isValidTheme(theme)) return false;
  const doc = loadConfigDoc();
  doc.theme = theme;
  return saveConfigDoc(doc);
}

// ---------------------------------------------------------------------------
// 角色设定 / 气泡样式（契约 C-CHAT-PREFS@3：config.json 顶层 chat 节）
// ---------------------------------------------------------------------------
// 结构：{ petName, systemPrompt, bubbleTextColor, bubbleStrokeColor,
//         bubbleFontFamily, bubbleFontSize, bubbleStrokeWidth }
// 读取：文件缺失 / 损坏 / 字段非法 → 内存默认值，绝不写盘（不因读取改写文件）。
//       读取期 `systemPrompt` 按同一份配置的 uiLanguage 解析为「有效默认提示词」，
//       但不把解析结果回写（R1.5 / C-SYSTEM-PROMPT@1）。
// 写入：**严格 RMW** —— 若文件存在但 JSON 损坏 / 顶层非对象则拒绝写入并返回 false，
//       不覆盖原文件；正常时仅替换顶层 `chat` 节，保留 llm/theme/pomodoro/externalModels/
//       importRoot 及其它未知键；写入保存用户原始 `systemPrompt`（不做默认替换）。
// 归一化规则需与 Tauri（chat.rs）逐字一致。
const DEFAULT_CHAT_PET_NAME = 'Moe';
const CHAT_PET_NAME_MAX_CHARS = 32;
const CHAT_SYSTEM_PROMPT_MAX_CHARS = 8000;
const DEFAULT_CHAT_BUBBLE_COLOR = '#ffffff';
const DEFAULT_CHAT_BUBBLE_STROKE_COLOR = '#000000';
const CHAT_BUBBLE_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_CHAT_BUBBLE_FONT = 'Microsoft YaHei';
const CHAT_BUBBLE_FONT_MAX_CHARS = 64;
/** 默认气泡字号（逻辑像素）。 */
const DEFAULT_CHAT_BUBBLE_FONT_SIZE = 18;
/** 旧版默认字号：读取视图遇到该值视为旧默认，迁移为新默认（不写盘）。 */
const LEGACY_CHAT_BUBBLE_FONT_SIZE = 16;
const CHAT_BUBBLE_FONT_SIZE_MIN = 12;
const CHAT_BUBBLE_FONT_SIZE_MAX = 48;
/** 默认气泡描边宽度（逻辑像素）；0 表示无描边、无描边阴影。 */
const DEFAULT_CHAT_BUBBLE_STROKE_WIDTH = 0.4;
/** 旧版默认描边宽度：读取视图遇到该值视为旧默认，迁移为新默认（不写盘）。 */
const LEGACY_CHAT_BUBBLE_STROKE_WIDTH = 1.5;
/** 描边宽度硬上限（另受字号/8 约束）。 */
const CHAT_BUBBLE_STROKE_WIDTH_MAX = 2;

/**
 * 内置默认系统提示词（C-SYSTEM-PROMPT@1，必须与 Tauri 逐字一致）。
 * 仅在读取期解析：stored 为空 / 等于旧默认时按当前 uiLanguage 返回，不写盘。
 */
const DEFAULT_SYSTEM_PROMPT_ZH =
  '回答中不要使用 emoji；可以用颜文字。不要用「1、2、3」这类编号式总结，直接自然地聊天。';
const DEFAULT_SYSTEM_PROMPT_EN =
  'Do not use emoji in replies; kaomoji are okay. Do not use numbered summaries like 1, 2, 3; keep replies natural and conversational.';
/** 已知「旧默认」提示词清单（迁移白名单）。历史核查：两壳此前默认均为空字符串。 */
const LEGACY_DEFAULT_SYSTEM_PROMPTS = [''];

/**
 * 默认 chat 配置（每次返回新对象，避免调用方误改共享常量）。
 *
 * `systemPrompt` 保持**原始默认值空串**：解析成中/英默认只发生在读取视图，
 * 避免任何写操作（如只改颜色）把某语言默认文本固化进 config.json。
 * @returns {{petName:string, systemPrompt:string, bubbleTextColor:string,
 *   bubbleStrokeColor:string, bubbleFontFamily:string, bubbleFontSize:number,
 *   bubbleStrokeWidth:number}}
 */
function defaultChatPrefs() {
  return {
    petName: DEFAULT_CHAT_PET_NAME,
    systemPrompt: '',
    bubbleTextColor: DEFAULT_CHAT_BUBBLE_COLOR,
    bubbleStrokeColor: DEFAULT_CHAT_BUBBLE_STROKE_COLOR,
    bubbleFontFamily: DEFAULT_CHAT_BUBBLE_FONT,
    bubbleFontSize: DEFAULT_CHAT_BUBBLE_FONT_SIZE,
    bubbleStrokeWidth: DEFAULT_CHAT_BUBBLE_STROKE_WIDTH
  };
}

/**
 * 按 Unicode 码点截断（与 Tauri `chars().take(n)` 语义一致，避免拆断代理对）。
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateByCodePoints(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  if (chars.length <= maxChars) return chars.join('');
  return chars.slice(0, maxChars).join('');
}

/**
 * 归一化 petName：控制字符→空格，trim；空→'Moe'；超过 32 个 Unicode 码点截断。
 * @param {*} value
 * @returns {string}
 */
function normalizePetName(value) {
  if (typeof value !== 'string') return DEFAULT_CHAT_PET_NAME;
  const replaced = value.replace(/[\u0000-\u001F\u007F]/g, ' ');
  let s = replaced.trim();
  if (!s) return DEFAULT_CHAT_PET_NAME;
  s = truncateByCodePoints(s, CHAT_PET_NAME_MAX_CHARS).trim();
  return s || DEFAULT_CHAT_PET_NAME;
}

/**
 * 归一化 systemPrompt：保留换行，仅用 trim 判空；空允许；超过 8000 个码点截断。
 * @param {*} value
 * @returns {string}
 */
function normalizeSystemPrompt(value) {
  if (typeof value !== 'string') return '';
  if (!value.trim()) return '';
  return truncateByCodePoints(value, CHAT_SYSTEM_PROMPT_MAX_CHARS);
}

/**
 * 解析「有效系统提示词」（C-SYSTEM-PROMPT@1，读取期解析，不写盘）。
 *
 * 规则：归一化后为空 / 命中旧默认清单 → 按 uiLanguage 返回内置默认（en→英文，其它→中文）；
 * 否则原样保留用户自定义提示词（仅做长度截断与判空归一化）。
 * @param {*} stored config.json 中保存的原始 systemPrompt
 * @param {*} uiLanguage 'zh' | 'en'（非法值按 'zh' 处理）
 * @returns {string}
 */
function resolveSystemPrompt(stored, uiLanguage) {
  const s = normalizeSystemPrompt(stored);
  const isLegacy = s.trim() === '' || LEGACY_DEFAULT_SYSTEM_PROMPTS.includes(s);
  if (isLegacy) {
    return uiLanguage === 'en' ? DEFAULT_SYSTEM_PROMPT_EN : DEFAULT_SYSTEM_PROMPT_ZH;
  }
  return s;
}

/**
 * 归一化颜色值：仅接受 `^#[0-9a-fA-F]{6}$`，否则回退 `fallback`，统一小写保存。
 * @param {*} value
 * @param {string} fallback 非法 / 缺失时的默认颜色
 * @returns {string}
 */
function normalizeBubbleColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const s = value.trim();
  if (!CHAT_BUBBLE_COLOR_PATTERN.test(s)) return fallback;
  return s.toLowerCase();
}

/**
 * 归一化气泡文字内色：仅接受 `^#[0-9a-fA-F]{6}$`，否则回退 '#ffffff'，统一小写保存。
 * @param {*} value
 * @returns {string}
 */
function normalizeBubbleTextColor(value) {
  return normalizeBubbleColor(value, DEFAULT_CHAT_BUBBLE_COLOR);
}

/**
 * 归一化气泡文字外色（描边 / 阴影色）：规则同 `bubbleTextColor`，默认 '#000000'。
 * @param {*} value
 * @returns {string}
 */
function normalizeBubbleStrokeColor(value) {
  return normalizeBubbleColor(value, DEFAULT_CHAT_BUBBLE_STROKE_COLOR);
}

/**
 * 归一化气泡字号：整数，非整数 / 缺失 / 非数字 → 18；<12 → 12；>48 → 48。
 * @param {*} value
 * @returns {number}
 */
function normalizeBubbleFontSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return DEFAULT_CHAT_BUBBLE_FONT_SIZE;
  }
  return Math.min(CHAT_BUBBLE_FONT_SIZE_MAX, Math.max(CHAT_BUBBLE_FONT_SIZE_MIN, value));
}

/**
 * 归一化气泡描边宽度（C-CHAT-PREFS@3 纯函数；须与 Tauri / 前端同式）。
 *
 * 规则：非 number / 非有限数 → 0.4；先钳 0..2；再 `min(value, fontSize/8)`；
 * 保留 2 位小数（滑块步进 0.05）；0 合法（无描边）。字号非法时按默认 18 计算上限。
 * @param {*} raw 用户输入的描边宽度
 * @param {*} fontSize 同一气泡的字号（12–48 整数，非法→18）
 * @returns {number}
 */
function normalizeStrokeWidth(raw, fontSize) {
  let width = typeof raw === 'number' && Number.isFinite(raw) ? raw : DEFAULT_CHAT_BUBBLE_STROKE_WIDTH;
  width = Math.min(CHAT_BUBBLE_STROKE_WIDTH_MAX, Math.max(0, width));
  const fs = normalizeBubbleFontSize(fontSize);
  width = Math.min(width, fs / 8);
  return Math.round(width * 100) / 100;
}

/**
 * 读取期字号迁移：字段值等于旧默认 16 → 新默认 18；缺失 / 非法 → 新默认；
 * 其它值（用户自定义）按范围归一化原样保留。只影响读取视图，不写盘。
 * @param {*} raw config.json 中保存的原始 bubbleFontSize
 * @returns {number}
 */
function migrateLegacyBubbleFontSize(raw) {
  if (
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    Number.isInteger(raw) &&
    raw === LEGACY_CHAT_BUBBLE_FONT_SIZE
  ) {
    return DEFAULT_CHAT_BUBBLE_FONT_SIZE;
  }
  return normalizeBubbleFontSize(raw);
}

/**
 * 读取期描边迁移：字段值等于旧默认 1.5 → 新默认 0.4；缺失 / 非有限数 → 新默认；
 * 其它值按最终字号重新钳制后保留。只影响读取视图，不写盘。
 * 注意：先由 {@link migrateLegacyBubbleFontSize} 定稿字号，再按该字号钳制描边。
 * @param {*} raw config.json 中保存的原始 bubbleStrokeWidth
 * @param {number} fontSize 已定稿的字号
 * @returns {number}
 */
function migrateLegacyStrokeWidth(raw, fontSize) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw === LEGACY_CHAT_BUBBLE_STROKE_WIDTH) {
    return normalizeStrokeWidth(DEFAULT_CHAT_BUBBLE_STROKE_WIDTH, fontSize);
  }
  return normalizeStrokeWidth(raw, fontSize);
}

/**
 * 归一化整份 chat 节（缺失/非对象 → 全默认）。
 * @param {*} section
 * @returns {{petName:string, systemPrompt:string, bubbleTextColor:string,
 *   bubbleStrokeColor:string, bubbleFontFamily:string, bubbleFontSize:number}}
 */
function normalizeChatSection(section) {
  const src = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
  const bubbleFontSize = normalizeBubbleFontSize(src.bubbleFontSize);
  return {
    petName: normalizePetName(src.petName),
    systemPrompt: normalizeSystemPrompt(src.systemPrompt),
    bubbleTextColor: normalizeBubbleTextColor(src.bubbleTextColor),
    bubbleStrokeColor: normalizeBubbleStrokeColor(src.bubbleStrokeColor),
    bubbleFontFamily: normalizeBubbleFontFamily(src.bubbleFontFamily),
    bubbleFontSize,
    // 描边与字号联动：先得字号再钳描边，保证读取/写入同式
    bubbleStrokeWidth: normalizeStrokeWidth(src.bubbleStrokeWidth, bubbleFontSize)
  };
}

/**
 * 归一化气泡字体：trim；空→'Microsoft YaHei'；仅允许字母/数字/空格/中文/逗号/连字符/引号
 * （过滤 `;{}` 等其余字符）；超过 64 个码点截断。
 *
 * 注册表字体别名（`Microsoft YaHei & Microsoft YaHei UI`）里的 `&` 会让 CSS 整条声明失效，
 * 故先截断到首个 `&` 之前，再过滤并折叠空白（与 chat.rs / bridge 同式）。
 * @param {*} value
 * @returns {string}
 */
function normalizeBubbleFontFamily(value) {
  if (typeof value !== 'string') return DEFAULT_CHAT_BUBBLE_FONT;
  const cut = value.search(/[&＆]/);
  let s = (cut === -1 ? value : value.slice(0, cut)).trim();
  if (!s) return DEFAULT_CHAT_BUBBLE_FONT;
  // 白名单：ASCII 字母/数字/空格、中文、半角/全角逗号、连字符、半角/弯引号；其余（含 ;{}）过滤
  s = s.replace(/[^A-Za-z0-9 \u4e00-\u9fff,\uFF0C\-'"\u2018\u2019\u201C\u201D]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return DEFAULT_CHAT_BUBBLE_FONT;
  s = truncateByCodePoints(s, CHAT_BUBBLE_FONT_MAX_CHARS).trim();
  return s || DEFAULT_CHAT_BUBBLE_FONT;
}

/**

 * 严格读取整份配置文档（供 RMW 写入使用，避免宽松读取静默清空已损坏的文件）。
 *
 * 语义：
 *   - 文件不存在（ENOENT）→ `{}`（首次写入时可安全新建，目录由 saveConfigDoc 创建）；
 *   - 文件存在但 JSON 解析失败 / 顶层非对象 → `null`（调用方必须拒绝写入，绝不能覆盖）。
 * @returns {Record<string, any> | null}
 */
function readConfigDocStrict() {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null; // 顶层非对象（数组 / null / 原始值）→ 视为损坏
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    return null; // 其它读取失败 / JSON 损坏 → 不可安全写入
  }
}

/**
 * 从整份配置文档读取 chat 节（**读取视图**：含旧默认迁移，永不写盘）。
 *
 * 迁移：字号旧默认 16 → 18、描边旧默认 1.5 → 0.4；缺失 / 非法 → 新默认；
 * 用户自定义原样保留。依赖字段（字号）先定稿，再按最终字号迁移/钳制描边。
 * 注意：返回的 `systemPrompt` 是**原始保存值**（可能为空），有效默认值由
 * `resolveSystemPrompt` 在读取视图中解析。
 * @param {Record<string, any>} [doc]
 * @returns {{petName:string, systemPrompt:string, bubbleTextColor:string,
 *   bubbleStrokeColor:string, bubbleFontFamily:string, bubbleFontSize:number,
 *   bubbleStrokeWidth:number}}
 */
function readChatSection(doc) {
  const source = doc && typeof doc === 'object' ? doc : loadConfigDoc();
  const chat = normalizeChatSection(source.chat);
  const rawChat = source.chat && typeof source.chat === 'object' && !Array.isArray(source.chat)
    ? source.chat
    : {};
  // 依赖字段先定稿字号（含旧默认迁移），再按最终字号迁移 / 钳制描边。
  const bubbleFontSize = migrateLegacyBubbleFontSize(rawChat.bubbleFontSize);
  const bubbleStrokeWidth = migrateLegacyStrokeWidth(rawChat.bubbleStrokeWidth, bubbleFontSize);
  return { ...chat, bubbleFontSize, bubbleStrokeWidth };
}

/**
 * 写入整份 chat 节（严格 RMW：仅替换顶层 `chat`，其余键原样保留）。
 * 文件损坏 / 顶层非对象 → 返回 false 且不改动文件。
 * @param {*} section 待写入的 chat 节（内部归一化）
 * @returns {boolean} 是否成功写盘
 */
function writeChatSection(section) {
  const doc = readConfigDocStrict();
  if (doc === null) return false;
  // 保留 `chat` 内未知键（严格 RMW），仅用归一化后的已知字段覆盖
  const base = doc.chat && typeof doc.chat === 'object' && !Array.isArray(doc.chat) ? doc.chat : {};
  doc.chat = { ...base, ...normalizeChatSection(section) };
  return saveConfigDoc(doc);
}

/**
 * 读取 chat 配置视图（IPC `pet:get-chat-prefs` 返回值，C-CHAT-PREFS@3）。
 *
 * 永远返回归一化的七字段对象；`systemPrompt` 为按同一份配置 `uiLanguage`
 * 解析后的**有效提示词**（空/旧默认 → 新默认，自定义保留）；不写盘。
 * @returns {{petName:string, systemPrompt:string, bubbleTextColor:string,
 *   bubbleStrokeColor:string, bubbleFontFamily:string, bubbleFontSize:number,
 *   bubbleStrokeWidth:number}}
 */
function getChatPrefsView() {
  const doc = loadConfigDoc();
  const chat = readChatSection(doc);
  const ui = normalizeUiSection(doc.ui);
  return {
    ...chat,
    systemPrompt: resolveSystemPrompt(chat.systemPrompt, ui.uiLanguage)
  };
}

/**
 * 局部更新并持久化 chat 配置（IPC `pet:set-chat-prefs` 实现，C-CHAT-PREFS@3）。
 *
 * 语义：`patch` 可含任意白名单七字段；缺失字段保持原值；未知字段忽略。
 * 字符串字段仅接受 string，字号/描边仅接受 number（归一化钳制）。
 * `systemPrompt` 保存**原始值**（不做默认替换；空串允许）。
 * 写入采用严格 RMW（损坏文件 → false，不覆盖）。返回是否成功写盘。
 * @param {*} patch
 * @returns {boolean}
 */
function applyChatPrefs(patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!input) return false;
  const doc = readConfigDocStrict();
  if (doc === null) return false; // 损坏 / 顶层非对象：拒绝写入，保留原文件
  const next = normalizeChatSection(doc.chat);
  if (typeof input.petName === 'string') next.petName = normalizePetName(input.petName);
  if (typeof input.systemPrompt === 'string') next.systemPrompt = normalizeSystemPrompt(input.systemPrompt);
  if (typeof input.bubbleTextColor === 'string') next.bubbleTextColor = normalizeBubbleTextColor(input.bubbleTextColor);
  if (typeof input.bubbleStrokeColor === 'string') next.bubbleStrokeColor = normalizeBubbleStrokeColor(input.bubbleStrokeColor);
  if (typeof input.bubbleFontFamily === 'string') next.bubbleFontFamily = normalizeBubbleFontFamily(input.bubbleFontFamily);
  if (typeof input.bubbleFontSize === 'number') {
    next.bubbleFontSize = normalizeBubbleFontSize(input.bubbleFontSize);
    // 字号变化后按新字号重新钳制当前描边（即使本次 patch 未显式提交描边）
    next.bubbleStrokeWidth = normalizeStrokeWidth(next.bubbleStrokeWidth, next.bubbleFontSize);
  }
  if (typeof input.bubbleStrokeWidth === 'number') {
    // 与字号联动钳制；若同批 patch 也改了字号，上面的赋值已先生效
    next.bubbleStrokeWidth = normalizeStrokeWidth(input.bubbleStrokeWidth, next.bubbleFontSize);
  }
  // 保留 `chat` 内未知键（严格 RMW），仅用归一化后的已知字段覆盖
  const base = doc.chat && typeof doc.chat === 'object' && !Array.isArray(doc.chat) ? doc.chat : {};
  doc.chat = { ...base, ...next };
  return saveConfigDoc(doc);
}

// ---------------------------------------------------------------------------
// UI 偏好（契约 C-UI-PREFS@2 + showSettingsFab 增量：config.json 顶层 ui 节）
// ---------------------------------------------------------------------------
// 结构：{ uiLanguage: 'zh'|'en', chatStartupHintDismissed: boolean,
//         chatOpenOnDoubleClick: boolean, showSettingsFab: boolean }
// 读取：缺失 / 非法 → 默认值，且绝不因读取而改写文件。
// 写入：**严格 RMW** —— 仅替换/合并顶层 `ui`，保留其它键（含 ui 内未知键）；
//       文件损坏 / 顶层非对象 → false 且原文件字节不变；写入非法值 → false。
const DEFAULT_UI_LANGUAGE = 'zh';
const UI_LANGUAGES = new Set(['zh', 'en']);
const DEFAULT_CHAT_STARTUP_HINT_DISMISSED = false;
/** 双击角色打开聊天输入框的默认开关（R8.3）。 */
const DEFAULT_CHAT_OPEN_ON_DOUBLE_CLICK = true;
/** 主窗「设置」悬浮按钮的默认开关（默认不显示）。 */
const DEFAULT_SHOW_SETTINGS_FAB = false;

/**
 * 默认 UI 偏好（每次返回新对象）。
 * @returns {{uiLanguage:'zh'|'en', chatStartupHintDismissed:boolean,
 *   chatOpenOnDoubleClick:boolean, showSettingsFab:boolean}}
 */
function defaultUiPrefs() {
  return {
    uiLanguage: DEFAULT_UI_LANGUAGE,
    chatStartupHintDismissed: DEFAULT_CHAT_STARTUP_HINT_DISMISSED,
    chatOpenOnDoubleClick: DEFAULT_CHAT_OPEN_ON_DOUBLE_CLICK,
    showSettingsFab: DEFAULT_SHOW_SETTINGS_FAB
  };
}

/**
 * 归一化界面语言：仅接受 'zh' | 'en'，否则回退 'zh'。
 * @param {*} value
 * @returns {'zh'|'en'}
 */
function normalizeUiLanguage(value) {
  return typeof value === 'string' && UI_LANGUAGES.has(value) ? value : DEFAULT_UI_LANGUAGE;
}

/**
 * 归一化整份 ui 节（缺失/非对象 → 全默认；布尔字段缺失 → 各自默认）。
 * @param {*} section
 * @returns {{uiLanguage:'zh'|'en', chatStartupHintDismissed:boolean,
 *   chatOpenOnDoubleClick:boolean, showSettingsFab:boolean}}
 */
function normalizeUiSection(section) {
  const src = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
  return {
    uiLanguage: normalizeUiLanguage(src.uiLanguage),
    chatStartupHintDismissed: typeof src.chatStartupHintDismissed === 'boolean'
      ? src.chatStartupHintDismissed
      : DEFAULT_CHAT_STARTUP_HINT_DISMISSED,
    chatOpenOnDoubleClick: typeof src.chatOpenOnDoubleClick === 'boolean'
      ? src.chatOpenOnDoubleClick
      : DEFAULT_CHAT_OPEN_ON_DOUBLE_CLICK,
    showSettingsFab: typeof src.showSettingsFab === 'boolean'
      ? src.showSettingsFab
      : DEFAULT_SHOW_SETTINGS_FAB
  };
}

/**
 * 从整份配置文档读取 ui 节并归一化（省略 doc 时现读磁盘，宽松读取 → 损坏回退默认）。
 * @param {Record<string, any>} [doc]
 * @returns {{uiLanguage:'zh'|'en', chatStartupHintDismissed:boolean,
 *   chatOpenOnDoubleClick:boolean, showSettingsFab:boolean}}
 */
function readUiSection(doc) {
  const source = doc && typeof doc === 'object' ? doc : loadConfigDoc();
  return normalizeUiSection(source.ui);
}

/**
 * 读取 UI 偏好视图（IPC `pet:get-ui-prefs` 返回值）；永不写盘。
 * @returns {{uiLanguage:'zh'|'en', chatStartupHintDismissed:boolean,
 *   chatOpenOnDoubleClick:boolean, showSettingsFab:boolean}}
 */
function getUiPrefsView() {
  return readUiSection(loadConfigDoc());
}

/**
 * 局部更新并持久化 UI 偏好（IPC `pet:set-ui-prefs` 实现，C-UI-PREFS@2 + showSettingsFab）。
 *
 * 语义：`patch` 为对象；仅 4 个白名单字段参与；写入非法值（uiLanguage 非
 * 'zh'/'en'、布尔字段非布尔）→ false 且不写盘；
 * 严格 RMW（仅替换/合并顶层 ui，保留 ui 内未知键；损坏 JSON → false 不覆盖）。
 * @param {*} patch
 * @returns {boolean}
 */
function applyUiPrefs(patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!input) return false;

  const hasLanguage = Object.prototype.hasOwnProperty.call(input, 'uiLanguage');
  const hasDismissed = Object.prototype.hasOwnProperty.call(input, 'chatStartupHintDismissed');
  const hasDoubleClick = Object.prototype.hasOwnProperty.call(input, 'chatOpenOnDoubleClick');
  const hasShowSettingsFab = Object.prototype.hasOwnProperty.call(input, 'showSettingsFab');
  if (hasLanguage && (typeof input.uiLanguage !== 'string' || !UI_LANGUAGES.has(input.uiLanguage))) {
    return false; // 写入非法语言：拒绝，不写盘
  }
  if (hasDismissed && typeof input.chatStartupHintDismissed !== 'boolean') {
    return false; // 写入非布尔：拒绝，不写盘
  }
  if (hasDoubleClick && typeof input.chatOpenOnDoubleClick !== 'boolean') {
    return false; // 写入非布尔：拒绝，不写盘
  }
  if (hasShowSettingsFab && typeof input.showSettingsFab !== 'boolean') {
    return false; // 写入非布尔：拒绝，不写盘
  }

  const doc = readConfigDocStrict();
  if (doc === null) return false; // 损坏 / 顶层非对象：拒绝写入，保留原文件
  const next = normalizeUiSection(doc.ui);
  if (hasLanguage) next.uiLanguage = input.uiLanguage;
  if (hasDismissed) next.chatStartupHintDismissed = input.chatStartupHintDismissed;
  if (hasDoubleClick) next.chatOpenOnDoubleClick = input.chatOpenOnDoubleClick;
  if (hasShowSettingsFab) next.showSettingsFab = input.showSettingsFab;
  // 保留 `ui` 内未知键（严格 RMW），仅覆盖白名单字段
  const base = doc.ui && typeof doc.ui === 'object' && !Array.isArray(doc.ui) ? doc.ui : {};
  doc.ui = { ...base, ...next };
  return saveConfigDoc(doc);
}

// ---------------------------------------------------------------------------
// AI 记忆存储（契约 C-MEMORY@1：userData/memory.json）
// ---------------------------------------------------------------------------
// 与 config.json 完全独立：不写入 config.json、不写 localStorage。
// 读取：文件缺失 → 默认；JSON 损坏 / 顶层非对象 → 默认视图但标记 corrupt（所有写命令
//       必须拒绝且不覆盖原文件）。
// 写入：临时文件 + rename 原子替换；目录不存在时创建。
// 隐私：不打印任何正文 / 摘要。
const MEMORY_FILE_NAME = 'memory.json';
const MEMORY_VERSION = 1;
const MEMORY_DEFAULT_ENABLED = true;
const MEMORY_DEFAULT_HISTORY_LIMIT = 20;
const MEMORY_HISTORY_LIMIT_MIN = 0;
const MEMORY_HISTORY_LIMIT_MAX = 50;
const MEMORY_MAX_ITEMS = 200;
const MEMORY_ITEM_CONTENT_MAX_CHARS = 4000;
const MEMORY_SUMMARY_MAX_CHARS = 8000;
const MEMORY_ROLES = new Set(['user', 'assistant']);

/** memory.json 绝对路径（依赖 app ready 后的 userData 解析）。 */
function getMemoryPath() {
  return path.join(app.getPath('userData'), MEMORY_FILE_NAME);
}

/**
 * 归一化记忆条数上限：有限数字 → 截断取整并钳制 0..50；其余 → 20。
 * @param {*} value
 * @returns {number}
 */
function normalizeMemoryHistoryLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MEMORY_DEFAULT_HISTORY_LIMIT;
  return Math.min(MEMORY_HISTORY_LIMIT_MAX, Math.max(MEMORY_HISTORY_LIMIT_MIN, Math.trunc(value)));
}

/**
 * 归一化长期摘要：仅字符串；保留换行；≤8000 码点；非字符串 → 空串。
 * @param {*} value
 * @returns {string}
 */
function normalizeMemorySummary(value) {
  if (typeof value !== 'string') return '';
  return truncateByCodePoints(value, MEMORY_SUMMARY_MAX_CHARS);
}

/**
 * 归一化记忆角色：仅 `user` / `assistant`，其余 → null（调用方丢弃该条）。
 * @param {*} value
 * @returns {'user'|'assistant'|null}
 */
function normalizeMemoryRole(value) {
  return typeof value === 'string' && MEMORY_ROLES.has(value) ? value : null;
}

/**
 * 归一化记忆正文：仅非空字符串；≤4000 码点；非法 → null（调用方丢弃）。
 * @param {*} value
 * @returns {string|null}
 */
function normalizeMemoryContent(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return truncateByCodePoints(value, MEMORY_ITEM_CONTENT_MAX_CHARS);
}

/**
 * 归一化 createdAtMs：有限正数 → 截断取整；其余 → 当前时间（毫秒）。
 * @param {*} value
 * @returns {number}
 */
function normalizeMemoryCreatedAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return Date.now();
}

/**
 * 生成唯一记忆 id：`${createdAtMs}-${seq}`（同一批次 seq 递增）；
 * 若与已有 id 冲突则继续递增，直到出现随机后缀兜底。
 * @param {number} createdAtMs
 * @param {Set<string>} usedIds 已占用 id（读写用）
 * @param {{n:number}} seqRef 批次内全局序号引用
 * @returns {string}
 */
function createMemoryId(createdAtMs, usedIds, seqRef) {
  const state = seqRef && typeof seqRef.n === 'number' ? seqRef : { n: 0 };
  for (let i = 0; i < 1000; i += 1) {
    state.n += 1;
    const candidate = `${createdAtMs}-${state.n}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  // 极端兜底：同毫秒内已被占用过多（或重启后历史 id 恰好撞车）→ 随机后缀
  let candidate = '';
  do {
    candidate = `${createdAtMs}-${Math.random().toString(36).slice(2, 8)}`;
  } while (usedIds.has(candidate));
  return candidate;
}

/**
 * 默认记忆文档（每次返回新对象）。
 * @returns {{version:number, enabled:boolean, historyLimit:number, summary:string,
 *   history:Array<{id:string,role:string,content:string,createdAtMs:number}>}}
 */
function createDefaultMemoryDoc() {
  return {
    version: MEMORY_VERSION,
    enabled: MEMORY_DEFAULT_ENABLED,
    historyLimit: MEMORY_DEFAULT_HISTORY_LIMIT,
    summary: '',
    history: []
  };
}

/**
 * 归一化整份记忆文档：过滤非法 role / 空 content 项，按 createdAtMs 升序，
 * 超过 200 条从最旧淘汰；补齐缺失 / 冲突 id（保证唯一）。
 * @param {*} raw JSON.parse 结果
 * @returns {{version:number, enabled:boolean, historyLimit:number, summary:string,
 *   history:Array<{id:string,role:string,content:string,createdAtMs:number}>}}
 */
function normalizeMemoryDoc(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const list = Array.isArray(src.history) ? src.history : [];

  const valid = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const role = normalizeMemoryRole(item.role);
    const content = normalizeMemoryContent(item.content);
    if (!role || content === null) continue;
    const createdAtMs = normalizeMemoryCreatedAtMs(item.createdAtMs);
    const existingId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    valid.push({ id: existingId, role, content, createdAtMs });
  }

  valid.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const kept = valid.length > MEMORY_MAX_ITEMS ? valid.slice(-MEMORY_MAX_ITEMS) : valid;

  const usedIds = new Set();
  const seqRef = { n: 0 };
  const history = [];
  for (const item of kept) {
    let id = item.id;
    if (!id || usedIds.has(id)) id = createMemoryId(item.createdAtMs, usedIds, seqRef);
    usedIds.add(id);
    history.push({ id, role: item.role, content: item.content, createdAtMs: item.createdAtMs });
  }

  return {
    version: MEMORY_VERSION,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : MEMORY_DEFAULT_ENABLED,
    historyLimit: normalizeMemoryHistoryLimit(src.historyLimit),
    summary: normalizeMemorySummary(src.summary),
    history
  };
}

/**
 * 读取记忆文档。
 * @returns {{doc:object, corrupt:boolean}}
 *   - 文件不存在 / 可正常解析 → corrupt=false（写命令可新建 / 更新）；
 *   - 读取失败（非 ENOENT）/ JSON 损坏 / 顶层非对象 → corrupt=true（写命令必须拒绝）。
 */
function readMemoryDoc() {
  let raw;
  try {
    raw = fs.readFileSync(getMemoryPath(), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { doc: createDefaultMemoryDoc(), corrupt: false };
    return { doc: createDefaultMemoryDoc(), corrupt: true };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { doc: createDefaultMemoryDoc(), corrupt: true };
    }
    return { doc: normalizeMemoryDoc(parsed), corrupt: false };
  } catch (_err) {
    return { doc: createDefaultMemoryDoc(), corrupt: true };
  }
}

/**
 * 记忆文档 → 对前端的只读视图（MemoryStateView，camelCase；不含 version）。
 * @param {object} doc
 * @returns {{enabled:boolean, historyLimit:number, summary:string,
 *   history:Array<{id:string,role:string,content:string,createdAtMs:number}>}}
 */
function toMemoryStateView(doc) {
  const src = doc && typeof doc === 'object' ? doc : createDefaultMemoryDoc();
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : MEMORY_DEFAULT_ENABLED,
    historyLimit: normalizeMemoryHistoryLimit(src.historyLimit),
    summary: normalizeMemorySummary(src.summary),
    history: Array.isArray(src.history)
      ? src.history.map((item) => ({
        id: item.id,
        role: item.role,
        content: item.content,
        createdAtMs: item.createdAtMs
      }))
      : []
  };
}

/** 默认记忆视图（文件缺失 / 损坏时的读取回退，不写盘）。 */
function defaultMemoryStateView() {
  return toMemoryStateView(createDefaultMemoryDoc());
}

/**
 * 读取记忆状态视图（IPC `pet:get-memory-state` 实现，C-MEMORY@1）。
 * 永不抛错；缺失 / 损坏 → 默认视图且不写盘。
 * @returns {object}
 */
function getMemoryStateView() {
  return toMemoryStateView(readMemoryDoc().doc);
}

/**
 * 原子写入整份记忆文档（临时文件 → rename）。
 * @param {object} doc
 * @returns {boolean}
 */
function writeMemoryDoc(doc) {
  const target = getMemoryPath();
  const dir = path.dirname(target);
  const tmp = path.join(
    dir,
    `.${MEMORY_FILE_NAME}.${process.pid}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_cleanupErr) {
      // 清理临时文件失败不影响结果（下次启动前不会被读取）
    }
    console.error('[main] 写入记忆文件失败：', err && err.message);
    return false;
  }
}

/**
 * 严格读改写记忆文档：文件损坏 → 直接 false（不覆盖）；mutator 返回 false → false。
 * @param {(doc:object)=>boolean|void} mutator
 * @returns {boolean}
 */
function mutateMemoryDoc(mutator) {
  const { doc, corrupt } = readMemoryDoc();
  if (corrupt) return false; // 损坏文件：拒绝写，保留原文件
  let result;
  try {
    result = mutator(doc);
  } catch (err) {
    console.error('[main] 更新记忆失败：', err && err.message);
    return false;
  }
  if (result === false) return false;
  doc.version = MEMORY_VERSION;
  return writeMemoryDoc(doc);
}

/**
 * 更新记忆设置（IPC `pet:set-memory-settings`，C-MEMORY@1）。
 * 仅布尔 enabled / 有限数字 historyLimit 参与；无有效字段或非法 → false。
 * @param {*} patch
 * @returns {boolean}
 */
function setMemorySettings(patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : null;
  if (!input) return false;
  const hasEnabled = Object.prototype.hasOwnProperty.call(input, 'enabled');
  const hasLimit = Object.prototype.hasOwnProperty.call(input, 'historyLimit');
  if (hasEnabled && typeof input.enabled !== 'boolean') return false;
  if (hasLimit && (typeof input.historyLimit !== 'number' || !Number.isFinite(input.historyLimit))) {
    return false;
  }
  if (!hasEnabled && !hasLimit) return false;
  return mutateMemoryDoc((doc) => {
    if (hasEnabled) doc.enabled = input.enabled;
    if (hasLimit) doc.historyLimit = normalizeMemoryHistoryLimit(input.historyLimit);
  });
}

/**
 * 追加记忆条目（IPC `pet:append-memory-items`，C-MEMORY@1）。
 * 过滤非法 role / 空 content；每条截断 4000；追加后裁剪到 200；至少 1 条有效才写。
 * @param {*} items
 * @returns {boolean}
 */
function appendMemoryItems(items) {
  const list = Array.isArray(items) ? items : [];
  const prepared = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const role = normalizeMemoryRole(item.role);
    const content = normalizeMemoryContent(item.content);
    if (!role || content === null) continue;
    prepared.push({ role, content });
  }
  if (prepared.length === 0) return false;

  return mutateMemoryDoc((doc) => {
    const usedIds = new Set(doc.history.map((item) => item.id));
    const seqRef = { n: 0 };
    for (const entry of prepared) {
      const createdAtMs = Date.now();
      const id = createMemoryId(createdAtMs, usedIds, seqRef);
      usedIds.add(id);
      doc.history.push({ id, role: entry.role, content: entry.content, createdAtMs });
    }
    if (doc.history.length > MEMORY_MAX_ITEMS) {
      doc.history = doc.history.slice(-MEMORY_MAX_ITEMS);
    }
  });
}

/**
 * 按 id 删除单条记忆（IPC `pet:delete-memory-item`）；找不到 → false 且不写。
 * @param {*} id
 * @returns {boolean}
 */
function deleteMemoryItem(id) {
  if (typeof id !== 'string' || !id.trim()) return false;
  const target = id.trim();
  return mutateMemoryDoc((doc) => {
    const index = doc.history.findIndex((item) => item.id === target);
    if (index < 0) return false;
    doc.history.splice(index, 1);
  });
}

/**
 * 清空对话历史（IPC `pet:clear-memory-history`）；保留 enabled / historyLimit / summary。
 * @returns {boolean}
 */
function clearMemoryHistory() {
  return mutateMemoryDoc((doc) => {
    doc.history = [];
  });
}

/**
 * 写入长期摘要（IPC `pet:set-memory-summary`）；空串表示清空；非字符串 → false。
 * @param {*} summary
 * @returns {boolean}
 */
function setMemorySummary(summary) {
  if (typeof summary !== 'string') return false;
  const next = normalizeMemorySummary(summary);
  return mutateMemoryDoc((doc) => {
    doc.summary = next;
  });
}

/**
 * 清空全部记忆（IPC `pet:clear-all-memory`）：历史置空 + 摘要置空；保留 enabled / historyLimit。
 * @returns {boolean}
 */
function clearAllMemory() {
  return mutateMemoryDoc((doc) => {
    doc.history = [];
    doc.summary = '';
  });
}

// ---------------------------------------------------------------------------
// 检查更新（契约 C-UPDATE-CHECK@1：仅提示，不下载 / 不安装 / 不写配置）
// ---------------------------------------------------------------------------
const UPDATE_REPOSITORY = 'Aerdgareo/MoeDesktopPet';
// 版本发现入口：github.com 的 /releases/latest 会 302 到 /releases/tag/{tag}。
// 不使用 GitHub REST API 域（部分网络下不可达），只读取重定向 Location。
const UPDATE_RELEASES_LATEST_URL = `https://github.com/${UPDATE_REPOSITORY}/releases/latest`;
const UPDATE_TIMEOUT_MS = 8000;
/** release tag 在 URL 路径中的固定片段。 */
const UPDATE_TAG_PATH_MARKER = '/releases/tag/';

/**
 * 从重定向 `Location` 中解析 release tag（纯函数）。
 * 只认包含 `/releases/tag/` 的 URL（绝对或相对均可），取该片段之后、
 * 查询串 `?` / 片段 `#` 之前的部分，并去掉尾部 `/`。
 * 例：`https://github.com/Aerdgareo/MoeDesktopPet/releases/tag/v2.0.0` -> `'v2.0.0'`；
 * `.../releases/latest`（无 tag）-> `null`。
 * @param {*} location
 * @returns {string|null}
 */
function parseTagFromLocation(location) {
  if (typeof location !== 'string') return null;
  const trimmed = location.trim();
  if (!trimmed) return null;
  const index = trimmed.indexOf(UPDATE_TAG_PATH_MARKER);
  if (index < 0) return null;
  const rest = trimmed.slice(index + UPDATE_TAG_PATH_MARKER.length);
  const tag = rest.split(/[?#]/)[0].trim().replace(/\/+$/, '');
  return tag || null;
}

/**
 * 解析 `major.minor.patch` 版本号（允许前缀 `v`、允许 `-prerelease` / `+build` 后缀）。
 * @param {*} raw
 * @returns {[number, number, number]|null}
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 比较两个已解析版本：a>b → 1；a<b → -1；相等 → 0。
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left > right) return 1;
    if (left < right) return -1;
  }
  return 0;
}

/**
 * 构造 UpdateResult（三态固定形状；status=error 时 error 必为非空脱敏文本）。
 * @param {'update'|'latest'|'error'} status
 * @param {string} currentVersion
 * @param {string} [latestVersion]
 * @param {string} [error]
 * @returns {{status:string, currentVersion:string, latestVersion?:string, releaseUrl:string, error?:string}}
 */
function buildUpdateResult(status, currentVersion, latestVersion, error) {
  const result = { status, currentVersion, releaseUrl: UPDATE_RELEASES_LATEST_URL };
  if (typeof latestVersion === 'string' && latestVersion) result.latestVersion = latestVersion;
  if (status === 'error') result.error = error || '网络失败';
  return result;
}

/**
 * GET `releases/latest` 并读取 302 的 Location（https、8s 超时、固定 User-Agent）。
 * Node 的 `https.get` 本身不跟随重定向，这里显式只接受 3xx 并丢弃响应体。
 * 任何失败都 resolve { ok:false }，不 reject。
 * @returns {Promise<{ok:boolean, location?:string}>}
 */
function fetchLatestReleaseLocation() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = https.get(
        UPDATE_RELEASES_LATEST_URL,
        {
          headers: {
            Accept: 'text/html',
            'User-Agent': 'MoeDesktopPet'
          }
        },
        (res) => {
          // 不跟随重定向：只读 3xx 的 Location，响应体直接丢弃。
          res.resume();
          const status = res.statusCode || 0;
          if (status < 300 || status >= 400) {
            finish({ ok: false });
            return;
          }
          const location = res.headers && res.headers.location;
          if (typeof location !== 'string' || !location) {
            finish({ ok: false });
            return;
          }
          finish({ ok: true, location });
        }
      );
    } catch (_err) {
      finish({ ok: false });
      return;
    }
    req.setTimeout(UPDATE_TIMEOUT_MS, () => {
      req.destroy();
      finish({ ok: false });
    });
    req.on('error', () => finish({ ok: false }));
  });
}

/**
 * 检查 GitHub 最新 release（IPC `pet:check-latest-release` 实现，C-UPDATE-CHECK@1）。
 * 永不抛错；三态 `update` / `latest` / `error`；不下载 / 不安装 / 不写配置。
 * @returns {Promise<object>}
 */
async function checkLatestRelease() {
  const currentVersion = getAppVersion();
  try {
    const current = parseSemver(currentVersion);
    if (!current) return buildUpdateResult('error', currentVersion, undefined, '当前版本无法解析');

    const response = await fetchLatestReleaseLocation();
    if (!response || response.ok !== true) {
      return buildUpdateResult('error', currentVersion, undefined, '网络失败');
    }

    const tagName = parseTagFromLocation(response.location);
    const latest = parseSemver(tagName);
    if (!latest) return buildUpdateResult('error', currentVersion, undefined, '版本号无法解析');

    const latestVersion = tagName.trim().replace(/^v/i, '');
    const comparison = compareSemver(latest, current);
    return buildUpdateResult(comparison > 0 ? 'update' : 'latest', currentVersion, latestVersion);
  } catch (_err) {
    return buildUpdateResult('error', currentVersion, undefined, '网络失败');
  }
}

// ---------------------------------------------------------------------------
// 系统浏览器打开白名单外链（契约 C-EXTERNAL-LINK@1）
// ---------------------------------------------------------------------------
/** 唯一允许的 URL 前缀（含 /releases/latest 等子路径）。 */
const EXTERNAL_URL_ALLOWED_PREFIX = `https://github.com/${UPDATE_REPOSITORY}`;
const EXTERNAL_URL_MAX_LENGTH = 2048;

/**
 * 校验外部链接是否在白名单内（纯函数）。
 * @param {*} url
 * @returns {boolean}
 */
function isAllowedExternalUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > EXTERNAL_URL_MAX_LENGTH) return false;
  return trimmed.startsWith(EXTERNAL_URL_ALLOWED_PREFIX);
}

/**
 * 用系统默认浏览器打开白名单链接（IPC `pet:open-external-url` 实现，C-EXTERNAL-LINK@1）。
 * 非白名单 → false 且不调用；`shell.openExternal` 异常 → false。不打开应用内窗口、不改配置。
 * @param {*} url
 * @returns {Promise<boolean>}
 */
async function openExternalUrl(url) {
  if (!isAllowedExternalUrl(url)) return false;
  try {
    await shell.openExternal(url.trim());
    return true;
  } catch (err) {
    console.warn('[main] 打开外部链接失败：', err && err.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 真实应用版本（契约 C-APP-INFO@1）
// ---------------------------------------------------------------------------
/**
 * 读取运行时真实版本（IPC `pet:get-app-version`）；异常回退 '1.1.0'。
 * @returns {string}
 */
function getAppVersion() {
  try {
    const version = app.getVersion();
    return typeof version === 'string' && version ? version : '1.1.0';
  } catch (_err) {
    return '1.1.0';
  }
}

// ---------------------------------------------------------------------------
// 系统字体枚举（契约 C-FONT-LIST@1）
// ---------------------------------------------------------------------------
// 零新依赖：通过 PowerShell 读取 Windows 字体注册表（HKLM/HKCU）的 Fonts 值名。
// 进程内缓存：成功缓存整个进程生命周期；失败缓存 60s（避免每次打开都卡 15s）。
// 任何异常都返回内置默认列表 { fonts, fallback:true }，不抛错、不阻塞 UI。
const DEFAULT_SYSTEM_FONTS = Object.freeze([
  'Microsoft YaHei',
  'SimSun',
  'SimHei',
  'KaiTi',
  'Arial',
  'Segoe UI',
  'Consolas',
  'Times New Roman'
]);
const SYSTEM_FONT_MAX_ITEMS = 500;
const SYSTEM_FONT_MAX_CHARS = 128;
const FONT_ENUM_TIMEOUT_MS = 15000;
const FONT_CACHE_FAILURE_TTL_MS = 60 * 1000;
const FONT_REGISTRY_PATHS = [
  'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
];

/** 进程内字体缓存：{ value: {fonts:string[],fallback:boolean}, expiresAt:number } | null */
let systemFontsCache = null;

/**
 * 构造读取字体注册表的 PowerShell 脚本（单行；-NoProfile -NonInteractive 执行）。
 * @returns {string}
 */
function buildFontEnumerationScript() {
  const paths = FONT_REGISTRY_PATHS.map((p) => `'${p.replace(/'/g, "''")}'`).join(',');
  return [
    `$paths = @(${paths});`,
    'foreach ($p in $paths) {',
    '  if (Test-Path -LiteralPath $p) {',
    '    $item = Get-Item -LiteralPath $p;',
    '    foreach ($name in $item.GetValueNames()) { if ($name) { Write-Output $name } }',
    '  }',
    '}'
  ].join(' ');
}

/**
 * 去掉字体注册表值名中的 `(TrueType)` / `(OpenType)` 后缀。
 * @param {string} name
 * @returns {string}
 */
function stripFontSuffix(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/\s*\((?:TrueType|OpenType)\)\s*$/i, '').trim();
}

/**
 * 去掉字体族别名段：注册表值名形如 `Microsoft YaHei & Microsoft YaHei UI`。
 * `&` 不是合法的 CSS `font-family` 族名字符，保留会让整条声明失效（换字体看似没效果），
 * 因此只保留首个 `&` 之前的族名。
 * @param {string} name
 * @returns {string}
 */
function stripFontAlias(name) {
  if (typeof name !== 'string') return '';
  const idx = name.search(/[&＆]/);
  return (idx === -1 ? name : name.slice(0, idx)).trim();
}

/**
 * 解析 PowerShell 输出（每行一个字体名），去后缀、去别名段、丢弃空行。
 * @param {string} stdout
 * @returns {string[]}
 */
function parseFontRegistryOutput(stdout) {
  if (typeof stdout !== 'string') return [];
  return stdout
    .split(/\r?\n/)
    .map((line) => stripFontAlias(stripFontSuffix(line)))
    .filter((name) => !!name);
}

/**
 * 清洗字体清单：trim；丢弃空串与长度 >128 的项；大小写不敏感去重；
 * 按 `localeCompare('en')` 排序；截断到 500。
 * @param {*} rawList
 * @returns {string[]}
 */
function cleanSystemFontList(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const seen = new Set();
  const cleaned = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name) continue;
    if (Array.from(name).length > SYSTEM_FONT_MAX_CHARS) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(name);
  }
  cleaned.sort((a, b) => a.localeCompare(b, 'en'));
  return cleaned.slice(0, SYSTEM_FONT_MAX_ITEMS);
}

/**
 * 内置默认字体结果（fallback=true）。
 * @returns {{fonts:string[], fallback:boolean}}
 */
function defaultSystemFontList() {
  return { fonts: DEFAULT_SYSTEM_FONTS.slice(), fallback: true };
}

/**
 * 通过 PowerShell 枚举系统字体（15s 超时；失败返回空数组）。
 * @returns {Promise<string[]>}
 */
function enumerateSystemFontsViaPowerShell() {
  return new Promise((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildFontEnumerationScript()],
        { windowsHide: true, timeout: FONT_ENUM_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) {
            resolve([]);
            return;
          }
          resolve(parseFontRegistryOutput(String(stdout || '')));
        }
      );
    } catch (_err) {
      resolve([]);
    }
  });
}

/**
 * 克隆字体结果，避免调用方（含测试钩子）篡改进程内缓存。
 * @param {{fonts:string[], fallback:boolean}} value
 * @returns {{fonts:string[], fallback:boolean}}
 */
function cloneSystemFontList(value) {
  const fonts = value && Array.isArray(value.fonts) ? value.fonts.slice() : DEFAULT_SYSTEM_FONTS.slice();
  return { fonts, fallback: !!(value && value.fallback) };
}

/**
 * 列出系统字体（IPC `pet:list-system-fonts`）；进程内缓存，失败降级为默认列表。
 * 永不抛出。
 * @returns {Promise<{fonts:string[], fallback:boolean}>}
 */
async function listSystemFonts() {
  const now = Date.now();
  if (systemFontsCache && systemFontsCache.expiresAt > now) {
    return cloneSystemFontList(systemFontsCache.value);
  }

  let result;
  try {
    const cleaned = cleanSystemFontList(await enumerateSystemFontsViaPowerShell());
    if (cleaned.length > 0) {
      result = { fonts: cleaned, fallback: false };
      systemFontsCache = { value: result, expiresAt: Infinity };
    } else {
      result = defaultSystemFontList();
      systemFontsCache = { value: result, expiresAt: now + FONT_CACHE_FAILURE_TTL_MS };
    }
  } catch (_err) {
    result = defaultSystemFontList();
    systemFontsCache = { value: result, expiresAt: now + FONT_CACHE_FAILURE_TTL_MS };
  }
  return cloneSystemFontList(result);
}

// ---------------------------------------------------------------------------
// 聊天记录导出（契约 C-CHAT-EXPORT@1）
// ---------------------------------------------------------------------------
// 分层职责：前端构建并脱敏正文；后端只做参数校验 → 系统保存对话框 → UTF-8 写文件。
// 本层不格式化内容、不读取 chat 配置、不打印正文。
const CHAT_EXPORT_FORMATS = new Set(['txt', 'json', 'md']);
const CHAT_EXPORT_MAX_BYTES = 2 * 1024 * 1024;
const CHAT_EXPORT_FILENAME_MAX_CHARS = 120;
const CHAT_EXPORT_ERROR = '保存聊天记录失败';

/**
 * 归一化导出格式：小写后必须在 {txt,json,md}；否则 null。
 * @param {*} value
 * @returns {'txt'|'json'|'md'|null}
 */
function normalizeChatExportFormat(value) {
  if (typeof value !== 'string') return null;
  const format = value.trim().toLowerCase();
  return CHAT_EXPORT_FORMATS.has(format) ? format : null;
}

/**
 * 清洗导出文件名：仅取 basename、去非法字符、长度 ≤120；扩展名不匹配时按 format 追加。
 * @param {*} value 前端建议文件名
 * @param {'txt'|'json'|'md'} format 已归一化格式
 * @returns {string}
 */
function sanitizeChatExportFileName(value, format) {
  const ext = `.${format}`;
  let base = typeof value === 'string' ? value.trim() : '';
  base = base.replace(/^.*[\\/]/, ''); // 仅取 basename，防目录穿越
  base = base.replace(/[\u0000-\u001F<>:"|?*]/g, '').trim(); // 去除 Windows 非法文件名字符
  if (!base) base = `MoeDesktopPet-chat${ext}`;
  if (!base.toLowerCase().endsWith(ext)) base += ext;
  if (base.toLowerCase() === ext) base = `MoeDesktopPet-chat${ext}`;
  if (Array.from(base).length > CHAT_EXPORT_FILENAME_MAX_CHARS) {
    const stem = base.slice(0, Math.max(0, base.length - ext.length));
    base = truncateByCodePoints(stem, CHAT_EXPORT_FILENAME_MAX_CHARS - ext.length) + ext;
  }
  return base;
}

/**
 * 校验导出入参（纯函数）：对象、白名单格式、非空且 ≤2MB（UTF-8 字节）、文件名清洗。
 * @param {*} payload { content, format, defaultFileName }
 * @returns {{content:string, format:'txt'|'json'|'md', fileName:string} | null}
 */
function validateChatExportPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const format = normalizeChatExportFormat(payload.format);
  if (!format) return null;
  if (typeof payload.content !== 'string' || payload.content.length === 0) return null;
  if (Buffer.byteLength(payload.content, 'utf8') > CHAT_EXPORT_MAX_BYTES) return null;
  return {
    content: payload.content,
    format,
    fileName: sanitizeChatExportFileName(payload.defaultFileName, format)
  };
}

/**
 * 保存聊天记录（IPC `pet:save-chat-export` 实现）。
 *
 * 语义：校验失败 / 写盘失败 → `{ok:false,canceled:false,error:'保存聊天记录失败'}`；
 * 用户取消 → `{ok:true,canceled:true}`；成功 → `{ok:true,canceled:false,path}`。
 * 日志不含正文 / Key / 完整路径以外的敏感信息。
 * @param {Electron.IpcMainInvokeEvent} event
 * @param {*} payload
 * @returns {Promise<{ok:boolean, canceled:boolean, path?:string, error?:string}>}
 */
async function saveChatExport(event, payload) {
  const validated = validateChatExportPayload(payload);
  if (!validated) {
    return { ok: false, canceled: false, error: CHAT_EXPORT_ERROR };
  }

  try {
    const owner = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    const result = await dialog.showSaveDialog(owner || mainWindow || undefined, {
      title: '保存聊天记录',
      defaultPath: validated.fileName,
      filters: [
        { name: 'Text', extensions: ['txt'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'Markdown', extensions: ['md'] }
      ]
    });

    if (!result || result.canceled === true || typeof result.filePath !== 'string' || !result.filePath) {
      return { ok: true, canceled: true };
    }

    // 导出目录缺失时创建（用户手输不存在的深层路径也能落盘），与 Tauri 端 `create_dir_all` 对齐。
    await fs.promises.mkdir(path.dirname(result.filePath), { recursive: true });
    await fs.promises.writeFile(result.filePath, validated.content, 'utf8');
    return { ok: true, canceled: false, path: result.filePath };
  } catch (err) {
    console.error('[main] 保存聊天记录失败：', err && err.message);
    return { ok: false, canceled: false, error: CHAT_EXPORT_ERROR };
  }
}

// 自定义协议 `petmodels`：渲染进程通过它读取外部 models/ 下的模型与贴图/动作等资源。
// 必须在 app ready 之前登记为 privileged，才能作为「标准协议」参与相对 URL 解析、
// fetch 与子资源加载（贴图、moc3、物理、动作等）。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'petmodels',
    privileges: {
      standard: true,        // 标准协议：支持 host/path 语义与相对 URL 解析
      secure: true,          // 视为安全来源，规避混合内容 / 安全告警
      supportFetchAPI: true, // 允许 fetch('petmodels://...')
      stream: true,          // 允许流式响应（大贴图 / 模型资源）
      bypassCSP: true        // 不受页面 CSP 限制（本工程页面无 CSP，防御性开启）
    }
  }
]);

let mainWindow = null;
let tray = null;
let isQuitting = false;

// ---------------------------------------------------------------------------
// 单实例：桌面宠物同时只允许运行一个实例，二次启动时唤回已有窗口
// ---------------------------------------------------------------------------
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

// Windows 透明窗口下，默认层级（'floating'）的 alwaysOnTop 实测不生效，
// 必须显式指定更高层级；实测 'pop-up-menu' 起生效，且比 'screen-saver' 干扰更小。
const ALWAYS_ON_TOP_LEVEL = 'pop-up-menu';

function createWindow() {
  // 铺满主显示器「工作区」（workArea 已排除任务栏 / 停靠栏 / 系统菜单栏），
  // 同时保留 workArea 的左上角偏移，兼容主屏原点不为 (0,0) 的多显示器场景。
  const { x, y, width, height } = screen.getPrimaryDisplay().workArea;

  mainWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,        // 透明背景，仅绘制宠物像素
    frame: false,             // 无边框
    resizable: false,         // 固定尺寸，避免误拖拽改变布局
    hasShadow: false,         // 透明窗口关闭阴影，防止出现灰边
    alwaysOnTop: true,        // 置顶
    skipTaskbar: false,       // 保留任务栏入口，便于找回窗口
    fullscreenable: false,
    show: false,              // 就绪后再显示，减少启动闪白
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // 默认整窗穿透。forward:true 让页面在穿透状态下仍能收到 mousemove 事件，
  // 前端据此判断光标是否落在宠物身上，再通过 pet:set-interactive 动态恢复交互。
  mainWindow.setIgnoreMouseEvents(true, { forward: true });

  // 真正置顶：构造项的 alwaysOnTop 与不带层级的 setAlwaysOnTop 在 Windows 透明窗口下
  // 均不生效（isAlwaysOnTop() 仍为 false），必须显式指定层级。
  mainWindow.setAlwaysOnTop(true, ALWAYS_ON_TOP_LEVEL);

  // 加载共享前端。若前端尚未产出（并行任务未完成 / 文件缺失），
  // 退化加载一个内联提示页，保证外壳本身可独立启动、便于自测。
  mainWindow.loadFile(WEB_INDEX).catch((err) => {
    console.error('[main] 加载 web/index.html 失败：', err && err.message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(
        'data:text/html;charset=utf-8,' + encodeURIComponent(buildFallbackHtml())
      );
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  // 置顶状态由外部（如系统）变化时，同步托盘勾选状态
  mainWindow.on('always-on-top-changed', () => updateTrayMenu());

  // 关闭请求（如前端调用 window.close()）默认改为「隐藏到托盘」，
  // 仅当真正退出（托盘/菜单退出、before-quit）时才销毁窗口。
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    updateTrayMenu();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    updateTrayMenu();
  });
}

/** 前端缺失时的兜底提示页（纯内联 HTML，不依赖任何外部资源） */
function buildFallbackHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>MoeDesktopPet</title>
<style>
  html, body { margin: 0; height: 100%; background: rgba(20, 24, 34, 0.85);
    font-family: "Microsoft YaHei", system-ui, sans-serif; color: #e6e9f0; }
  .wrap { height: 100%; display: flex; flex-direction: column; align-items: center;
    justify-content: center; text-align: center; padding: 24px; box-sizing: border-box; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  code { background: rgba(255,255,255,0.1); padding: 2px 6px; border-radius: 4px; }
  p { margin: 6px 0; font-size: 13px; line-height: 1.6; color: #b9c0cf; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>桌面宠物外壳已启动</h1>
    <p>未找到前端入口：<code>web/index.html</code></p>
    <p>请先由 web 前端任务产出页面后重启（<code>npm start</code>）。</p>
  </div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// 独立设置窗口（契约 C-SETTINGS-WINDOW-SHELL@1）
// ---------------------------------------------------------------------------
// 普通应用窗口（非透明、含系统标题栏、可缩放、默认非置顶、任务栏可见）；
// 单例：已存在则 show + focus，不重复创建（R1.2 / R1.3）。
const SETTINGS_WINDOW_WIDTH = 920;
const SETTINGS_WINDOW_HEIGHT = 700;
const SETTINGS_WINDOW_MIN_WIDTH = 640;
const SETTINGS_WINDOW_MIN_HEIGHT = 480;

/** 设置窗口单例引用（关闭后置空，便于下次重建） */
let settingsWindow = null;

/**
 * 设置窗口兜底提示页（前端产物缺失时保证外壳可独立启动、便于自测）。
 * @returns {string} 内联 HTML
 */
function buildSettingsFallbackHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>MoeDesktopPet - 设置</title>
<style>
  html, body { margin: 0; height: 100%; background: #1e2330;
    font-family: "Microsoft YaHei", system-ui, sans-serif; color: #e6e9f0; }
  .wrap { height: 100%; display: flex; flex-direction: column; align-items: center;
    justify-content: center; text-align: center; padding: 24px; box-sizing: border-box; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  code { background: rgba(255,255,255,0.1); padding: 2px 6px; border-radius: 4px; }
  p { margin: 6px 0; font-size: 13px; line-height: 1.6; color: #b9c0cf; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>设置窗口已启动</h1>
    <p>未找到设置页：<code>web/settings.html</code></p>
    <p>请先由 web 前端任务产出页面后重试。</p>
  </div>
</body>
</html>`;
}

/**
 * 创建或聚焦设置窗口（单例）。
 *
 * 已存在 → `show()` + `focus()`（最小化时先恢复）；不存在 → 按契约属性创建。
 * 失败只返回可读结果，绝不抛出未捕获异常（日志不含任何密钥）。
 * @returns {{ok:boolean, error?:string}}
 */
function createOrFocusSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    try {
      if (settingsWindow.isMinimized()) settingsWindow.restore();
      settingsWindow.show();
      settingsWindow.focus();
    } catch (err) {
      console.warn('[main] 聚焦设置窗口失败：', err && err.message);
    }
    return { ok: true };
  }

  try {
    settingsWindow = new BrowserWindow({
      width: SETTINGS_WINDOW_WIDTH,
      height: SETTINGS_WINDOW_HEIGHT,
      minWidth: SETTINGS_WINDOW_MIN_WIDTH,
      minHeight: SETTINGS_WINDOW_MIN_HEIGHT,
      title: 'MoeDesktopPet - 设置',
      transparent: false,        // 普通窗口：不透明
      frame: true,               // 系统标题栏，可拖动
      resizable: true,           // 可改变尺寸
      alwaysOnTop: false,        // 默认非置顶
      skipTaskbar: false,        // 任务栏可见
      center: true,              // 首次打开居中，避免落在屏幕角落
      autoHideMenuBar: true,     // 隐藏默认菜单栏（保留系统标题栏，Alt 仍可唤出）
      show: false,               // ready-to-show 后再显示，减少闪白
      backgroundColor: '#1e2330',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    settingsWindow.loadFile(path.join(WEB_ROOT, 'settings.html')).catch((err) => {
      console.error('[main] 加载 web/settings.html 失败：', err && err.message);
      const win = settingsWindow;
      if (win && !win.isDestroyed()) {
        win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildSettingsFallbackHtml()));
      }
    });

    settingsWindow.once('ready-to-show', () => {
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.show();
        settingsWindow.focus();
      }
    });

    // 关闭设置窗口只销毁它自身：主桌宠窗口与后端番茄钟计时继续运行（R1.7 / R2.5）
    settingsWindow.on('closed', () => {
      settingsWindow = null;
    });

    return { ok: true };
  } catch (err) {
    console.error('[main] 创建设置窗口失败：', err && err.message);
    settingsWindow = null;
    return { ok: false, error: '创建设置窗口失败' };
  }
}

/**
 * 关闭设置窗口（不存在时幂等成功）；不影响主桌宠窗口与后端计时。
 * @returns {{ok:boolean, error?:string}}
 */
function closeSettingsWindow() {
  if (!settingsWindow || settingsWindow.isDestroyed()) return { ok: true };
  try {
    settingsWindow.close();
    return { ok: true };
  } catch (err) {
    console.warn('[main] 关闭设置窗口失败：', err && err.message);
    return { ok: false, error: '关闭设置窗口失败' };
  }
}

/**
 * 切换设置窗口（托盘左键使用）：已打开 → 关闭；未打开 → 单例创建并聚焦。
 * 复用 createOrFocusSettingsWindow / closeSettingsWindow，不新增第二套窗口逻辑。
 * @returns {{ok:boolean, error?:string}}
 */
function toggleSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    return closeSettingsWindow();
  }
  return createOrFocusSettingsWindow();
}

// ---------------------------------------------------------------------------
// 聊天输入条窗口（契约 C-CHAT-WINDOW@1：独立、悬浮、单例、可关闭）
// ---------------------------------------------------------------------------
const CHAT_INPUT_WINDOW_WIDTH = 560;
const CHAT_INPUT_WINDOW_HEIGHT = 104;
const CHAT_INPUT_WINDOW_BOTTOM_MARGIN = 24;

/** 聊天输入条窗口单例引用（关闭后置空，便于下次重建） */
let chatInputWindow = null;

/**
 * 输入条兜底提示页（前端产物缺失时保证外壳可独立启动、便于自测）。
 * @returns {string} 内联 HTML
 */
function buildChatInputFallbackHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>MoeDesktopPet · 聊天</title>
<style>
  html, body { margin: 0; height: 100%; background: transparent;
    font-family: "Microsoft YaHei", system-ui, sans-serif; color: #e6e9f0; }
  .wrap { height: 100%; display: flex; align-items: center; justify-content: center;
    text-align: center; padding: 16px; box-sizing: border-box;
    background: rgba(20, 22, 30, 0.94); border-radius: 12px; font-size: 13px; color: #b9c0cf; }
</style>
</head>
<body>
  <div class="wrap">未找到输入条页面：<code>web/chat-input.html</code>，请先产出前端。</div>
</body>
</html>`;
}

/**
 * 创建或聚焦聊天输入条窗口（单例）。C-CHAT-WINDOW@1：
 *   workArea 底部居中 560x104、无边框、透明、置顶、跳过任务栏、不可缩放、无系统阴影。
 * 已存在 → restore/show/focus；不存在 → 按契约属性创建并加载 chat-input.html。
 * 加载失败加载内联兜底页（不抛未捕获异常）。
 * @returns {{ok:boolean, error?:string}}
 */
function openChatInputWindow() {
  if (chatInputWindow && !chatInputWindow.isDestroyed()) {
    try {
      if (chatInputWindow.isMinimized()) chatInputWindow.restore();
      chatInputWindow.show();
      chatInputWindow.focus();
    } catch (err) {
      console.warn('[main] 聚焦聊天输入窗口失败：', err && err.message);
    }
    return { ok: true };
  }

  try {
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
    const posX = Math.round(x + (width - CHAT_INPUT_WINDOW_WIDTH) / 2);
    const posY = Math.round(y + height - CHAT_INPUT_WINDOW_HEIGHT - CHAT_INPUT_WINDOW_BOTTOM_MARGIN);

    chatInputWindow = new BrowserWindow({
      x: posX,
      y: posY,
      width: CHAT_INPUT_WINDOW_WIDTH,
      height: CHAT_INPUT_WINDOW_HEIGHT,
      frame: false,              // 无边框（无系统标题栏）
      transparent: true,         // 透明背景，阴影/圆角由 CSS 绘制
      backgroundColor: '#00000000',
      resizable: false,          // 不可缩放
      hasShadow: false,          // 关闭系统阴影（阴影由 CSS 画）
      alwaysOnTop: true,         // 置顶
      skipTaskbar: true,         // 不在任务栏显示
      fullscreenable: false,
      show: false,               // ready-to-show 后再显示，减少闪白
      title: 'MoeDesktopPet · 聊天',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    // Windows 透明窗口下默认层级置顶不生效，显式指定更高层级（与主窗一致）。
    chatInputWindow.setAlwaysOnTop(true, ALWAYS_ON_TOP_LEVEL);

    chatInputWindow.loadFile(path.join(WEB_ROOT, 'chat-input.html')).catch((err) => {
      console.error('[main] 加载 web/chat-input.html 失败：', err && err.message);
      const win = chatInputWindow;
      if (win && !win.isDestroyed()) {
        win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildChatInputFallbackHtml()));
      }
    });

    chatInputWindow.once('ready-to-show', () => {
      if (chatInputWindow && !chatInputWindow.isDestroyed()) {
        chatInputWindow.show();
        chatInputWindow.focus();
      }
    });

    // 关闭（× / Esc / 系统关闭）只销毁自身：不影响桌宠、设置窗口与进行中的聊天。
    chatInputWindow.on('closed', () => {
      chatInputWindow = null;
    });

    return { ok: true };
  } catch (err) {
    console.error('[main] 创建聊天输入窗口失败：', err && err.message);
    chatInputWindow = null;
    return { ok: false, error: '创建聊天输入窗口失败' };
  }
}

/**
 * 关闭聊天输入条窗口（不存在时幂等成功）。
 * @returns {{ok:boolean, error?:string}}
 */
function closeChatInputWindow() {
  if (!chatInputWindow || chatInputWindow.isDestroyed()) return { ok: true };
  try {
    chatInputWindow.close();
    return { ok: true };
  } catch (err) {
    console.warn('[main] 关闭聊天输入窗口失败：', err && err.message);
    return { ok: false, error: '关闭聊天输入窗口失败' };
  }
}

// ---------------------------------------------------------------------------
// 独立「文字样式」窗口（契约 C-TEXT-STYLE-WINDOW@2：单例、普通窗口、偏好设置形态）
// ---------------------------------------------------------------------------
// 720x600 逻辑像素（左侧 150px 导航 + 右侧内容）、不可缩放、含系统标题栏、非透明、
// 非置顶、居中、单例；只承载气泡样式 / 关于页，不读取 LLM 配置 / Key。
const TEXT_STYLE_WINDOW_WIDTH = 720;
const TEXT_STYLE_WINDOW_HEIGHT = 600;

/** 文字样式窗口单例引用（关闭后置空，便于下次重建） */
let textStyleWindow = null;

/**
 * 文字样式窗兜底提示页（前端产物缺失时保证外壳可独立启动、便于自测）。
 * @returns {string} 内联 HTML
 */
function buildTextStyleFallbackHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>MoeDesktopPet - 文字样式</title>
<style>
  html, body { margin: 0; height: 100%; background: #1e2330;
    font-family: "Microsoft YaHei", system-ui, sans-serif; color: #e6e9f0; }
  .wrap { height: 100%; display: flex; flex-direction: column; align-items: center;
    justify-content: center; text-align: center; padding: 24px; box-sizing: border-box; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  code { background: rgba(255,255,255,0.1); padding: 2px 6px; border-radius: 4px; }
  p { margin: 6px 0; font-size: 13px; line-height: 1.6; color: #b9c0cf; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>文字样式窗口已启动</h1>
    <p>未找到页面：<code>web/text-style.html</code></p>
    <p>请先由 web 前端任务产出页面后重试。</p>
  </div>
</body>
</html>`;
}

/**
 * 创建或聚焦文字样式窗口（单例）。
 *
 * 已存在 → restore/show/focus；不存在 → 按契约属性创建并加载 text-style.html。
 * 加载失败加载内联兜底页（不抛未捕获异常）；关闭只销毁自身。
 * @returns {{ok:boolean, error?:string}}
 */
function openTextStyleWindow() {
  if (textStyleWindow && !textStyleWindow.isDestroyed()) {
    try {
      if (textStyleWindow.isMinimized()) textStyleWindow.restore();
      textStyleWindow.show();
      textStyleWindow.focus();
    } catch (err) {
      console.warn('[main] 聚焦文字样式窗口失败：', err && err.message);
    }
    return { ok: true };
  }

  try {
    textStyleWindow = new BrowserWindow({
      width: TEXT_STYLE_WINDOW_WIDTH,
      height: TEXT_STYLE_WINDOW_HEIGHT,
      frame: true,               // 普通窗口：有系统标题栏
      transparent: false,        // 不透明
      resizable: false,          // 不可缩放
      alwaysOnTop: false,        // 默认非置顶
      skipTaskbar: false,        // 任务栏可见
      center: true,              // 屏幕居中
      autoHideMenuBar: true,     // 隐藏默认菜单栏（保留系统标题栏）
      show: false,               // ready-to-show 后再显示，减少闪白
      title: 'MoeDesktopPet - 文字样式',
      backgroundColor: '#1e2330',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    textStyleWindow.loadFile(path.join(WEB_ROOT, 'text-style.html')).catch((err) => {
      console.error('[main] 加载 web/text-style.html 失败：', err && err.message);
      const win = textStyleWindow;
      if (win && !win.isDestroyed()) {
        win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildTextStyleFallbackHtml()));
      }
    });

    textStyleWindow.once('ready-to-show', () => {
      if (textStyleWindow && !textStyleWindow.isDestroyed()) {
        textStyleWindow.show();
        textStyleWindow.focus();
      }
    });

    // 关闭文字样式窗只销毁自身：不影响设置窗、主窗与输入条。
    textStyleWindow.on('closed', () => {
      textStyleWindow = null;
    });

    return { ok: true };
  } catch (err) {
    console.error('[main] 创建文字样式窗口失败：', err && err.message);
    textStyleWindow = null;
    return { ok: false, error: '创建文字样式窗口失败' };
  }
}

/**
 * 关闭文字样式窗口（不存在时幂等成功）。
 * @returns {{ok:boolean, error?:string}}
 */
function closeTextStyleWindow() {
  if (!textStyleWindow || textStyleWindow.isDestroyed()) return { ok: true };
  try {
    textStyleWindow.close();
    return { ok: true };
  } catch (err) {
    console.warn('[main] 关闭文字样式窗口失败：', err && err.message);
    return { ok: false, error: '关闭文字样式窗口失败' };
  }
}

// ---------------------------------------------------------------------------
// 聊天总线（契约 C-CHAT-BUS@1：输入条 → 主窗口 → 后端 → 输入条/设置页）
// ---------------------------------------------------------------------------
// 事件通道名固定，跨壳一致：pet-chat-input / pet-chat-result / pet-chat-log。
// Key 只在后端（LLM 请求）使用；本层只转发文本与脱敏后的结果，不落盘、不打印正文。
const CHAT_INPUT_CHANNEL = 'pet:chat-input';
const CHAT_RESULT_CHANNEL = 'pet:chat-result';
const CHAT_LOG_CHANNEL = 'pet:chat-log';
const CHAT_INPUT_MAX_CHARS = 4000;   // 入参文本长度上限（Unicode 码点）
const CHAT_LOG_MAX_MESSAGES = 50;    // 转发到设置页的历史最大条数
const CHAT_LOG_MAX_CONTENT_CHARS = 8000;

/**
 * 生成后端缺省 requestId（前端未提供时）。
 * @returns {string}
 */
function generateChatRequestId() {
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 输入条 → 主窗口：校验文本并转发 `pet-chat-input`（IPC `pet:send-chat-input` 实现）。
 *
 * 校验：trim 后为空或超过 4000 个码点 → `{ ok:false, error }`；主窗口不存在 → `{ ok:false, error:'桌宠未就绪' }`。
 * 成功 → `{ ok:true, requestId }`（requestId 透传前端值，缺省由后端生成）。
 * @param {*} text
 * @param {string} [requestId]
 * @returns {{ok:boolean, requestId?:string, error?:string}}
 */
function sendChatInput(text, requestId) {
  const raw = typeof text === 'string' ? text : '';
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '消息为空' };
  if (Array.from(trimmed).length > CHAT_INPUT_MAX_CHARS) return { ok: false, error: '消息过长' };
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '桌宠未就绪' };
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return { ok: false, error: '桌宠未就绪' };
  const rid = typeof requestId === 'string' && requestId ? requestId : generateChatRequestId();
  try {
    contents.send(CHAT_INPUT_CHANNEL, { requestId: rid, text: trimmed });
    return { ok: true, requestId: rid };
  } catch (err) {
    console.warn('[main] 转发聊天输入失败：', err && err.message);
    return { ok: false, error: '桌宠未就绪' };
  }
}

/**
 * 主窗口 → 输入条：转发聊天结果 `pet-chat-result`（IPC `pet:report-chat-result` 实现）。
 * 输入条窗口不存在时静默（不抛错）。
 * @param {*} payload { requestId, ok, content?, error? }
 */
function reportChatResult(payload) {
  if (!chatInputWindow || chatInputWindow.isDestroyed()) return;
  const contents = chatInputWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  const body = payload && typeof payload === 'object' ? payload : {};
  try {
    contents.send(CHAT_RESULT_CHANNEL, body);
  } catch (err) {
    console.warn('[main] 转发聊天结果失败：', err && err.message);
  }
}

/**
 * 主窗口 → 设置页：转发聊天历史 `pet-chat-log`（IPC `pet:report-chat-log` 实现）。
 * 过滤非法 role / content，最多 50 条、每条 content ≤8000 码点；设置窗口不存在时静默。
 * @param {*} messages
 */
function reportChatLog(messages) {
  if (!settingsWindow || settingsWindow.isDestroyed()) return;
  const contents = settingsWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  const list = Array.isArray(messages) ? messages : [];
  const filtered = [];
  for (const m of list) {
    if (filtered.length >= CHAT_LOG_MAX_MESSAGES) break;
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'user' || m.role === 'assistant' ? m.role : null;
    if (!role || typeof m.content !== 'string') continue;
    filtered.push({ role, content: truncateByCodePoints(m.content, CHAT_LOG_MAX_CONTENT_CHARS) });
  }
  try {
    contents.send(CHAT_LOG_CHANNEL, { messages: filtered });
  } catch (err) {
    console.warn('[main] 转发聊天历史失败：', err && err.message);
  }
}

// ---------------------------------------------------------------------------
// 窗口命令总线 + PetState 缓存（契约 C-WINDOW-BUS@1）
// ---------------------------------------------------------------------------
/** 设置窗口 → 主窗口 的命令通道（主进程中转） */
const SETTINGS_CMD_CHANNEL = 'pet:settings-cmd';
/** 主窗口状态快照 → 设置窗口 的推送通道 */
const PET_STATE_CHANGED_CHANNEL = 'pet:state-changed';

/** 最近一次由主窗口上报的 PetState 快照（未上报过为 null） */
let petStateCache = null;

/**
 * 把设置窗口发来的命令中转发给主桌宠窗口（异步 fire-and-forget）。
 *
 * 最终结果由主窗口随后上报的 PetState 快照体现；主窗口不存在 / 已销毁时丢弃命令
 * （设置窗口据 `ready=false` 禁用控制）。
 * @param {string} type 命令类型（见 C-WINDOW-BUS@1 命令枚举）
 * @param {*} payload 命令载荷
 */
function forwardSettingsCommand(type, payload) {
  const commandType = typeof type === 'string' ? type.trim() : '';
  if (!commandType) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  const body = payload && typeof payload === 'object' ? payload : {};
  contents.send(SETTINGS_CMD_CHANNEL, { type: commandType, payload: body });
}

/**
 * 缓存主窗口上报的 PetState 并转发给设置窗口。
 * @param {*} state PetState（根对象；非对象忽略）
 * @returns {boolean} 是否接受该快照
 */
function publishPetState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  petStateCache = state;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    const contents = settingsWindow.webContents;
    if (contents && !contents.isDestroyed()) contents.send(PET_STATE_CHANGED_CHANNEL, state);
  }
  return true;
}

// ---------------------------------------------------------------------------
// 番茄钟计时引擎（契约 C-POMODORO@1 / C-POMODORO-NOTIFY@1）
// ---------------------------------------------------------------------------
// 权威性：计时状态只由主进程持有，跨设置窗口开合存活（R2.5）；
// 单实例：全局唯一引擎 + 单一定时器；重复 start / pause 幂等（R2.6）；
// 墙钟推进：每 250ms 唤醒，按「墙钟差」累计整秒才扣减，避免 1s 定时器漂移。
const POMODORO_TICK_POLL_MS = 250;
/** 番茄钟状态变化事件名（每 tick / 每次命令 / 阶段切换后推送） */
const POMODORO_EVENT_CHANGED = 'pet:pomodoro-changed';
/** 番茄钟阶段完成事件名（倒计时归零时推送） */
const POMODORO_EVENT_COMPLETE = 'pet:pomodoro-complete';

/** 引擎运行态（仅主进程内存；重启回到 idle，不落盘） */
let pomodoroState = null;
/** 单一定时器句柄 */
let pomodoroTimer = null;

/**
 * 创建番茄钟运行态（非法时长回退默认）。
 * @param {number} workMinutes
 * @param {number} breakMinutes
 * @returns {{phase:string,running:boolean,remainingSec:number,workMinutes:number,breakMinutes:number,lastTick:number}}
 */
function createPomodoroState(workMinutes, breakMinutes) {
  const work = isIntegerInRange(workMinutes, 1, 180) ? workMinutes : DEFAULT_WORK_MINUTES;
  const brk = isIntegerInRange(breakMinutes, 1, 60) ? breakMinutes : DEFAULT_BREAK_MINUTES;
  return {
    phase: 'idle',
    running: false,
    remainingSec: work * 60,
    workMinutes: work,
    breakMinutes: brk,
    lastTick: Date.now() // 墙钟基准（暂停期间也推进，恢复时不会误扣）
  };
}

/**
 * 当前运行态快照（只读拷贝，不含内部 lastTick）。
 * @returns {{phase:string,running:boolean,remainingSec:number,workMinutes:number,breakMinutes:number}}
 */
function pomodoroSnapshot() {
  if (!pomodoroState) {
    return {
      phase: 'idle',
      running: false,
      remainingSec: DEFAULT_WORK_MINUTES * 60,
      workMinutes: DEFAULT_WORK_MINUTES,
      breakMinutes: DEFAULT_BREAK_MINUTES
    };
  }
  return {
    phase: pomodoroState.phase,
    running: pomodoroState.running,
    remainingSec: pomodoroState.remainingSec,
    workMinutes: pomodoroState.workMinutes,
    breakMinutes: pomodoroState.breakMinutes
  };
}

/**
 * 向全部窗口广播事件（无窗口 / 已销毁时静默忽略）。
 * @param {string} channel
 * @param {*} payload
 */
function broadcastToWindows(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed()) continue;
    const contents = win.webContents;
    if (contents && !contents.isDestroyed()) contents.send(channel, payload);
  }
}

/**
 * 到点系统通知（窗口关闭时仍生效）；权限被拒 / 不可用时仅记录并降级（R4.3）。
 * @param {string} finishedPhase 'work' | 'break'
 */
function showPomodoroNotification(finishedPhase) {
  try {
    if (!Notification.isSupported()) {
      console.warn('[main] 当前系统不支持通知（已降级，不影响计时）');
      return;
    }
    const body = finishedPhase === 'work'
      ? `专注完成，休息一下吧（${pomodoroSnapshot().breakMinutes} 分钟）`
      : '休息结束，开始下一轮专注吧';
    new Notification({ title: '番茄钟', body }).show();
  } catch (err) {
    console.warn('[main] 番茄钟通知发送失败（已降级）：', err && err.message);
  }
}

/**
 * 定时器推进：按墙钟差累计整秒扣减；归零时切阶段（不自动开始下一阶段，Q2）、
 * 推送 `pomodoro-complete` + 系统通知，随后推送 `pomodoro-changed`。
 */
function pomodoroTick() {
  if (!pomodoroState) return;

  const now = Date.now();
  const elapsedSec = Math.floor((now - pomodoroState.lastTick) / 1000);
  if (elapsedSec <= 0) return;
  pomodoroState.lastTick += elapsedSec * 1000;

  // 暂停 / idle：只推进墙钟基准，不扣减、不发事件
  if (!pomodoroState.running) return;

  let complete = null;
  if (pomodoroState.remainingSec > elapsedSec) {
    pomodoroState.remainingSec -= elapsedSec;
  } else {
    const finishedPhase = pomodoroState.phase;
    const nextPhase = finishedPhase === 'work' ? 'break' : 'work';
    const remainingSec = nextPhase === 'break'
      ? pomodoroState.breakMinutes * 60
      : pomodoroState.workMinutes * 60;
    pomodoroState.phase = nextPhase;
    pomodoroState.remainingSec = remainingSec;
    pomodoroState.running = false;
    complete = { finishedPhase, nextPhase, remainingSec };
  }

  const snapshot = pomodoroSnapshot();
  if (complete) {
    // 先推完成事件（前端据此播提醒音），再弹系统通知，最后同步状态
    broadcastToWindows(POMODORO_EVENT_COMPLETE, complete);
    showPomodoroNotification(complete.finishedPhase);
  }
  broadcastToWindows(POMODORO_EVENT_CHANGED, snapshot);
}

/** 启动后端 tick（应用启动时调用一次；生命周期独立于任何窗口） */
function startPomodoroTicker() {
  if (pomodoroTimer) return;
  pomodoroTimer = setInterval(pomodoroTick, POMODORO_TICK_POLL_MS);
}

/** 初始化番茄钟引擎（时长取自 config.json.pomodoro） */
function initPomodoroEngine() {
  const config = readPomodoroSection();
  pomodoroState = createPomodoroState(config.workMinutes, config.breakMinutes);
  pomodoroState.lastTick = Date.now();
  startPomodoroTicker();
}

/**
 * 开始 / 继续倒计时；返回新状态（idle → work；暂停 → 继续；运行中幂等）。
 * @returns {object} PomodoroState
 */
function pomodoroStart() {
  if (pomodoroState) {
    if (pomodoroState.phase === 'idle') {
      pomodoroState.phase = 'work';
      pomodoroState.remainingSec = pomodoroState.workMinutes * 60;
      pomodoroState.running = true;
    } else if (pomodoroState.remainingSec <= 0) {
      // 防御：阶段剩余为 0 时按该阶段初始时长重新开始
      pomodoroState.remainingSec = pomodoroState.phase === 'break'
        ? pomodoroState.breakMinutes * 60
        : pomodoroState.workMinutes * 60;
      pomodoroState.running = true;
    } else {
      pomodoroState.running = true;
    }
    // 命令即基准点：避免最后一次 tick 的残余时间被立即计入
    pomodoroState.lastTick = Date.now();
  }
  const snapshot = pomodoroSnapshot();
  broadcastToWindows(POMODORO_EVENT_CHANGED, snapshot);
  return snapshot;
}

/**
 * 暂停倒计时（其它状态幂等）；返回新状态。
 * @returns {object} PomodoroState
 */
function pomodoroPause() {
  if (pomodoroState) {
    pomodoroState.running = false;
    pomodoroState.lastTick = Date.now(); // 重置基准，避免暂停时长被计入
  }
  const snapshot = pomodoroSnapshot();
  broadcastToWindows(POMODORO_EVENT_CHANGED, snapshot);
  return snapshot;
}

/**
 * 重置：回到 `idle`，停止计时，剩余时间回到工作时长；返回新状态。
 * @returns {object} PomodoroState
 */
function pomodoroReset() {
  if (pomodoroState) {
    pomodoroState.phase = 'idle';
    pomodoroState.running = false;
    pomodoroState.remainingSec = pomodoroState.workMinutes * 60;
    pomodoroState.lastTick = Date.now();
  }
  const snapshot = pomodoroSnapshot();
  broadcastToWindows(POMODORO_EVENT_CHANGED, snapshot);
  return snapshot;
}

/**
 * 校验并持久化番茄钟时长（R2.1 / C-POMODORO@1）。
 *
 * 校验：work ∈ [1,180]、break ∈ [1,60] 的整数，越界直接拒绝（返回 false，不改变运行态）。
 * 保存成功后更新引擎；若当前为 idle（或剩余为 0），同步刷新剩余秒数为工作时长。
 * @param {*} cfg `{ workMinutes, breakMinutes }`
 * @returns {boolean} 是否保存成功
 */
function applyPomodoroConfig(cfg) {
  const input = cfg && typeof cfg === 'object' ? cfg : {};
  const workMinutes = Number(input.workMinutes);
  const breakMinutes = Number(input.breakMinutes);
  if (!isIntegerInRange(workMinutes, 1, 180) || !isIntegerInRange(breakMinutes, 1, 60)) {
    return false;
  }
  if (!writePomodoroSection(workMinutes, breakMinutes)) return false;

  if (pomodoroState) {
    pomodoroState.workMinutes = workMinutes;
    pomodoroState.breakMinutes = breakMinutes;
    if (pomodoroState.phase === 'idle' || pomodoroState.remainingSec <= 0) {
      pomodoroState.phase = 'idle';
      pomodoroState.running = false;
      pomodoroState.remainingSec = workMinutes * 60;
    }
    broadcastToWindows(POMODORO_EVENT_CHANGED, pomodoroSnapshot());
  }
  return true;
}

// ---------------------------------------------------------------------------
// 大模型（OpenAI 兼容）配置与聊天代理（契约 C-LLM@1）
// ---------------------------------------------------------------------------
// 安全约束（R3.2 / R3.3 / R3.5 / R3.6 / R3.7）：
//   * apiKey 只持久化在 config.json.llm；对外只返回掩码，绝不返回明文；
//   * 仅主进程发起网络请求（渲染层不直连，规避 CORS，key 不进渲染网络层）；
//   * 日志 / 错误文本一律不含 key 或 Authorization。
const LLM_REQUEST_TIMEOUT_MS = 60000;
const LLM_ERROR_DETAIL_MAX_CHARS = 200;

/**
 * 掩码规则（C-LLM@1）：长度 > 8 → `前4 + "****" + 后4`；
 * 非空但 ≤ 8 → `"****"`；空 → `""`。按字符（码点）计长，避免截断代理对。
 * @param {*} apiKey
 * @returns {string}
 */
function maskApiKey(apiKey) {
  const chars = Array.from(typeof apiKey === 'string' ? apiKey : '');
  if (chars.length === 0) return '';
  // 短 key 不泄露长度：统一 8 个星号
  if (chars.length <= 8) return '********';
  return `${chars.slice(0, 4).join('')}********${chars.slice(-4).join('')}`;
}

/**
 * 是否为合法的 `http(s)://` 绝对 URL（非空且带主机部分）。
 * @param {*} raw
 * @returns {boolean}
 */
function isHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('https://')) return trimmed.length > 'https://'.length;
  if (lower.startsWith('http://')) return trimmed.length > 'http://'.length;
  return false;
}

/**
 * 拼接 OpenAI 兼容聊天端点：`{baseUrl}/chat/completions`（去掉 baseUrl 尾部斜杠）。
 * @param {*} baseUrl
 * @returns {string}
 */
function buildChatEndpoint(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl : '';
  return `${raw.trim().replace(/\/+$/, '')}/chat/completions`;
}

/**
 * 按字符数截断文本（避免超长响应撑爆 UI）。
 * @param {*} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateChars(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : String(text == null ? '' : text));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars).join('')}…`;
}

/**
 * 错误正文脱敏：剔除可能出现的密钥与授权头字样，压缩空白并截断（R3.6）。
 * @param {*} raw 原始错误 / 响应正文
 * @param {string} apiKey 当前 key（用于按字面量替换）
 * @returns {string} 可安全展示给前端的文本
 */
function sanitizeErrorDetail(raw, apiKey) {
  let text = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  const key = typeof apiKey === 'string' ? apiKey : '';
  if (key) text = text.split(key).join('***');
  text = text.split('Authorization').join('***').split('Bearer').join('***');
  const compact = text.split(/\s+/).filter(Boolean).join(' ');
  return truncateChars(compact, LLM_ERROR_DETAIL_MAX_CHARS);
}

/**
 * 读取 LLM 配置视图（**永不返回明文 key**，R3.3）。
 * @returns {{baseUrl:string, model:string, hasKey:boolean, apiKeyMasked:string}}
 */
function getLlmConfigView() {
  const config = readLlmSection();
  return {
    baseUrl: config.baseUrl,
    model: config.model,
    hasKey: config.apiKey.length > 0,
    apiKeyMasked: maskApiKey(config.apiKey)
  };
}

/**
 * 显式读取明文 API Key（仅供设置页「小眼睛」回显）。
 *
 * 与 `getLlmConfigView`（永远只给掩码）不同：只有前端显式调用才返回明文；
 * 不写日志、不缓存、不回传给别的窗口。
 * @returns {string}
 */
function getLlmApiKeyPlain() {
  const config = readLlmSection();
  return typeof config.apiKey === 'string' ? config.apiKey : '';
}

/**
 * 局部更新并持久化 LLM 配置（C-LLM@1）。
 *
 * 语义：`apiKey` 省略 = 保持原值；`apiKey === ""` = 清除；非空 = 更新。
 * `baseUrl` 非空时须为 `http(s)://`，否则返回 false 且不落盘。
 * 安全：不打印 patch（可能含 key）。
 * @param {*} patch `{ baseUrl?, apiKey?, model? }`
 * @returns {boolean} 是否保存成功
 */
function applyLlmConfig(patch) {
  const input = patch && typeof patch === 'object' ? patch : {};
  const config = readLlmSection();

  if (typeof input.baseUrl === 'string') {
    const trimmed = input.baseUrl.trim();
    if (trimmed && !isHttpUrl(trimmed)) return false; // 非法 Base URL：拒绝保存
    config.baseUrl = trimmed;
  }
  // key 原样保存（不 trim，避免篡改用户输入）；'' 表示清除
  if (typeof input.apiKey === 'string') config.apiKey = input.apiKey;
  if (typeof input.model === 'string') config.model = input.model.trim();

  return writeLlmSection(config);
}

/**
 * 发起 OpenAI 兼容对话（`stream=false`，仅主进程外发，R3.5）。
 *
 * 未配置（baseUrl / model / apiKey 任一为空）→ 直接返回，不发起网络请求（R3.7）。
 * 超时 60s；错误信息脱敏截断；日志不打印 messages / key（R3.6）。
 * @param {*} messages `Array<{role:'system'|'user'|'assistant', content:string}>`
 * @returns {Promise<{ok:boolean, content?:string, error?:string}>}
 */
async function handleLlmChat(messages) {
  const config = readLlmSection();
  if (!config.baseUrl.trim() || !config.model.trim() || !config.apiKey) {
    return { ok: false, error: '未配置大模型' };
  }

  const list = Array.isArray(messages) ? messages : [];
  const safeMessages = list
    .filter((m) => m && typeof m === 'object' && typeof m.content === 'string' && m.content.length > 0)
    .map((m) => ({
      role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
      content: m.content
    }));
  if (safeMessages.length === 0) return { ok: false, error: '消息为空' };

  if (typeof fetch !== 'function') {
    return { ok: false, error: '请求失败：当前运行时不支持网络请求' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LLM_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(buildChatEndpoint(config.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({ model: config.model, messages: safeMessages, stream: false }),
      signal: controller.signal
    });

    let text = '';
    try {
      text = await response.text();
    } catch (_err) {
      return { ok: false, error: '请求失败：读取响应失败' };
    }

    if (!response.ok) {
      const detail = sanitizeErrorDetail(text, config.apiKey);
      return {
        ok: false,
        error: detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`
      };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_err) {
      return { ok: false, error: '响应解析失败：非 JSON' };
    }
    const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    const content = choice && choice.message && typeof choice.message.content === 'string'
      ? choice.message.content
      : '';
    if (!content) return { ok: false, error: '模型返回空内容' };
    return { ok: true, content };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, error: '请求失败：超时（60 秒）' };
    }
    const reason = sanitizeErrorDetail(err && err.message, config.apiKey);
    return { ok: false, error: `请求失败：${reason || '网络异常'}` };
  } finally {
    clearTimeout(timeoutId);
  }
}

/** 流式聊天整体超时（毫秒）：与 Tauri 壳 180s 对齐 */
const LLM_STREAM_TIMEOUT_MS = 180000;
/** 流式累计内容上限（字符）：防止模型异常输出撑爆前端气泡 */
const LLM_STREAM_MAX_CHARS = 60000;

/**
 * 流式发起 OpenAI 兼容对话（`stream=true`，C-LLM-STREAM@1）。
 *
 * 分片经 `pet:chat-stream` 推回发起窗口：`{requestId, delta}`；
 * 终态 `{requestId, done:true, ok:true, content}` 或 `{..., ok:false, error}`。
 * 窗口关闭 / 推送失败一律静默；错误文本脱敏截断，日志不含 messages / key。
 *
 * @param {Electron.IpcMainInvokeEvent} event 发起方（用于回推分片）
 * @param {*} messages `Array<{role:'system'|'user'|'assistant', content:string}>`
 * @param {*} requestId 前端生成的请求 id（用于过滤分片归属）
 * @returns {Promise<void>}
 */
async function handleLlmChatStream(event, messages, requestId) {
  const id = typeof requestId === 'string' && requestId ? requestId : 'stream-unknown';
  /** 向发起窗口推送一条流式事件（窗口已销毁则静默） */
  const send = (payload) => {
    try {
      if (event && event.sender && !event.sender.isDestroyed()) {
        event.sender.send('pet:chat-stream', Object.assign({ requestId: id }, payload));
      }
    } catch (_err) {
      // 窗口已关闭：静默
    }
  };

  const config = readLlmSection();
  if (!config.baseUrl.trim() || !config.model.trim() || !config.apiKey) {
    send({ done: true, ok: false, error: '未配置大模型' });
    return;
  }

  const list = Array.isArray(messages) ? messages : [];
  const safeMessages = list
    .filter((m) => m && typeof m === 'object' && typeof m.content === 'string' && m.content.length > 0)
    .map((m) => ({
      role: m.role === 'system' || m.role === 'assistant' ? m.role : 'user',
      content: m.content
    }));
  if (safeMessages.length === 0) {
    send({ done: true, ok: false, error: '消息为空' });
    return;
  }
  if (typeof fetch !== 'function') {
    send({ done: true, ok: false, error: '请求失败：当前运行时不支持网络请求' });
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LLM_STREAM_TIMEOUT_MS);
  let full = '';
  try {
    const response = await fetch(buildChatEndpoint(config.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({ model: config.model, messages: safeMessages, stream: true }),
      signal: controller.signal
    });

    if (!response.ok) {
      let text = '';
      try {
        text = await response.text();
      } catch (_err) { /* 忽略：按状态码提示 */ }
      const detail = sanitizeErrorDetail(text, config.apiKey);
      send({
        done: true,
        ok: false,
        error: detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`
      });
      return;
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      send({ done: true, ok: false, error: '请求失败：当前运行时不支持流式响应' });
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') {
          finished = true;
          break;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch (_err) {
          continue;
        }
        const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null;
        const delta = choice && choice.delta && typeof choice.delta.content === 'string'
          ? choice.delta.content
          : '';
        if (!delta || full.length >= LLM_STREAM_MAX_CHARS) continue;
        full += delta;
        send({ delta });
      }
    }

    if (!full.trim()) {
      send({ done: true, ok: false, error: '模型返回空内容' });
    } else {
      send({ done: true, ok: true, content: full });
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      send({ done: true, ok: false, error: '请求失败：超时（180 秒）' });
      return;
    }
    const reason = sanitizeErrorDetail(err && err.message, config.apiKey);
    send({ done: true, ok: false, error: `请求失败：${reason || '网络异常'}` });
  } finally {
    clearTimeout(timeoutId);
  }
}

/** 开机自启注册表值名（与 Tauri 壳同名，便于互相识别同一登录项） */
const AUTOSTART_ITEM_NAME = 'MoeDesktopPet';

/**
 * 读取开机自启状态（C-AUTOSTART@1）。
 * @returns {boolean} 失败 / 不支持 → false
 */
function getAutostartState() {
  try {
    const info = app.getLoginItemSettings({ path: process.execPath, name: AUTOSTART_ITEM_NAME });
    return !!(info && info.openAtLogin === true);
  } catch (_err) {
    return false;
  }
}

/**
 * 设置开机自启（C-AUTOSTART@1）：写入后回读校验，保证返回的是真实状态。
 * @param {boolean} enabled
 * @returns {boolean} 是否成功
 */
function setAutostartState(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled === true,
      path: process.execPath,
      name: AUTOSTART_ITEM_NAME,
      args: []
    });
    return getAutostartState() === (enabled === true);
  } catch (err) {
    console.warn('[main] 设置开机自启失败：', err && err.message);
    return false;
  }
}

/**
 * 追加一条前端异常日志（C-FRONTEND-LOG@1）：logs/frontend.log，>1MB 轮转。
 * @param {*} payload `{ message, stack?, source? }`
 * @returns {boolean} 是否写入成功
 */
function appendFrontendLog(payload) {
  try {
    const input = payload && typeof payload === 'object' ? payload : {};
    const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
    const message = clip(input.message, 2000);
    if (!message) return false;
    const dir = app.getPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'frontend.log');
    try {
      if (fs.statSync(file).size > 1048576) fs.renameSync(file, path.join(dir, 'frontend.log.1'));
    } catch (_err) { /* 文件不存在 / 轮转失败：继续追加 */ }
    const line = `[${Date.now()}] source=${clip(input.source, 64) || '-'} msg=${message}\nstack=${clip(input.stack, 4000)}\n`;
    fs.appendFileSync(file, line, 'utf8');
    return true;
  } catch (err) {
    console.warn('[main] 写入前端日志失败：', err && err.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 大模型列模型（契约 C-LLM@2.2 / C-LLM@2.4）
// ---------------------------------------------------------------------------
// 仅主进程发起 GET `{baseUrl}/models`；Key 只从 config.llm.apiKey 读取并置于
// `Authorization: Bearer <key>` 头，绝不返回给渲染层，也不写入日志。
// 错误文本统一经 sanitizeErrorDetail 脱敏（剔除 key 字面量 / Authorization / Bearer）并截断。
const LLM_MODELS_REQUEST_TIMEOUT_MS = 30000;

/**
 * 解析 OpenAI 兼容 `/models` 响应体为模型 id 列表（C-LLM@2.4）。
 *
 * 规则：优先 `data[]`，否则回退 `models[]`；元素为字符串直接取，为对象取字符串 `id`；
 * 非字符串 / 空串元素忽略（保持原始顺序，不在此处去重，去重由 bridge 门面负责）。
 * @param {*} parsed JSON.parse 的结果
 * @returns {string[]|null} 模型 id 数组；`data` 与 `models` 均不存在或 JSON 非对象 → null（响应缺少模型列表）
 */
function parseModelsFromResponse(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  let list = null;
  if (Array.isArray(parsed.data)) list = parsed.data;
  else if (Array.isArray(parsed.models)) list = parsed.models;
  if (!list) return null;

  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (item) out.push(item);
    } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) {
      out.push(item.id);
    }
  }
  return out;
}

/**
 * 拼接模型列表端点：`{baseUrl 去尾部斜杠}/models`（C-LLM@2.4）。
 * @param {*} baseUrl
 * @returns {string}
 */
function buildModelsEndpoint(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl : '';
  return `${raw.trim().replace(/\/+$/, '')}/models`;
}

/**
 * 获取 OpenAI 兼容模型列表（IPC `pet:list-llm-models` 的实现，C-LLM@2.4）。
 *
 * 语义：
 *   - baseUrl：入参（去空白后非空）优先，否则回退 config.llm.baseUrl；两者皆空 → 未配置 Base URL；
 *     非空但非 `http(s)://` → 对应错误；
 *   - Key 为空 → 不发起请求，提示先填写并保存；
 *   - GET `{baseUrl}/models`，`Authorization: Bearer <key>`，`Accept: application/json`，超时 30s；
 *   - 成功解析 `data[]` / `models[]`；空列表 → `{ ok:true, models:[] }`；
 *   - HTTP / 网络 / 解析错误 → 脱敏文本（不含 Key / Authorization），日志不含密钥。
 * @param {*} baseUrl 可选覆盖（用户刚修改但尚未保存的 Base URL）
 * @returns {Promise<{ok:true, models:string[]}|{ok:false, error:string}>}
 */
async function handleListLlmModels(baseUrl) {
  const config = readLlmSection();
  const override = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const effectiveBase = override || config.baseUrl.trim();

  if (!effectiveBase) {
    return { ok: false, error: '未配置 Base URL' };
  }
  if (!isHttpUrl(effectiveBase)) {
    return { ok: false, error: 'Base URL 需以 http:// 或 https:// 开头' };
  }
  if (!config.apiKey) {
    return { ok: false, error: '未配置 API Key，请先填写并保存' };
  }
  if (typeof fetch !== 'function') {
    return { ok: false, error: '请求失败：当前运行时不支持网络请求' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LLM_MODELS_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(buildModelsEndpoint(effectiveBase), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    let text = '';
    try {
      text = await response.text();
    } catch (_err) {
      return { ok: false, error: '请求失败：读取响应失败' };
    }

    if (!response.ok) {
      const detail = sanitizeErrorDetail(text, config.apiKey);
      return {
        ok: false,
        error: detail ? `HTTP ${response.status}：${detail}` : `HTTP ${response.status}`
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_err) {
      return { ok: false, error: '响应解析失败：非 JSON' };
    }

    const models = parseModelsFromResponse(parsed);
    if (models === null) return { ok: false, error: '响应缺少模型列表' };
    return { ok: true, models };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, error: '请求失败：超时（30 秒）' };
    }
    const reason = sanitizeErrorDetail(err && err.message, config.apiKey);
    return { ok: false, error: `请求失败：${reason || '网络异常'}` };
  } finally {
    clearTimeout(timeoutId);
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function registerIpc() {
  // 鼠标交互开关：interactive=true 关闭穿透，false 恢复整窗穿透
  ipcMain.on('pet:set-interactive', (_event, interactive) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setIgnoreMouseEvents(!interactive, { forward: true });
  });

  // 置顶开关
  ipcMain.on('pet:set-always-on-top', (_event, flag) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setAlwaysOnTop(!!flag, ALWAYS_ON_TOP_LEVEL);
    updateTrayMenu();
    // 回推给渲染进程，便于前端同步 UI 状态
    if (!mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('pet:always-on-top-changed', !!flag);
    }
  });

  // 移动窗口：优先绝对坐标 (x, y)，否则按 (dx, dy) 相对偏移。
  // 注意：窗口现已铺满主显示器工作区，前端只应移动「人物 / 面板」而非整窗，
  // 故本能力予以保留以兼容旧版前端，但正常情况下不应被调用。
  ipcMain.on('pet:move-window', (_event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { dx, dy, x, y } = payload || {};
    if (typeof x === 'number' && typeof y === 'number') {
      mainWindow.setPosition(Math.round(x), Math.round(y));
    } else {
      const [currentX, currentY] = mainWindow.getPosition();
      mainWindow.setPosition(
        Math.round(currentX + (Number(dx) || 0)),
        Math.round(currentY + (Number(dy) || 0))
      );
    }
  });

  // 显示 / 隐藏
  ipcMain.on('pet:set-visible', (_event, visible) => setWindowVisible(!!visible));
  ipcMain.on('pet:toggle-visible', () => toggleWindowVisible());

  // 开机自启（可选能力，默认不开启）
  ipcMain.on('pet:set-auto-launch', (_event, enabled) => {
    try {
      app.setLoginItemSettings({ openAtLogin: !!enabled });
    } catch (err) {
      console.error('[main] 设置开机自启失败：', err && err.message);
    }
  });

  // 退出
  ipcMain.on('pet:quit', () => quitApp());

  // —— 模型相关（invoke / handle，返回结构化结果对象）——

  // 导入模型：弹出文件选择器 → 复制模型目录 → 登记清单 → 返回 { ok, model }
  ipcMain.handle('pet:import-model', (event) => handleImportModel(event));

  // 删除模型：删除白名单内的模型目录并从清单移除；返回布尔（幂等，不存在 / 不允许 / 失败均为 false）
  ipcMain.handle('pet:delete-model', (event, idOrPath) => handleDeleteModel(event, idOrPath));

  // 读取模型清单：返回 { ok, models }
  ipcMain.handle('pet:get-model-list', () => {
    try {
      return { ok: true, models: readModelsManifest().models };
    } catch (err) {
      console.error('[main] 读取模型清单失败：', err);
      return { ok: false, models: [], error: String((err && err.message) || err) };
    }
  });

  // 模型存放目录：返回 { ok, dir }（可选能力，便于前端向用户提示位置）
  ipcMain.handle('pet:get-models-dir', () => {
    try {
      fs.mkdirSync(MODELS_DIR, { recursive: true });
      return { ok: true, dir: MODELS_DIR };
    } catch (err) {
      console.error('[main] 获取模型目录失败：', err);
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // —— 外部模型地址（可多个，与内置 models/ 并存，持久化于 userData/config.json）——
  // 选择：弹目录选择器 → 追加到列表并持久化；取消 → { ok:false, canceled:true }
  ipcMain.handle('pet:pick-external-models-dir', (event) => handlePickExternalModelsDir(event));
  // 读取全部地址（数组）
  ipcMain.handle('pet:get-external-models-dirs', () => ({ ok: true, dirs: EXTERNAL_MODELS.slice() }));
  // 读取第一个地址的 path（兼容旧接口；未设置时为 null）
  ipcMain.handle('pet:get-external-models-dir', () => ({
    ok: true,
    dir: EXTERNAL_MODELS.length ? EXTERNAL_MODELS[0].path : null
  }));
  // 删除指定地址（入参 `{ id }` 或 `{ path }`，任选其一）
  ipcMain.handle('pet:remove-external-models-dir', (_event, arg) => {
    removeExternalRoot(arg);
    return { ok: true, dirs: EXTERNAL_MODELS.slice() };
  });
  // 清空全部地址
  ipcMain.handle('pet:clear-external-models-dirs', () => {
    clearExternalRoots();
    return { ok: true, dirs: [] };
  });
  // 兼容旧接口：清空全部地址
  ipcMain.handle('pet:clear-external-models-dir', () => {
    clearExternalRoots();
    return { ok: true };
  });

  // —— 模型存放目录（importRoot；持久化于 userData/config.json）——

  // 读取当前值（未设置时为 null；读取失败降级为 { ok:false, error }）
  ipcMain.handle('pet:get-import-root', () => {
    try {
      return { ok: true, dir: typeof IMPORT_ROOT === 'string' && IMPORT_ROOT ? IMPORT_ROOT : null };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 选择：弹目录选择器 → 持久化；取消 → { ok:true, dir:当前值, canceled:true }
  ipcMain.handle('pet:pick-import-root', (event) => handlePickImportRoot(event));

  // 恢复默认：IMPORT_ROOT = null（幂等）→ { ok:true, dir:null }
  ipcMain.handle('pet:clear-import-root', () => {
    const prev = IMPORT_ROOT;
    try {
      IMPORT_ROOT = null;
      if (!saveConfig()) {
        IMPORT_ROOT = prev; // 写盘失败 → 回滚内存态，避免显示与实际不一致
        return { ok: false, error: '保存配置失败（无法写入 config.json）' };
      }
      return { ok: true, dir: null };
    } catch (err) {
      IMPORT_ROOT = prev;
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 扫描模型目录资源：渲染进程在 file:// 下无法枚举目录，改由主进程读取磁盘后回传清单。
  // 入参为模型入口的 URL 或相对 web/ 的路径（如 models/xxx/yyy.model3.json / file:///...）
  // 返回 { ok, motions, expressions, poses, modelDirRel }；失败 { ok:false, error }。
  ipcMain.handle('pet:scan-model-resources', (_event, modelUrlOrPath) =>
    handleScanModelResources(modelUrlOrPath)
  );

  // —— 独立设置窗口（C-SETTINGS-WINDOW-SHELL@1）——
  // 不存在则创建、存在则 show()+focus()（单例）；返回结构化结果供 preload 抹平为布尔值
  ipcMain.handle('pet:open-settings', () => createOrFocusSettingsWindow());
  ipcMain.handle('pet:close-settings', () => closeSettingsWindow());

  // —— 窗口命令总线（C-WINDOW-BUS@1）——
  // 设置窗口 → 主窗口：主进程中转（fire-and-forget，结果由 PetState 快照体现）
  ipcMain.handle('pet:settings-command', (_event, message) => {
    const msg = message && typeof message === 'object' ? message : {};
    forwardSettingsCommand(msg.type, msg.payload);
    return { ok: true };
  });
  // 主窗口 → 后端：缓存 PetState 并推送给设置窗口
  ipcMain.on('pet:report-state', (_event, state) => {
    publishPetState(state);
  });
  // 设置窗口读取快照（未上报过 → null）
  ipcMain.handle('pet:get-state', () =>
    petStateCache && typeof petStateCache === 'object' ? petStateCache : null
  );

  // —— 番茄钟（C-POMODORO@1 / C-POMODORO-NOTIFY@1）——
  ipcMain.handle('pet:get-pomodoro-state', () => pomodoroSnapshot());
  ipcMain.handle('pet:get-pomodoro-config', () => readPomodoroSection());
  ipcMain.handle('pet:set-pomodoro-config', (_event, cfg) => applyPomodoroConfig(cfg));
  ipcMain.handle('pet:pomodoro-start', () => pomodoroStart());
  ipcMain.handle('pet:pomodoro-pause', () => pomodoroPause());
  ipcMain.handle('pet:pomodoro-reset', () => pomodoroReset());

  // —— 大模型（C-LLM@1；密钥只在主进程内使用，对外仅掩码）——
  ipcMain.handle('pet:get-llm-config', () => getLlmConfigView());
  // 显式明文回读（仅供设置页「小眼睛」；主进程不记录日志）
  ipcMain.handle('pet:get-llm-api-key', () => getLlmApiKeyPlain());
  ipcMain.handle('pet:set-llm-config', (_event, patch) => applyLlmConfig(patch));
  ipcMain.handle('pet:llm-chat', (_event, messages) => handleLlmChat(messages));
  // 流式聊天（C-LLM-STREAM@1）：分片经 'pet:chat-stream' 推回发起窗口
  ipcMain.handle('pet:llm-chat-stream', (event, messages, requestId) =>
    handleLlmChatStream(event, messages, requestId));

  // —— 大模型列模型（C-LLM@2.2）：Key 只在主进程使用，返回/日志不含密钥 ——
  ipcMain.handle('pet:list-llm-models', (_event, baseUrl) => handleListLlmModels(baseUrl));

  // —— 主题（C-THEME@1.2）：读取缺失/非法回退 dark；写入仅白名单且 RMW 保留其它键 ——
  ipcMain.handle('pet:get-theme', () => readTheme());
  ipcMain.handle('pet:set-theme', (_event, theme) => applyTheme(theme));

  // —— 角色设定 / 气泡样式（C-CHAT-PREFS@2）：读取永远归一化，写入严格 RMW ——
  ipcMain.handle('pet:get-chat-prefs', () => getChatPrefsView());
  ipcMain.handle('pet:set-chat-prefs', (_event, patch) => applyChatPrefs(patch));

  // —— UI 偏好（C-UI-PREFS@2 + showSettingsFab）：读取永远归一化，写入非法 → false（严格 RMW）——
  ipcMain.handle('pet:get-ui-prefs', () => getUiPrefsView());
  ipcMain.handle('pet:set-ui-prefs', (_event, patch) => applyUiPrefs(patch));

  // —— AI 记忆（C-MEMORY@1）：userData/memory.json 原子写；损坏文件拒绝写 ——
  ipcMain.handle('pet:get-memory-state', () => getMemoryStateView());
  ipcMain.handle('pet:set-memory-settings', (_event, patch) => setMemorySettings(patch));
  ipcMain.handle('pet:append-memory-items', (_event, items) => appendMemoryItems(items));
  ipcMain.handle('pet:delete-memory-item', (_event, id) => deleteMemoryItem(id));
  ipcMain.handle('pet:clear-memory-history', () => clearMemoryHistory());
  ipcMain.handle('pet:set-memory-summary', (_event, summary) => setMemorySummary(summary));
  ipcMain.handle('pet:clear-all-memory', () => clearAllMemory());

  // —— 检查更新（C-UPDATE-CHECK@1）：仅提示；8s 超时；错误脱敏；不下载 ——
  ipcMain.handle('pet:check-latest-release', () => checkLatestRelease());

  // —— 系统浏览器打开白名单外链（C-EXTERNAL-LINK@1）——
  ipcMain.handle('pet:open-external-url', (_event, url) => openExternalUrl(url));

  // —— 真实应用版本（C-APP-INFO@1）——
  ipcMain.handle('pet:get-app-version', () => getAppVersion());

  // —— 系统字体枚举（C-FONT-LIST@1）：进程内缓存 + 失败内置降级 ——
  ipcMain.handle('pet:list-system-fonts', () => listSystemFonts());

  // —— 聊天记录导出（C-CHAT-EXPORT@1）：保存对话框 + UTF-8 写文件 ——
  ipcMain.handle('pet:save-chat-export', (event, payload) => saveChatExport(event, payload));

  // —— 文字样式窗口（C-TEXT-STYLE-WINDOW@1）：单例打开 / 幂等关闭 ——
  ipcMain.handle('pet:open-text-style', () => openTextStyleWindow());
  ipcMain.handle('pet:close-text-style', () => closeTextStyleWindow());

  // —— 聊天输入条窗口（C-CHAT-WINDOW@1）：单例打开 / 幂等关闭 ——
  ipcMain.handle('pet:open-chat-input', () => openChatInputWindow());
  ipcMain.handle('pet:close-chat-input', () => closeChatInputWindow());

  // —— 聊天总线（C-CHAT-BUS@1）：输入校验转发 / 结果与历史转发（窗口缺失静默）——
  ipcMain.handle('pet:send-chat-input', (_event, text, requestId) => sendChatInput(text, requestId));
  ipcMain.handle('pet:report-chat-result', (_event, payload) => {
    reportChatResult(payload);
    return true;
  });
  ipcMain.handle('pet:report-chat-log', (_event, messages) => {
    reportChatLog(messages);
    return true;
  });

  // —— 2.0.7：开机自启 / 前端异常日志 / 主窗提升（气泡压在输入条之上）——
  ipcMain.handle('pet:get-autostart', () => getAutostartState());
  ipcMain.handle('pet:set-autostart', (_event, enabled) => setAutostartState(enabled === true));
  ipcMain.handle('pet:log-frontend-error', (_event, payload) => appendFrontendLog(payload));
  ipcMain.handle('pet:raise-pet-window', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.moveTop();
    return true;
  });
}

// ---------------------------------------------------------------------------
// 模型导入（Live2D）
// ---------------------------------------------------------------------------
// 模型文件与清单统一存放在「外部模型目录」MODELS_DIR 下（见文件顶部定义）：
//   MODELS_DIR/models.json   —— 模型清单（可手动编辑）
//   MODELS_DIR/<id>/         —— 单个模型（整目录复制自用户所选模型所在目录）
//
// 打包态该目录位于安装目录根部（exe 同级 models/），不压入 asar，故可写、可手动增删；
// 开发态退回源码 web/models/。清单路径 MODELS_MANIFEST 亦随之变化。

/** 确保外部模型目录存在；首次运行（无 models.json）时写入空清单，便于用户直接编辑 */
function ensureModelsDir() {
  try {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    if (!fs.existsSync(MODELS_MANIFEST)) {
      writeModelsManifest({
        _readme:
          '桌宠外部模型目录清单。可直接在本目录放入/删除模型文件夹；' +
          '字段：id(可选)、name(显示名)、url(必填，相对本目录，如 models/xxx/yyy.model3.json)、' +
          'type(可选，Cubism2/Cubism4，留空按运行时自动识别)。' +
          '未登记但含 *.model3.json / *.model.json 的子目录会在启动时被自动发现并追加。',
        models: []
      });
    }
  } catch (err) {
    console.error('[main] 初始化模型目录失败：', err);
  }
}

/**
 * 扫描单个模型根目录的一级子目录，发现其中的 Live2D 入口文件。
 * 抽为公共实现，供「内置根」与「外部根」复用。
 *
 * 规则：
 *   - 仅看一级子目录；忽略以 `.` 开头的目录；
 *   - 入口优先级：`*.model3.json`（Cubism4）> `*.model.json`（Cubism2）；
 *   - url 由 makeUrl(dirName, entryFile) 生成（内置为相对清单路径，外部为绝对协议 URL）。
 *
 * @param {string} rootDir 模型根目录绝对路径（为空则返回空数组）
 * @param {string} source  'local' | 'external'
 * @param {(dirName:string, entryFile:string)=>string} makeUrl 生成模型 url
 * @returns {Array<{id:string,name:string,url:string,type:string,source:string}>}
 */
function scanModelsInRoot(rootDir, source, makeUrl) {
  const found = [];
  if (!rootDir) return found;

  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_err) {
    return found; // 目录不存在 / 不可读 → 视为无新模型
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirName = entry.name;
    if (dirName.startsWith('.')) continue; // 忽略隐藏目录

    let files;
    try {
      files = fs.readdirSync(path.join(rootDir, dirName), { withFileTypes: true });
    } catch (_err) {
      continue;
    }

    let entryFile = null;
    for (const f of files) {
      if (f.isFile() && /\.model3\.json$/i.test(f.name)) { entryFile = f.name; break; }
    }
    if (!entryFile) {
      for (const f of files) {
        // Cubism2：`model.json`（标准裸名）或 `xxx.model.json`
        if (f.isFile() && /^(model\.json|.+\.model\.json)$/i.test(f.name)) { entryFile = f.name; break; }
      }
    }
    if (!entryFile) continue; // 无入口文件 → 跳过（幂等：不产生噪声条目）

    found.push({
      id: dirName,
      name: dirName,
      url: makeUrl(dirName, entryFile),
      type: detectModelType(entryFile),
      source
    });
  }
  return found;
}

/**
 * 扫描「内置模型目录」MODELS_DIR 的一级子目录（source='local'）。
 * url 统一为 `models/<目录名>/<入口文件名>`（相对模型根，与清单既有格式一致）。
 * @returns {Array<{id:string,name:string,url:string,type:string,source:string}>}
 */
function scanLocalModels() {
  return scanModelsInRoot(MODELS_DIR, 'local', (dirName, entryFile) => `models/${dirName}/${entryFile}`);
}

/**
 * 扫描「外部模型目录」全部根的一级子目录（source='external'）。
 * 每根 url 为绝对协议 URL：`petmodels://external/<id>/<目录名>/<入口文件名>`；
 * id 为该根的稳定 id（用于协议回定位根），目录名 / 文件名做 URL 编码，
 * 故含中文、空格等特殊字符也能被注册的 petmodels 协议正确解析。
 * 结果按 url 去重（多根之间同名前缀不会互相覆盖）。根缺失 / 不存在 → 跳过该根。
 * @returns {Array<{id:string,name:string,url:string,type:string,source:string}>}
 */
function scanExternalRootModels() {
  const found = [];
  const seen = new Set();
  for (const root of EXTERNAL_MODELS) {
    if (!root || !root.path) continue;
    const id = root.id;
    const items = scanModelsInRoot(
      root.path,
      'external',
      (dirName, entryFile) =>
        `petmodels://external/${encodeURIComponent(id)}/${encodeURIComponent(dirName)}/${encodeURIComponent(entryFile)}`
    );
    for (const item of items) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      found.push(item);
    }
  }
  return found;
}

/**
 * 扫描「模型存放目录」（importRoot）的一级子目录（source='imported'）。
 * 未设置 importRoot，或 importRoot 与内置 MODELS_DIR 相同时返回空数组
 * （后者已由 scanLocalModels 覆盖，跳过可避免重复项）。
 * url 形如 `petmodels://importroot/<编码目录名>/<编码入口文件名>`。
 * 目录不存在 / 不可读 → 跳过，不抛错。
 * @returns {Array<{id:string,name:string,url:string,type:string,source:string}>}
 */
function scanImportRootModels() {
  if (typeof IMPORT_ROOT !== 'string' || !IMPORT_ROOT.trim()) return [];
  if (isBuiltinModelsRoot(IMPORT_ROOT)) return [];
  const items = scanModelsInRoot(
    IMPORT_ROOT,
    'imported',
    (dirName, entryFile) =>
      `petmodels://importroot/${encodeURIComponent(dirName)}/${encodeURIComponent(entryFile)}`
  );
  // 显示名：去 Cubism 型号 / 尾部分版本号，保留 ` (n)` 冲突序号（R5-4）
  return items.map((item) => ({ ...item, name: deriveDisplayName(item.name) }));
}

/**
 * 扫描「内置 + 外部（全部根）」模型目录，返回全部发现项（已按 url 去重）。
 * 内置项 url 形如 `models/<dir>/<file>`；外部项 url 形如 `petmodels://external/<id>/<dir>/<file>`。
 * @returns {Array<{id:string,name:string,url:string,type:string,source:string}>}
 */
function scanExternalModels() {
  return [...scanLocalModels(), ...scanExternalRootModels()];
}

/**
 * 读取模型清单：文件缺失 / JSON 损坏时回退为空清单；随后合并外部目录扫描结果
 * （把用户手动放入但尚未登记的模型文件夹纳入清单，并把变化写回 models.json）。
 * @returns {{models:Array}} 合并后的清单
 */
function readModelsManifest() {
  ensureModelsDir();

  let manifest = { models: [] };
  try {
    const raw = fs.readFileSync(MODELS_MANIFEST, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.models)) manifest = parsed;
  } catch (_err) {
    // 交由后续扫描结果重建（写回时保留 _readme 说明）
    manifest = {
      _readme:
        '桌宠外部模型目录清单。可直接在本目录放入/删除模型文件夹；' +
        'url 为相对本目录的路径（如 models/xxx/yyy.model3.json）。',
      models: []
    };
  }

  // 仅「内置目录发现项」会被持久化到 models.json（外部发现项改为只在内存合并，
  // 避免更换/清除外部目录后清单里残留已失效的 petmodels://external/... 条目）。
  // 一并剔除历史遗留的外部条目（早期版本可能写入过）。
  const cleaned = manifest.models.filter(
    (m) =>
      !(
        m &&
        typeof m.url === 'string' &&
        (m.url.startsWith('petmodels://external/') || m.url.startsWith('petmodels://importroot/'))
      )
  );
  let changed = cleaned.length !== manifest.models.length;
  manifest.models = cleaned;

  // 合并内置目录发现：按 url 判重，另按「一级目录名」判重避免同目录不同入口文件产生重复项。
  const existingUrls = new Set();
  const existingDirs = new Set();
  for (const m of manifest.models) {
    if (!m || typeof m.url !== 'string') continue;
    existingUrls.add(m.url);
    const seg = m.url.split('/');
    if (seg.length >= 3 && seg[0] === 'models') existingDirs.add(seg[1]);
  }

  for (const model of scanLocalModels()) {
    const dirName = model.url.split('/')[1];
    if (existingUrls.has(model.url) || existingDirs.has(dirName)) continue;
    manifest.models.push(model);
    existingUrls.add(model.url);
    existingDirs.add(dirName);
    changed = true;
  }

  if (changed) {
    try {
      writeModelsManifest(manifest);
    } catch (err) {
      console.error('[main] 写回模型清单失败（忽略，仅影响持久化）：', err);
    }
  }

  // —— 内存合并「模型存放目录」与外部目录发现项（均不写入 models.json）——
  // 顺序：内置（清单 + 目录扫描）→ importRoot → 各外部根；按 url 去重。
  const models = manifest.models.slice();
  const usedIds = new Set(models.map((m) => m && m.id).filter(Boolean));
  const mergedUrls = new Set(
    models.filter((m) => m && typeof m.url === 'string').map((m) => m.url)
  );

  /**
   * 合并一组扫描结果：url 已存在则跳过；id 冲突时加前缀（`import-` / `ext-`），
   * 若仍冲突再追加 `-2/-3`…，保证列表内 id 唯一。
   * @param {Array<{id:string,name:string,url:string,type:string,source:string}>} items
   * @param {string} prefix
   */
  const mergeScanned = (items, prefix) => {
    for (const item of items) {
      if (mergedUrls.has(item.url)) continue;
      let id = item.id;
      if (usedIds.has(id)) {
        let candidate = `${prefix}${id}`;
        let n = 2;
        while (usedIds.has(candidate)) { candidate = `${prefix}${id}-${n}`; n += 1; }
        id = candidate;
      }
      usedIds.add(id);
      mergedUrls.add(item.url);
      models.push({ ...item, id });
    }
  };

  mergeScanned(scanImportRootModels(), 'import-');
  mergeScanned(scanExternalRootModels(), 'ext-');

  return { ...manifest, models };
}

/** 写回模型清单（确保目录存在，带缩进便于人工查看与版本比对） */
function writeModelsManifest(manifest) {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  fs.writeFileSync(MODELS_MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');
}

/** 依据入口文件名判定 Live2D 运行时版本 */
function detectModelType(entryFileName) {
  const lower = String(entryFileName).toLowerCase();
  if (lower.endsWith('.model3.json')) return 'Cubism4';
  if (lower === 'model.json' || lower.endsWith('.model.json')) return 'Cubism2';
  return 'Cubism4'; // 兜底：未知后缀按 Cubism4 处理
}

/** 依据入口文件名判定 Cubism 大版本号（2 / 4），供目录命名使用 */
function detectCubismVersion(entryFileName) {
  const lower = String(entryFileName).toLowerCase();
  if (lower === 'model.json' || lower.endsWith('.model.json')) return 2;
  return 4; // .model3.json 及其它未知后缀均按 Cubism4 处理
}

/**
 * 生成「导入模型」的目标文件夹 / id 名：`<原文件夹名>-cubism<2|4>`。
 *
 * 规则（保留中文等 Unicode 字符，仅剔除会造成路径或展示问题的字符）：
 *   1. 去除 Windows 非法字符 `\ / : * ? " < > |` 及控制字符；
 *   2. 去除首尾空白后，将内部连续空白压缩为单个连字符 `-`；
 *   3. 去除首尾的点（Windows 不接受以点结尾的目录名）；
 *   4. 基础名长度上限 40（截断后再清理一次尾部点 / 空白）。
 *
 * 示例：`lafei_4` → `lafei_4-cubism4`；`樱花miku` → `樱花miku-cubism4`。
 * 抽为纯函数（无 IO、无全局依赖），便于单元断言。
 *
 * @param {string} folderName 原始文件夹名
 * @param {number} version    2 = Cubism2，4 = Cubism4（其它值按 4 处理）
 * @returns {string} 安全的目标 id / 目录名
 */
function sanitizeModelFolderName(folderName, version) {
  const v = version === 2 ? 2 : 4;
  let base = String(folderName == null ? '' : folderName)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '') // 非法字符 + 控制字符：直接移除
    .trim()                                     // 去首尾空白
    .replace(/\s+/g, '-');                      // 内部连续空白 → 单个连字符
  base = base.replace(/^[.\s]+/, '').replace(/[.\s]+$/, ''); // 去首尾点 / 空白
  base = base.slice(0, 40).replace(/[.\s]+$/, '');           // 截断后再清一次尾部
  if (!base) base = 'model';                                 // 极端情况下兜底
  return `${base}-cubism${v}`;
}

/**
 * 判断给定根目录是否就是内置模型目录 MODELS_DIR（大小写不敏感）。
 * @param {string} root
 * @returns {boolean}
 */
function isBuiltinModelsRoot(root) {
  if (typeof root !== 'string' || !root.trim()) return false;
  return path.resolve(root).toLowerCase() === path.resolve(MODELS_DIR).toLowerCase();
}

/**
 * 判断 target 是否位于 root 之内（含相等；大小写不敏感）。
 * @param {string} target
 * @param {string} root
 * @returns {boolean}
 */
function isPathInside(target, root) {
  if (typeof target !== 'string' || typeof root !== 'string' || !target || !root) return false;
  const t = path.resolve(target).toLowerCase();
  const r = path.resolve(root).toLowerCase();
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(prefix);
}

/**
 * 返回「实际导入根」：已设置 importRoot（可创建）否则内置 MODELS_DIR。
 * 目录会被递归创建，故调用方可直接复制文件进去。
 * @returns {string} 实际导入根绝对路径
 * @throws {Error} 目录创建失败（磁盘 / 权限）时抛出
 */
function getEffectiveImportRoot() {
  if (typeof IMPORT_ROOT === 'string' && IMPORT_ROOT.trim()) {
    fs.mkdirSync(IMPORT_ROOT, { recursive: true });
    return IMPORT_ROOT;
  }
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  return MODELS_DIR;
}

// ---------------------------------------------------------------------------
// 导入命名规则（与 Tauri `src-tauri/src/lib.rs` 的同名函数一一对应）
// ---------------------------------------------------------------------------
// 目标：不再给导入目录追加 `-cubism4`，而是剥离源目录名尾部的
//   「Cubism 型号」/「Windows 复制序号 (n)」/「版本号（v1.2 等）」，
// 同名冲突改用 `base (2)` … `base (99)`，绝不覆盖既有目录。

/** 目录名长度上限（与 resolveImportTargetDir 的截断策略一致） */
const MODEL_NAME_MAX_LEN = 40;
/** 冲突序号上限：`(2)` … `(99)` */
const COPY_SUFFIX_MAX = 99;
/** `<base> (99)` 的总长度上限，用于截断 base 以保证加序号后仍不超长 */
const NAME_WITH_SUFFIX_MAX_LEN = 44;

/**
 * 净化目录名：移除 Windows 非法字符与控制字符；连续空白压缩为 `-`；
 * 去首尾点 / 空白；超 40 字符截断后再清一次尾部；空则回退 `model`。
 * @param {string} name 源目录名
 * @returns {string} 安全目录名
 */
function sanitizeModelName(name) {
  let s = String(name == null ? '' : name)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]+/g, '') // Windows 非法字符 + C0/C1 控制字符
    .trim()
    .replace(/\s+/g, '-'); // 连续空白 → 单个连字符
  s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  // 按 Unicode 码点计长（与 Rust `chars().count()` 一致，避免截断代理对）
  const chars = Array.from(s);
  if (chars.length > MODEL_NAME_MAX_LEN) {
    s = chars.slice(0, MODEL_NAME_MAX_LEN).join('').replace(/[.\s]+$/, '');
  }
  return s || 'model';
}

/**
 * 是否为 Cubism 型号片段（cubism2/3/4/5，大小写不敏感）。
 * @param {string} seg
 * @returns {boolean}
 */
function isCubismMarker(seg) {
  const s = String(seg == null ? '' : seg).toLowerCase();
  return s === 'cubism2' || s === 'cubism3' || s === 'cubism4' || s === 'cubism5';
}

/**
 * 是否为版本号片段：可选 `v`/`V` 前缀 + 以 `.` 分隔的全 ASCII 数字段。
 * 例：`2` / `03` / `v2` / `V1.0` / `1.2.3` → true；`t03` / `v` / `1.` → false。
 * 注意 `t03` 这类带字母前缀的编号不视为版本号（避免误伤 `haru_greeter_t03`）。
 * @param {string} seg
 * @returns {boolean}
 */
function isVersionSegment(seg) {
  let s = String(seg == null ? '' : seg);
  if (!s) return false;
  if (s[0] === 'v' || s[0] === 'V') s = s.slice(1);
  if (!s) return false;
  const parts = s.split('.');
  if (parts.some((p) => p.length === 0)) return false; // `1.` / `.1` / `v..1` 均非法
  return parts.every((p) => /^[0-9]+$/.test(p));
}

/**
 * 循环剥离尾部片段：以 `-` / `_` / 空格为分隔符，若最后一段满足谓词则截断，
 * 直到不满足为止（每轮先去掉尾部 `.` / 空白）。
 * @param {string} name
 * @param {(seg:string)=>boolean} predicate
 * @returns {string}
 */
function stripTailSegments(name, predicate) {
  let cur = String(name == null ? '' : name);
  for (let guard = 0; guard < 100; guard += 1) {
    cur = cur.replace(/[.\s]+$/, '');
    let sepIndex = -1;
    for (let i = cur.length - 1; i >= 0; i -= 1) {
      const ch = cur[i];
      if (ch === '-' || ch === '_' || ch === ' ') {
        sepIndex = i;
        break;
      }
    }
    if (sepIndex < 0) return cur;
    const seg = cur.slice(sepIndex + 1);
    if (!seg || !predicate(seg)) return cur;
    cur = cur.slice(0, sepIndex);
  }
  return cur;
}

/**
 * 循环剥离尾部「Windows 复制序号」：`(1)` … `(999)`（全角/半角括号均支持）。
 * 要求 `(` 之前存在非空 head；剥离后一并去掉 head 尾部的 `-` / `_` / 空白。
 * @param {string} name
 * @returns {string}
 */
function stripCopySuffix(name) {
  // 与 Rust 一致：先去掉尾部的点 / 空白
  let cur = String(name == null ? '' : name).replace(/[.\s]+$/, '');
  for (let guard = 0; guard < 100; guard += 1) {
    const m = /^(.*)[(（](\d{1,3})[)）]$/.exec(cur);
    if (!m) break;
    const head = m[1].replace(/[\s_-]+$/, '');
    if (!head) break;
    cur = head;
  }
  return cur;
}

/**
 * 由源目录名派生「导入目录名」：净化 → 最多 8 轮剥离复制序号 / Cubism 型号 / 版本号。
 * 例：`lafei_4` → `lafei`；`肥牛-cubism4` → `肥牛`；`x-v1.2` → `x`；`foo (1)` → `foo`。
 * @param {string} raw 源目录名
 * @returns {string} 导入目录名
 */
function deriveBaseModelName(raw) {
  let name = sanitizeModelName(raw);
  for (let i = 0; i < 8; i += 1) {
    const before = name;
    name = stripCopySuffix(name);
    name = stripTailSegments(name, isCubismMarker);
    name = stripTailSegments(name, isVersionSegment);
    name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
    if (!name) name = 'model';
    if (name === before) break;
  }
  return name || 'model';
}

/**
 * 由导入后的实际目录名派生「显示名」：仅剥离 Cubism 型号与版本号，
 * **保留** `(n)` 冲突序号（便于区分同名副本）；不做 sanitize。
 * @param {string} dirName 实际目录名
 * @returns {string} 显示名
 */
function deriveDisplayName(dirName) {
  let name = String(dirName == null ? '' : dirName).trim();
  for (let i = 0; i < 8; i += 1) {
    const before = name;
    name = stripTailSegments(name, isCubismMarker);
    name = stripTailSegments(name, isVersionSegment);
    name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
    if (!name) name = 'model';
    if (name === before) break;
  }
  return name || 'model';
}

/**
 * 判断两个路径是否指向同一物理目录（先 realpath 解析，失败退化为绝对路径小写比较）。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSamePhysicalDir(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch (_err) {
      return path.resolve(p);
    }
  };
  return real(a).toLowerCase() === real(b).toLowerCase();
}

/**
 * 解析导入目标目录：
 *   1. 不存在 → `<root>/<base>`；
 *   2. 已存在且与源目录为同一物理目录 → 复用（幂等重复导入）；
 *   3. 已存在但来源不同 → 依次尝试 `<base 截断 39> (2)` … `(99)`，绝不覆盖；
 *   4. 全部占用 → 抛错。
 * @param {string} root 导入根目录
 * @param {string} srcDir 源目录（用户所选模型的所在目录）
 * @param {string} base 由 deriveBaseModelName 得到的目录名
 * @returns {{destDir:string, actualName:string}}
 * @throws {Error} 同名模型过多时抛出
 */
function resolveImportTargetDir(root, srcDir, base) {
  const safeBase = String(base == null ? '' : base).trim() || 'model';
  const primary = path.join(root, safeBase);

  if (!fs.existsSync(primary)) {
    return { destDir: primary, actualName: safeBase };
  }
  if (isSamePhysicalDir(srcDir, primary)) {
    // 源目录即目标目录：幂等复用，不复制、不删除
    return { destDir: primary, actualName: safeBase };
  }

  // 加序号前把 base 截断到「44 - ' (99)'.length」字符（按码点，与 Rust 一致），并清尾部易混字符
  const maxBaseLen = NAME_WITH_SUFFIX_MAX_LEN - ' (99)'.length;
  let truncated = Array.from(safeBase).slice(0, maxBaseLen).join('').replace(/[.\s_-]+$/, '');
  if (!truncated) truncated = 'model';

  for (let n = 2; n <= COPY_SUFFIX_MAX; n += 1) {
    const candidateName = `${truncated} (${n})`;
    const candidateDir = path.join(root, candidateName);
    if (!fs.existsSync(candidateDir)) {
      return { destDir: candidateDir, actualName: candidateName };
    }
  }
  throw new Error('同名模型过多（已存在 base (2)…(99)）');
}

/**
 * 生成导入模型的 url：
 *   - 内置根 → `models/<目录名>/<入口文件名>`（与既有清单格式一致，路径段不编码）；
 *   - 自定义根 → `petmodels://importroot/<编码目录名>/<编码文件名>`。
 * @param {string} root 实际导入根
 * @param {string} dirName 导入后的目录名
 * @param {string} entryFileName 模型入口文件名
 * @returns {string}
 */
function makeImportedModelUrl(root, dirName, entryFileName) {
  if (isBuiltinModelsRoot(root)) {
    return `models/${dirName}/${entryFileName}`;
  }
  return `petmodels://importroot/${encodeURIComponent(dirName)}/${encodeURIComponent(entryFileName)}`;
}

/**

 * 处理「导入模型」：
 *   选择 .model3.json / .model.json → 复制其所在目录到 web/models/<id>/
 *   → 追加/更新 web/models/models.json → 返回 { ok:true, model:{ id, name, url, type } }。
 * 用户取消：{ ok:false, canceled:true }；失败：{ ok:false, error }。
 * @param {Electron.IpcMainInvokeEvent} event
 */
async function handleImportModel(event) {
  try {
    const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;

    const result = await dialog.showOpenDialog(owner, {
      title: '选择 Live2D 模型',
      filters: [
        { name: 'Live2D 模型', extensions: ['json'] },
        { name: '全部', extensions: ['*'] }
      ],
      properties: ['openFile']
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const entryPath = result.filePaths[0];
    const sourceDir = path.dirname(entryPath);
    const entryFileName = path.basename(entryPath);

    // 导入落点：importRoot（已设置）否则内置 MODELS_DIR
    let root;
    try {
      root = getEffectiveImportRoot();
    } catch (err) {
      return { ok: false, error: `创建模型目录失败: ${String((err && err.message) || err)}` };
    }

    const type = detectModelType(entryFileName);
    const folderName = path.basename(sourceDir) || path.basename(entryPath, path.extname(entryPath));
    const base = deriveBaseModelName(folderName);
    const { destDir, actualName } = resolveImportTargetDir(root, sourceDir, base);
    const model = {
      id: actualName,
      name: deriveDisplayName(actualName),
      url: makeImportedModelUrl(root, actualName, entryFileName),
      type
    };

    // 幂等：源目录即目标目录（重复导入同一目录）→ 不复制、不删除，直接返回既有条目。
    // 必须先于自引用防御：从模型库内部再次导入同一个模型属于合法幂等操作。
    if (isSamePhysicalDir(sourceDir, destDir)) {
      return { ok: true, model };
    }

    // 防御：禁止从应用自身的模型根（内置 models / importRoot / 各外部根）搬移其它目录，
    // 否则会把模型库里的副本再次复制进模型库（递归副本 / 巨量磁盘占用）。
    const selfRoots = [MODELS_DIR];
    if (typeof IMPORT_ROOT === 'string' && IMPORT_ROOT.trim()) selfRoots.push(IMPORT_ROOT);
    for (const r of EXTERNAL_MODELS) {
      if (r && r.path) selfRoots.push(r.path);
    }
    if (selfRoots.some((r) => isPathInside(sourceDir, r))) {
      return { ok: false, error: '不能导入应用自身的模型目录（models）' };
    }

    // 整目录复制（保留贴图、动作、物理、表情等全部伴随资源）
    fs.cpSync(sourceDir, destDir, { recursive: true });

    if (isBuiltinModelsRoot(root)) {
      // 内置根：沿用既有清单持久化（同 id 覆盖，其余条目保持原样）
      const manifest = readModelsManifest();
      const existingIndex = manifest.models.findIndex((m) => m && m.id === actualName);
      if (existingIndex >= 0) {
        manifest.models[existingIndex] = model;
      } else {
        manifest.models.push(model);
      }
      writeModelsManifest(manifest);
    }
    // 自定义 importRoot：不写 models.json，模型清单由扫描（readModelsManifest）合并

    return { ok: true, model };
  } catch (err) {
    console.error('[main] 导入模型失败：', err);
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/**
 * 绝对路径 → 删除目标目录：若为存在的文件则取其父目录，否则视为目录本身。
 * @param {string} absPath 绝对路径
 * @returns {string} 目标目录绝对路径
 */
function resolveAbsoluteDeleteDir(absPath) {
  let p = path.normalize(absPath);
  try {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      p = path.dirname(p);
    }
  } catch (_err) {
    // 无法 stat（权限 / 竞态等）：按目录本身处理，后续 exists 检查兜底
  }
  return p;
}

/**
 * 将「删除模型」入参解析为目标模型目录的绝对路径（不做白名单校验）。
 *
 * 支持形态（与前端 `deleteModelFlow` 传入的 `rawUrl` / `id` / `url` 对齐）：
 *   - 绝对磁盘路径（Windows 盘符 / UNC）：若是文件取 `path.dirname`，否则目录本身；
 *   - `file:` / `file://` 本地文件 URL；
 *   - 内置清单相对 URL：`models/<目录名>/<入口文件名>`（Electron 内置模型 rawUrl）；
 *   - `petmodels://local/models/<目录名>/<入口文件名>`（已转协议的等价形态）；
 *   - `petmodels://importroot/<编码目录名>/<编码入口文件名>`（模型存放目录）；
 *   - `petmodels://external/<编码id>/<编码目录名>/<编码入口文件名>`（外部根）；
 *   - 纯目录名（不含路径分隔符）：优先 `<MODELS_DIR>/<name>`，不存在再 `<IMPORT_ROOT>/<name>`。
 *
 * 统一取「模型目录第一级目录名」，与 scanLocalModels / scanImportRootModels /
 * scanExternalRootModels 的目录语义保持一致。
 *
 * @param {string} idOrPath 模型入口 URL / 绝对路径 / 目录名
 * @returns {string|null} 目标目录绝对路径；无法解析返回 null
 */
function resolveDeleteTargetDir(idOrPath) {
  const key = String(idOrPath == null ? '' : idOrPath).trim();
  if (!key) return null;

  // 1) petmodels:// 自定义协议 URL（导入根 / 外部根 / 本地协议）
  if (key.startsWith('petmodels:')) {
    let u;
    try {
      u = new URL(key);
    } catch (_err) {
      return null;
    }
    // 逐段解码：避免把编码的 `/`（%2F）当成分隔符而打断分段
    const segs = u.pathname
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch (_e) {
          return s;
        }
      });

    if (u.hostname === 'external') {
      const id = segs.shift(); // 第一段为稳定 id
      const root = findRoot(id);
      if (!root || !root.path || segs.length === 0) return null;
      return path.resolve(path.join(root.path, segs[0]));
    }
    if (u.hostname === 'importroot') {
      if (typeof IMPORT_ROOT !== 'string' || !IMPORT_ROOT.trim()) return null;
      if (segs.length === 0) return null;
      return path.resolve(path.join(IMPORT_ROOT, segs[0]));
    }
    // 本地：协议根为 MODELS_PARENT，URL 形如 local/models/<dir>/<file>
    if (u.hostname === 'local' && segs[0] === 'models' && segs.length >= 2) {
      return path.resolve(path.join(MODELS_DIR, segs[1]));
    }
    return null;
  }

  // 2) file: 本地文件 URL
  if (key.startsWith('file:')) {
    try {
      return resolveAbsoluteDeleteDir(fileURLToPath(key));
    } catch (_err) {
      return null;
    }
  }

  // 3) 绝对磁盘路径
  if (path.isAbsolute(key)) {
    return resolveAbsoluteDeleteDir(key);
  }

  // 4) 内置清单相对 URL：models/<目录名>/<入口文件名>
  const norm = key.replace(/\\/g, '/');
  const segs = norm.split('/').filter((s) => s.length > 0);
  if (segs[0] === 'models' && segs.length >= 2) {
    return path.resolve(path.join(MODELS_DIR, segs[1]));
  }

  // 5) 纯目录名（不含路径分隔符）：优先 MODELS_DIR，其次 IMPORT_ROOT
  if (!norm.includes('/')) {
    const inModels = path.join(MODELS_DIR, key);
    if (fs.existsSync(inModels)) return path.resolve(inModels);
    if (typeof IMPORT_ROOT === 'string' && IMPORT_ROOT.trim()) {
      const inRoot = path.join(IMPORT_ROOT, key);
      if (fs.existsSync(inRoot)) return path.resolve(inRoot);
    }
    // 均不存在：仍返回内置路径，交由后续 exists 检查幂等处理
    return path.resolve(inModels);
  }

  return null;
}

/**
 * 从 models.json 中移除指向指定目录名的本地条目（删除模型后清理清单）。
 *
 * 直接读取原始清单文件并原地过滤，避免把 `readModelsManifest()` 合并进来的
 * 导入 / 外部项（`petmodels://…`）误写回磁盘；保留 `_readme` 及其它未知字段。
 *
 * @param {string} dirName 已删除的模型目录名（MODELS_DIR 下一级目录名）
 */
function removeModelManifestEntry(dirName) {
  if (!dirName) return;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(MODELS_MANIFEST, 'utf8'));
  } catch (_err) {
    return; // 清单缺失 / 损坏：无需清理（目录本身已删除）
  }
  if (!doc || !Array.isArray(doc.models)) return;

  const before = doc.models.length;
  doc.models = doc.models.filter((m) => {
    if (!m || typeof m !== 'object') return true; // 非对象条目原样保留，不做破坏性改动
    // 命中规则：id 等于目录名，或 url 形如 models/<dirName>/...
    if (typeof m.id === 'string' && m.id === dirName) return false;
    if (typeof m.url === 'string') {
      const seg = m.url.split('/');
      if (seg.length >= 3 && seg[0] === 'models' && seg[1] === dirName) return false;
    }
    return true;
  });
  if (doc.models.length === before) return;

  try {
    writeModelsManifest(doc);
  } catch (err) {
    console.error('[main] 更新模型清单失败：', err);
  }
}

/**
 * 处理「删除模型」（IPC `pet:delete-model` 的实现）。
 *
 * 语义对齐 Tauri `delete_model`：
 *   - 入参解析为模型目录（见 `resolveDeleteTargetDir`）；
 *   - 安全白名单：目标必须**严格位于** MODELS_DIR / importRoot / 任一外部根之下
 *     （不含根本身），越界记录 warn 并返回 false，严禁删除白名单外目录；
 *   - 幂等：目标不存在或不是目录 → 返回 false（不报错）；
 *   - 删除：`fs.rmSync(target, { recursive: true, force: true })`；
 *   - 清清单：目标在 MODELS_DIR 下时，从 models.json 移除对应条目（保留 _readme 等）。
 *
 * 任意异常均被捕获（打印日志，本功能不含密钥）并返回 false，绝不抛未捕获异常。
 *
 * @param {Electron.IpcMainInvokeEvent} _event
 * @param {string} idOrPath 模型入口 URL / 绝对路径 / 目录名
 * @returns {boolean} true=已删除；false=不存在 / 不允许 / 失败
 */
function handleDeleteModel(_event, idOrPath) {
  try {
    const target = resolveDeleteTargetDir(idOrPath);
    if (!target) {
      console.warn('[main] 删除模型：无法解析目标路径，已忽略。');
      return false;
    }

    // 安全白名单：目标必须严格位于某个允许根「之下」（拒绝根本身与越界目录）
    const allowedRoots = [MODELS_DIR];
    if (typeof IMPORT_ROOT === 'string' && IMPORT_ROOT.trim()) allowedRoots.push(IMPORT_ROOT);
    for (const r of EXTERNAL_MODELS) {
      if (r && typeof r.path === 'string' && r.path.trim()) allowedRoots.push(r.path);
    }
    const isStrictlyInside = (t, root) =>
      isPathInside(t, root) &&
      path.resolve(t).toLowerCase() !== path.resolve(root).toLowerCase();
    const allowed = allowedRoots.some((root) => isStrictlyInside(target, root));
    if (!allowed) {
      console.warn('[main] 删除模型：目标不在允许的模型目录内，已拒绝。');
      return false;
    }

    // 幂等：不存在 / 非目录 → false
    let stat;
    try {
      stat = fs.statSync(target);
    } catch (_err) {
      return false; // 目标不存在：视为已完成
    }
    if (!stat.isDirectory()) return false;

    // 删除整个模型目录
    fs.rmSync(target, { recursive: true, force: true });

    // 清清单：仅当目标位于内置 MODELS_DIR 之下（models.json 只记录本地模型）
    if (isStrictlyInside(target, MODELS_DIR)) {
      const firstSeg = path.relative(MODELS_DIR, target).split(path.sep)[0];
      removeModelManifestEntry(firstSeg);
    }

    return true;
  } catch (err) {
    console.error('[main] 删除模型失败：', err);
    return false;
  }
}

/**
 * 处理「选择外部模型文件夹」：弹目录选择器 → 追加该路径（按 path 去重，不覆盖已有）并持久化。
 * 该目录与内置 models/ 并存，扫描时合并进模型列表。
 * 用户取消：{ ok:false, canceled:true }；失败：{ ok:false, error }。
 * @param {Electron.IpcMainInvokeEvent} event
 */
async function handlePickExternalModelsDir(event) {
  try {
    const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;
    const result = await dialog.showOpenDialog(owner, {
      title: '选择外部模型文件夹',
      properties: ['openDirectory']
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const added = addExternalRoot(result.filePaths[0]);
    if (!added) return { ok: false, error: '无效的文件夹路径' };
    return { ok: true, dirs: EXTERNAL_MODELS.slice(), added };
  } catch (err) {
    console.error('[main] 选择外部模型文件夹失败：', err);
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// ---------------------------------------------------------------------------
// 模型存放目录（importRoot）选择
// ---------------------------------------------------------------------------

/**
 * 处理「选择模型存放目录」：弹目录选择器 → 持久化 importRoot → 返回当前值。
 * 取消时**不修改**配置，返回 `{ ok:true, dir:当前值, canceled:true }`；
 * 写盘失败时回滚内存态并返回 `{ ok:false, error }`（调用方可展示失败原因）。
 * @param {Electron.IpcMainInvokeEvent} event
 * @returns {Promise<{ok:true,dir:string|null,canceled?:boolean}|{ok:false,error:string}>}
 */
async function handlePickImportRoot(event) {
  try {
    const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;
    const result = await dialog.showOpenDialog(owner, {
      title: '选择模型存放目录',
      properties: ['openDirectory', 'createDirectory']
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { ok: true, dir: IMPORT_ROOT, canceled: true };
    }

    const prev = IMPORT_ROOT;
    IMPORT_ROOT = result.filePaths[0]; // 原样保存用户所选绝对路径
    if (!saveConfig()) {
      IMPORT_ROOT = prev;
      return { ok: false, error: '保存模型存放目录失败（无法写入 config.json）' };
    }
    return { ok: true, dir: IMPORT_ROOT };
  } catch (err) {
    console.error('[main] 选择模型存放目录失败：', err);
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// ---------------------------------------------------------------------------
// 模型资源扫描（供渲染进程补齐「未在 .model3.json 声明」的动作 / 表情 / 姿势）
// ---------------------------------------------------------------------------
// 背景：渲染进程运行在 file:// 协议下无法枚举目录（fetch('models/xxx/') 会 Failed to fetch），
// 而模型目录内常存在未被入口清单声明的 *.motion3.json / *.exp3.json / *.pose3.json。
// 故由主进程读取磁盘、列出全部候选资源，以「相对模型目录的 POSIX 路径」回传给前端。

/** 递归扫描的最大深度（模型资源通常位于 modelDir 或 modelDir/motions|expressions 一层） */
const SCAN_MAX_DEPTH = 3;

/**
 * 将模型入口的 URL / 路径解析为磁盘绝对路径。
 * 支持四类入参：
 *   1. petmodels:// URL（外壳自定义协议）：
 *        - `petmodels://local/models/xxx/yyy.model3.json`              → 解析到内置目录 MODELS_DIR 下；
 *        - `petmodels://external/<id>/<dir>/yyy.model3.json`           → 按稳定 id 定位外部根并拼接剩余段；
 *          （根不存在 / 未找到时抛错，由调用方捕获为 { ok:false, error }）；
 *   2. file:// URL（含中文 / 空格等需解码字符）→ fileURLToPath；
 *   3. 绝对路径（Windows 盘符或 POSIX）→ 直接规范化；
 *   4. 相对 web/ 的路径（如 `models/xxx/yyy.model3.json`）→ 相对 WEB_ROOT 解析。
 * @param {string} modelUrlOrPath
 * @returns {string} 磁盘绝对路径
 * @throws {Error} 入参为空 / 外部根未找到时抛错（由调用方捕获为 { ok:false, error }）
 */
function resolveModelEntryPath(modelUrlOrPath) {
  const raw = String(modelUrlOrPath == null ? '' : modelUrlOrPath).trim();
  if (!raw) throw new Error('缺少模型入口路径');

  if (raw.startsWith('petmodels:')) {
    const u = new URL(raw);
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    if (u.hostname === 'external') {
      const segs = rel.split('/');
      const id = segs.shift(); // 第一段为稳定 id
      const root = findRoot(id);
      if (!root) throw new Error('未设置对应的外部模型地址');
      return path.join(root.path, segs.join('/'));
    }
    if (u.hostname === 'importroot') {
      // 模型存放目录：petmodels://importroot/<目录名>/<入口文件名>
      if (typeof IMPORT_ROOT !== 'string' || !IMPORT_ROOT.trim()) {
        throw new Error('未设置模型存放目录（importRoot）');
      }
      const base = path.resolve(IMPORT_ROOT);
      const target = path.resolve(path.join(base, rel));
      // 安全校验：必须落在 importRoot 之内，禁止 `..` 逃逸
      const basePrefix = base.endsWith(path.sep) ? base : base + path.sep;
      if (target !== base && !target.startsWith(basePrefix)) {
        throw new Error('非法的模型存放目录路径');
      }
      return target;
    }
    return path.join(MODELS_PARENT, rel);
  }
  if (raw.startsWith('file:')) {
    return fileURLToPath(raw);
  }
  if (path.isAbsolute(raw)) {
    return path.normalize(raw);
  }
  return path.resolve(WEB_ROOT, raw);
}

/**
 * 递归收集模型目录内的资源文件（仅收集，不做去重 / 排序）。
 * 命中规则（大小写不敏感）：
 *   - `*.motion3.json`                 → motions
 *   - `*.exp3.json` / `*.exp.json`     → expressions（后者用于 Cubism2 / 旧格式）
 *   - `*.pose3.json`                   → poses
 * 读取失败（权限 / 竞态）按空目录处理，保证调用方总能拿到结构完整的结果。
 *
 * @param {string} dir    待扫描目录绝对路径
 * @param {number} depth  当前递归深度（从 0 起）
 * @returns {{motions:string[], expressions:string[], poses:string[]}} 绝对路径数组
 */
function collectModelResources(dir, depth) {
  const motions = [];
  const expressions = [];
  const poses = [];
  if (depth > SCAN_MAX_DEPTH) return { motions, expressions, poses };

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_err) {
    return { motions, expressions, poses }; // 目录不可读：视为空
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = collectModelResources(full, depth + 1);
      motions.push(...sub.motions);
      expressions.push(...sub.expressions);
      poses.push(...sub.poses);
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.motion3.json')) {
        motions.push(full);
      } else if (lower.endsWith('.exp3.json') || lower.endsWith('.exp.json')) {
        expressions.push(full);
      } else if (lower.endsWith('.pose3.json')) {
        poses.push(full);
      }
    }
  }
  return { motions, expressions, poses };
}

/**
 * 扫描指定模型入口所在目录，返回资源清单（IPC `pet:scan-model-resources` 的实现）。
 *
 * @param {string} modelUrlOrPath 模型入口 URL / 绝对路径 / 相对 web/ 的路径
 * @returns {{ok:true, motions:string[], expressions:string[], poses:string[], modelDirRel:string}
 *           | {ok:false, error:string}} 扫描结果（结构化，绝不抛未捕获异常）
 *   - 各数组元素为「相对模型目录」的 POSIX 风格路径（`/` 分隔、不以 `./` 开头），并按字典序稳定排序；
 *   - modelDirRel 为模型目录相对 web/ 的 POSIX 路径，便于渲染端拼接。
 */
function handleScanModelResources(modelUrlOrPath) {
  try {
    const entryPath = resolveModelEntryPath(modelUrlOrPath);
    if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) {
      return { ok: false, error: `模型入口文件不存在：${entryPath}` };
    }

    const modelDir = path.dirname(entryPath);
    const found = collectModelResources(modelDir, 0);

    // 绝对路径 → 相对模型目录的 POSIX 路径；path.relative 不会以 './' 开头
    const toRel = (p) => path.relative(modelDir, p).split(path.sep).join('/');
    const modelDirRel = path.relative(WEB_ROOT, modelDir).split(path.sep).join('/');

    return {
      ok: true,
      motions: found.motions.map(toRel).sort(),
      expressions: found.expressions.map(toRel).sort(),
      poses: found.poses.map(toRel).sort(),
      modelDirRel
    };
  } catch (err) {
    console.error('[main] 扫描模型资源失败：', err);
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// ---------------------------------------------------------------------------
// 自定义协议 petmodels:// —— 把外部 models/ 以标准协议暴露给渲染进程
// ---------------------------------------------------------------------------
// 渲染进程（file:// 页面）通过本协议读取磁盘上的模型，便于模型脱离 asar、可手动增删。
// pixi-live2d-display 对贴图 / moc3 / 动作 / 物理等相对资源的解析会基于「模型入口 URL」
// 的目录进行，故只要模型入口用本协议，其相对资源也会自动走同一协议。
//
// 按 host 分流：
//   - petmodels://local/<rel>              → 解析到 MODELS_PARENT（内置：URL 形如 local/models/<dir>/<file>）；
//   - petmodels://external/<id>/<rel>      → 按稳定 id 定位外部根，剩余段拼到该根下
//                                            （URL 形如 external/r1/<dir>/<file>）；
//   - petmodels://importroot/<rel>         → 解析到「模型存放目录」IMPORT_ROOT
//                                            （URL 形如 importroot/<dir>/<file>；未设置 → 404）；
//   - 未找到对应根 / 其它 host → 404。
// 各分支均做「解析后必须落在对应根之内」的越权校验。
function registerPetModelsProtocol() {
  protocol.handle('petmodels', (request) => {
    try {
      const u = new URL(request.url);
      const host = u.hostname;
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');

      let root;
      let sub = rel;
      if (host === 'local') {
        root = path.resolve(MODELS_PARENT);
      } else if (host === 'external') {
        const segs = rel.split('/');
        const id = segs.shift(); // 第一段为稳定 id
        const found = findRoot(id);
        if (!found || !found.path) return new Response('Not Found', { status: 404 });
        root = path.resolve(found.path);
        sub = segs.join('/');
        if (!fs.existsSync(root)) return new Response('Not Found', { status: 404 });
      } else if (host === 'importroot') {
        // 模型存放目录：petmodels://importroot/<目录名>/<入口文件名>（未设置 → 404）
        if (typeof IMPORT_ROOT !== 'string' || !IMPORT_ROOT.trim()) {
          return new Response('Not Found', { status: 404 });
        }
        root = path.resolve(IMPORT_ROOT);
        sub = rel;
        if (!fs.existsSync(root)) return new Response('Not Found', { status: 404 });
      } else {
        return new Response('Not Found', { status: 404 });
      }

      const abs = path.join(root, sub);
      // 安全校验：解析后的绝对路径必须落在对应根之内，防止 `..` 越权读取
      const resolved = path.resolve(abs);
      const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
      if (resolved !== root && !resolved.startsWith(rootPrefix)) {
        return new Response('Forbidden', { status: 403 });
      }

      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('Not Found', { status: 404 });
      }

      // 交由 Electron net 读取本地文件并推断 Content-Type（支持 file: 协议）
      return net.fetch(pathToFileURL(resolved).toString());
    } catch (err) {
      console.error('[main] petmodels 协议请求处理失败：', err);
      return new Response('Bad Request', { status: 400 });
    }
  });
}

// ---------------------------------------------------------------------------
// 窗口显示控制
// ---------------------------------------------------------------------------
function setWindowVisible(visible) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (visible) {
    mainWindow.show();
  } else {
    mainWindow.hide();
  }
  updateTrayMenu();
}

function toggleWindowVisible() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
  }
  updateTrayMenu();
}

// ---------------------------------------------------------------------------
// 系统托盘
// ---------------------------------------------------------------------------
function createTray() {
  // 托盘图标：优先使用 build/tray.png（由 build/icon 同源图裁切而来）；
  // 文件缺失（如未随包分发）时回退到内嵌的 TRAY_ICON_DATA_URL。
  let icon = null;
  try {
    const trayPath = path.join(__dirname, '..', 'build', 'tray.png');
    if (fs.existsSync(trayPath)) icon = nativeImage.createFromPath(trayPath);
  } catch (_err) {
    // 忽略，走内嵌回退
  }
  if (!icon || icon.isEmpty()) {
    icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  }
  tray = new Tray(icon);
  tray.setToolTip('MoeDesktopPet');
  // 左键单击：切换设置窗（已打开则关闭，否则创建/聚焦），与右键上下文菜单互不冲突。
  // 右键菜单（setContextMenu）仍保留「显示/隐藏、设置、置顶、退出」。
  tray.on('click', () => toggleSettingsWindow());
  updateTrayMenu();
}

/** 重建托盘菜单，保持「显示/隐藏」文案与「置顶」勾选状态实时同步 */
function updateTrayMenu() {
  if (!tray) return;

  const hasWindow = !!mainWindow && !mainWindow.isDestroyed();
  const visible = hasWindow && mainWindow.isVisible();
  const alwaysOnTop = hasWindow && mainWindow.isAlwaysOnTop();

  const menu = Menu.buildFromTemplate([
    {
      label: visible ? '隐藏' : '显示',
      click: () => toggleWindowVisible()
    },
    {
      // 与主窗口齿轮入口共用同一创建逻辑（C-SETTINGS-WINDOW-SHELL@1 单例）
      label: '设置',
      click: () => createOrFocusSettingsWindow()
    },
    {
      label: '置顶',
      type: 'checkbox',
      checked: alwaysOnTop,
      click: (item) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.setAlwaysOnTop(item.checked, ALWAYS_ON_TOP_LEVEL);
        if (!mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('pet:always-on-top-changed', item.checked);
        }
        updateTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => quitApp()
    }
  ]);

  tray.setContextMenu(menu);
}

// ---------------------------------------------------------------------------
// 退出
// ---------------------------------------------------------------------------
function quitApp() {
  isQuitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------
app.whenReady().then(() => {
  // Windows 系统通知需要稳定的 AppUserModelID（与 electron-builder 的 appId 一致），
  // 否则开发态 / 非快捷方式启动时 `new Notification().show()` 可能静默不显示。
  if (process.platform === 'win32') {
    try {
      app.setAppUserModelId('com.moedesktoppet.desktop');
    } catch (err) {
      console.warn('[main] 设置 AppUserModelID 失败（通知归属可能受影响）：', err && err.message);
    }
  }

  loadConfig();                 // 载入 userData/config.json（外部模型目录等，须在 ready 后）
  initPomodoroEngine();         // 番茄钟后端引擎（独立于任何窗口生命周期，R2.5）
  registerPetModelsProtocol();  // 注册 petmodels://（须在窗口加载前完成）
  ensureModelsDir();            // 确保外部模型目录与首份清单存在
  registerIpc();
  createWindow();
  createTray();

  app.on('activate', () => {
    // macOS：点击 Dock 图标时若无窗口则重建，否则唤回
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
});

// 托盘常驻：所有窗口关闭后不自动退出，仅由托盘「退出」或 pet:quit 结束进程
app.on('window-all-closed', () => {
  // 有意留空：阻止非 macOS 平台在窗口关闭时自动退出
});

app.on('before-quit', () => {
  isQuitting = true;
  // 停止后端 tick，避免退出过程中继续触发事件 / 通知
  if (pomodoroTimer) {
    clearInterval(pomodoroTimer);
    pomodoroTimer = null;
  }
});

// 防御性：未捕获异常不静默崩溃（便于定位前端/外壳问题）
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err);
});
// 仅供自动化断言使用的内部导出（Electron 运行时不读取该导出，无副作用）：
// 命名规则纯函数与扫描实现，便于在不弹窗的情况下做单元式断言。
module.exports = {
  sanitizeModelFolderName,
  detectCubismVersion,
  detectModelType,
  handleScanModelResources,
  handleImportModel,
  // 外部模型地址相关（便于自动化探针断言，无运行时副作用）
  scanExternalModels,
  readModelsManifest,
  getModelsDir: () => MODELS_DIR,
  getModelsParent: () => MODELS_PARENT,
  // 模型存放目录（importRoot）相关：命名纯函数与扫描（便于单元式断言）
  sanitizeModelName,
  isCubismMarker,
  isVersionSegment,
  stripTailSegments,
  stripCopySuffix,
  deriveBaseModelName,
  deriveDisplayName,
  resolveImportTargetDir,
  getEffectiveImportRoot,
  scanImportRootModels,
  /** 当前 importRoot（未设置为 null） */
  getImportRoot: () => (typeof IMPORT_ROOT === 'string' && IMPORT_ROOT ? IMPORT_ROOT : null),
  /** 返回全部外部地址（数组） */
  getExternalModels: () => EXTERNAL_MODELS.slice(),
  /** 返回第一个外部地址的 path（未设置时为 null，兼容旧接口） */
  getExternalModelsDir: () => (EXTERNAL_MODELS.length ? EXTERNAL_MODELS[0].path : null),
  /** 载入配置（探针可在改 config.json 后手动调用以验证迁移） */
  loadConfig,
  /**
   * 测试钩子：清空后设为单个外部地址 [{ id:'r1', path:dir }]（不写配置文件），
   * 供 headless 探针绕过系统目录对话框。保留原方法名以兼容既有验证脚本。
   */
  __setExternalModelsDir: (dir) => {
    EXTERNAL_MODELS = dir ? [{ id: 'r1', path: normalizeRootPath(dir) }] : [];
    return EXTERNAL_MODELS.slice();
  },
  /** 测试钩子：直接设置整个外部地址数组（不写配置文件） */
  __setExternalModels: (dirsArray) => {
    EXTERNAL_MODELS = normalizeRoots(dirsArray);
    return EXTERNAL_MODELS.slice();
  },
  /** 测试钩子：直接设置 importRoot（不写配置文件），返回生效值 */
  __setImportRoot: (dir) => {
    IMPORT_ROOT = typeof dir === 'string' && dir.trim() ? dir : null;
    return IMPORT_ROOT;
  },

  // —— 设置窗口 / 番茄钟 / 大模型（C-CONFIG@2 / C-LLM@1）——
  // 仅导出纯函数与只读快照，便于在不创建窗口的情况下做单元式断言；
  // 刻意不导出 readLlmSection（可能含明文 key）。
  /** 读取番茄钟时长配置节（纯函数） */
  readPomodoroSection,
  /** API Key 掩码（纯函数） */
  maskApiKey,
  /** `http(s)://` 合法性判定（纯函数） */
  isHttpUrl,
  /** 拼接 `{baseUrl}/chat/completions`（纯函数） */
  buildChatEndpoint,
  /** 错误文本脱敏 + 截断（纯函数） */
  sanitizeErrorDetail,
  /** 当前番茄钟运行态快照（只读） */
  getPomodoroSnapshot: () => pomodoroSnapshot(),
  /** 当前 LLM 配置视图（掩码；只读） */
  getLlmConfigView,
  // —— 大模型列模型 / 主题（C-LLM@2.2 / C-THEME@1）——
  /** 获取模型列表（可注入 baseUrl 覆盖；IO 探测用） */
  handleListLlmModels,
  /** 解析 /models 响应体为 id 列表（纯函数） */
  parseModelsFromResponse,
  /** 拼接 `{baseUrl}/models`（纯函数） */
  buildModelsEndpoint,
  /** 读取主题（缺失/非法 → 'dark'；不写盘） */
  readTheme,
  /** 写入主题（仅白名单；RMW 保留其它键） */
  applyTheme,
  /** 是否为合法主题值（纯函数） */
  isValidTheme,
  /** 是否已存在设置窗口（只读） */
  hasSettingsWindow: () => !!settingsWindow && !settingsWindow.isDestroyed(),
  /** 切换设置窗口（托盘左键：存在→关闭，不存在→创建/聚焦） */
  toggleSettingsWindow,

  // —— 角色设定 / 气泡样式（C-CHAT-PREFS@3 / C-SYSTEM-PROMPT@1）——
  // 导出纯函数与函数级入口，便于在临时 userData 下做归一化 / 严格 RMW 断言；
  // 不导出任何含 Key 的读取（chat 节不含 Key，安全）。
  /** 严格读取整份配置（缺失→{}；损坏/顶层非对象→null） */
  readConfigDocStrict,
  /** 读取 chat 节（归一化，宽松读，不写盘；systemPrompt 为原始值） */
  readChatSection,
  /** 写入 chat 节（严格 RMW） */
  writeChatSection,
  /** chat 配置视图（七字段归一化；systemPrompt 已按 uiLanguage 解析） */
  getChatPrefsView,
  /** 局部更新 chat 配置（白名单七字段合并 + 严格 RMW） */
  applyChatPrefs,
  /** 默认 chat 配置（新对象；systemPrompt 保留原始空串） */
  defaultChatPrefs,
  /** 内置默认系统提示词（只读字符串常量） */
  DEFAULT_SYSTEM_PROMPT_ZH,
  DEFAULT_SYSTEM_PROMPT_EN,
  /** 解析有效系统提示词（空/旧默认 → 按语言新默认；纯函数） */
  resolveSystemPrompt,
  /** 归一化函数（便于逐字段断言） */
  normalizePetName,
  normalizeSystemPrompt,
  normalizeBubbleColor,
  normalizeBubbleTextColor,
  normalizeBubbleStrokeColor,
  normalizeBubbleFontFamily,
  normalizeBubbleFontSize,
  normalizeStrokeWidth,
  normalizeChatSection,

  // —— UI 偏好 / 版本 / 字体 / 导出 / 文字样式窗 ——
  // （C-UI-PREFS@2 / C-APP-INFO@1 / C-FONT-LIST@1 / C-CHAT-EXPORT@1 / C-TEXT-STYLE-WINDOW@2）
  /** 读取 ui 节（归一化，宽松读，不写盘） */
  readUiSection,
  /** 归一化整份 ui 节（纯函数） */
  normalizeUiSection,
  /** 归一化界面语言（纯函数） */
  normalizeUiLanguage,
  /** UI 偏好视图（只读） */
  getUiPrefsView,
  /** 局部更新 UI 偏好（3 字段白名单 + 严格 RMW） */
  applyUiPrefs,
  /** 默认 UI 偏好（新对象） */
  defaultUiPrefs,
  /** 真实应用版本（失败回退 1.1.0） */
  getAppVersion,
  /** 内置默认字体列表（只读副本） */
  DEFAULT_SYSTEM_FONTS: DEFAULT_SYSTEM_FONTS.slice(),
  /** 字体注册表输出解析（纯函数） */
  parseFontRegistryOutput,
  /** 字体清单清洗（trim/去重/排序/截断，纯函数） */
  cleanSystemFontList,
  /** 列出系统字体（缓存 + 失败降级） */
  listSystemFonts,
  /** 归一化导出格式（纯函数） */
  normalizeChatExportFormat,
  /** 清洗导出文件名（纯函数） */
  sanitizeChatExportFileName,
  /** 校验导出入参（纯函数） */
  validateChatExportPayload,
  /** 保存聊天记录（保存对话框 + UTF-8 写文件） */
  saveChatExport,
  /** 是否已存在文字样式窗口（只读） */
  hasTextStyleWindow: () => !!textStyleWindow && !textStyleWindow.isDestroyed(),
  /** 打开文字样式窗口（单例） */
  openTextStyleWindow,
  /** 关闭文字样式窗口（幂等） */
  closeTextStyleWindow,

  // —— AI 记忆（C-MEMORY@1）：真实实现（userData/memory.json）——
  // 导出以便在临时 userData 下断言原子写 / 裁剪 / 损坏拒写；不导出正文以外的敏感信息。
  getMemoryPath,
  getMemoryStateView,
  setMemorySettings,
  appendMemoryItems,
  deleteMemoryItem,
  clearMemoryHistory,
  setMemorySummary,
  clearAllMemory,
  /** 归一化纯函数（便于逐字段断言） */
  normalizeMemoryHistoryLimit,
  normalizeMemorySummary,
  normalizeMemoryDoc,
  defaultMemoryStateView,

  // —— 检查更新 / 外链（C-UPDATE-CHECK@1 / C-EXTERNAL-LINK@1）——
  checkLatestRelease,
  parseTagFromLocation,
  parseSemver,
  compareSemver,
  isAllowedExternalUrl,
  openExternalUrl,
  UPDATE_RELEASES_LATEST_URL,
  EXTERNAL_URL_ALLOWED_PREFIX,

  /** 是否已存在聊天输入条窗口（只读） */
  hasChatInputWindow: () => !!chatInputWindow && !chatInputWindow.isDestroyed(),
  /** 创建系统托盘（仅测试钩子：可用 fake Tray 断言左键 toggle 与右键菜单） */
  createTray,
  /** 聊天总线转发（窗口缺失静默；仅测试钩子，无副作用） */
  sendChatInput,
  reportChatResult,
  reportChatLog
};