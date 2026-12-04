/**
 * i18n.pomodoro.js —— 「番茄钟」页签消息资源（C-I18N@1 消费侧）
 *
 * 职责：
 *  - 仅注册 `pomodoro.*` 前缀消息（zh + en），供 `settings/pomodoroTab.js` 使用；
 *  - 不实现 i18n 逻辑；缺失 key 时由调用方回退内置中文（不抛错）。
 *
 * 由 `settings/pomodoroTab.js` 在入口处静态 import 一次（幂等注册）。
 */

import { registerMessages } from '../i18n/index.js';

const MESSAGES = {
  zh: {
    'pomodoro.workLabel': '工作时长（分钟，1–180）',
    'pomodoro.breakLabel': '休息时长（分钟，1–60）',
    'pomodoro.save': '保存时长',
    'pomodoro.start': '开始',
    'pomodoro.pause': '暂停',
    'pomodoro.reset': '重置',

    'pomodoro.phase.idle': '待开始',
    'pomodoro.phase.work': '专注中',
    'pomodoro.phase.workPaused': '专注（已暂停）',
    'pomodoro.phase.break': '休息中',
    'pomodoro.phase.breakPaused': '休息（已暂停）',

    'pomodoro.saveOk': '已保存时长配置',
    'pomodoro.saveFail': '保存失败：后端拒绝了该配置',
    'pomodoro.unavailable': '番茄钟不可用：后端未提供计时能力',
    'pomodoro.statusIdle': '设置时长后点击「开始」进入专注',
    'pomodoro.invalidWork': '工作时长须为 1–180 的整数',
    'pomodoro.invalidBreak': '休息时长须为 1–60 的整数',
    'pomodoro.saveError': '保存失败：{error}',
    'pomodoro.startError': '开始失败：{error}',
    'pomodoro.pauseError': '暂停失败：{error}',
    'pomodoro.resetError': '重置失败：{error}',

    'pomodoro.workDone': '专注完成，休息一下吧',
    'pomodoro.breakDone': '休息结束，开始下一轮专注吧',
    'pomodoro.stageDone': '本阶段已完成'
  },
  en: {
    'pomodoro.workLabel': 'Work length (minutes, 1–180)',
    'pomodoro.breakLabel': 'Break length (minutes, 1–60)',
    'pomodoro.save': 'Save durations',
    'pomodoro.start': 'Start',
    'pomodoro.pause': 'Pause',
    'pomodoro.reset': 'Reset',

    'pomodoro.phase.idle': 'Ready',
    'pomodoro.phase.work': 'Focusing',
    'pomodoro.phase.workPaused': 'Focus (paused)',
    'pomodoro.phase.break': 'On break',
    'pomodoro.phase.breakPaused': 'Break (paused)',

    'pomodoro.saveOk': 'Durations saved',
    'pomodoro.saveFail': 'Save failed: the backend rejected the configuration',
    'pomodoro.unavailable': 'Pomodoro unavailable: the backend provides no timer',
    'pomodoro.statusIdle': 'Set durations, then click Start to focus',
    'pomodoro.invalidWork': 'Work length must be an integer between 1 and 180',
    'pomodoro.invalidBreak': 'Break length must be an integer between 1 and 60',
    'pomodoro.saveError': 'Save failed: {error}',
    'pomodoro.startError': 'Start failed: {error}',
    'pomodoro.pauseError': 'Pause failed: {error}',
    'pomodoro.resetError': 'Reset failed: {error}',

    'pomodoro.workDone': 'Focus session complete — take a break',
    'pomodoro.breakDone': 'Break over — start the next focus session',
    'pomodoro.stageDone': 'This stage is complete'
  }
};

// 模块加载即注册（ESM 缓存保证只执行一次）
registerMessages(MESSAGES);

export { MESSAGES as POMODORO_MESSAGES };
export default MESSAGES;