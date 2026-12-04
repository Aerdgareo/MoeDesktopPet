/**
 * i18n.main.js —— 主桌宠窗口消息资源（C-I18N@1 消费侧）
 *
 * 职责：
 *  - 仅向 i18n 核心注册主窗口使用的 `startupHint.*` / `main.*` 消息（zh + en）；
 *  - 由 `web/src/main.js` 在入口处静态 import 一次，保证 registerMessages 早于
 *    `initI18n()` / `applyI18n()` 执行；
 *  - 不实现 i18n 逻辑，不读写任何存储（语言真源仍是 config.json.ui.uiLanguage）。
 *
 * 覆盖文案：
 *  - 启动使用提示（双击角色 / 不再显示 / 关闭）；
 *  - 气泡与聊天状态（桌宠未就绪 / 导出结果）；
 *  - 主窗口启动失败提示。
 */

import { registerMessages } from './i18n/index.js';

const MESSAGES = {
  zh: {
    // —— 启动使用提示（R3）——
    'startupHint.tip': '双击角色可弹出聊天窗',
    'startupHint.checkbox': '不再显示',
    'startupHint.close': '关闭启动提示',

    // —— 主窗口状态 / 聊天 ——
    'main.settings.tooltip': '打开设置窗口',
    'main.notReady': '桌宠未就绪',
    'main.chat.sending': '聊天进行中',
    'main.boot.failed': '桌宠前端启动失败：{error}',

    // —— 聊天记录导出（R9，主窗口负责构建内容并调用保存）——
    'main.export.empty': '暂无聊天记录',
    'main.export.success': '聊天记录已导出',
    'main.export.successPath': '聊天记录已导出：{path}',
    'main.export.canceled': '已取消导出',
    'main.export.failed': '导出失败',
    'main.export.unsupported': '当前环境不支持导出'
  },
  en: {
    // —— Startup hint (R3) ——
    'startupHint.tip': 'Double-click the character to open the chat window',
    'startupHint.checkbox': "Don't show again",
    'startupHint.close': 'Close startup hint',

    // —— Main window status / chat ——
    'main.settings.tooltip': 'Open settings',
    'main.notReady': 'Pet not ready',
    'main.chat.sending': 'A chat is in progress',
    'main.boot.failed': 'Pet frontend failed to start: {error}',

    // —— Chat history export (R9) ——
    'main.export.empty': 'No chat history',
    'main.export.success': 'Chat history exported',
    'main.export.successPath': 'Chat history exported: {path}',
    'main.export.canceled': 'Export canceled',
    'main.export.failed': 'Export failed',
    'main.export.unsupported': 'Export is not supported here'
  }
};

// 模块加载即注册（ESM 缓存保证只执行一次）
registerMessages(MESSAGES);

export { MESSAGES as MAIN_MESSAGES };
export default MESSAGES;