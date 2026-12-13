/**
 * i18n.general.js —— 「通用」页签消息资源（T2 / C-I18N@1 消费侧）
 *
 * 职责：
 *  - 仅向 i18n 核心注册 `general.*` 前缀消息（zh + en），不实现 i18n 逻辑；
 *  - 由 ui/settingsPanel.js、ui/globalEffectsPanel.js 在入口处 import 一次，
 *    保证 registerMessages 在 applyI18n 之前完成。
 *
 * 约束：
 *  - 文案 key 前缀固定为 `general.`，避免与 settings./llm./pomodoro./textStyle./chatInput. 冲突；
 *  - 缺失 key 时调用方回退原中文，本文件不抛错；
 *  - 不改任何业务逻辑，仅提供消息表。
 */

import { registerMessages } from '../i18n/index.js';

/**
 * 通用页消息表。
 * - `general.effects.*` 覆盖 C-GLOBAL-EFFECTS-PANEL@2 契约列出的固定 key；
 * - 其余 key 覆盖通用页主要区块标题、模型列表/导入/删除/退出等按钮与状态。
 */
const MESSAGES = {
  zh: {
    // —— 面板外壳 ——
    'general.panel.title': '桌宠设置',
    'general.panel.ariaLabel': '桌宠设置',
    'general.panel.close': '关闭设置面板',
    'general.panel.open': '打开设置面板',

    // —— 缩放 / 透明度 ——
    'general.scale': '缩放',
    'general.alpha': '透明度',

    // —— 模型列表 ——
    'general.models.title': '模型',
    'general.models.refresh': '刷新',
    'general.models.refreshTitle': '重新扫描模型目录并刷新列表',
    'general.models.refreshing': '刷新中…',
    'general.models.refreshed': '模型列表已刷新',
    'general.models.refreshFailed': '刷新失败：',
    'general.models.empty': '暂无可用模型',
    'general.models.unnamed': '未命名模型',
    'general.models.switching': '正在切换：{name}…',
    'general.models.current': '当前模型：{name}',
    'general.models.externalBadge': '外源',
    'general.models.addInstanceTitle': '以新实例显示（最多 {max} 个）',
    'general.models.adding': '正在以新实例显示：{name}…',
    'general.models.addFailed': '新增实例失败：{error}',
    'general.models.delete': '删除',
    'general.models.confirmDelete': '确认删除',
    'general.models.deleteTitle': '删除模型：{name}（会彻底删除模型存放路径中的本地文件，不可恢复）',
    'general.models.deleteWarn': '注意：确认后会彻底删除本地文件（不可恢复）：{name}',
    'general.models.sourceLocal': '内置模型（随程序分发，不可删除）',
    'general.models.sourceDemo': '演示模型（联网加载，不可删除）',
    'general.models.sourceImported': '已导入到程序 models/（可删除：会彻底删除该目录下的本地文件）',
    'general.models.sourceExternal': '外源：外部文件夹引用（不随程序分发，不可删除；请在外部文件夹中管理）',
    'general.models.sourceUnknown': '该模型不可删除（仅“导入到程序 models/”的模型可删）',

    // —— 表情 / 姿势循环切换 ——
    'general.expression.title': '表情',
    'general.expression.next': '切换表情',
    'general.expression.empty': '当前模型无表情数据',
    'general.pose.title': '姿势/动作',
    'general.pose.next': '切换姿势/动作',
    'general.pose.empty': '当前模型无动作数据',
    'general.cycle.selected': '{title}：{name}',
    'general.cycle.chosen': '已选择',
    'general.cycle.switched': '已切换',
    'general.cycle.emptyOption': '（无）',
    'general.cycle.selectAria': '{title}选择列表',
    'general.cycle.selectTitle': '选择{title}',

    // —— 窗口开关 ——
    'general.window.alwaysOnTop': '窗口置顶',
    'general.window.penetrate': '鼠标穿透（悬停命中模型/面板才可点）',
    'general.window.autostart': '开机自启',
    'general.window.autostartUnsupported': '当前外壳不支持开机自启',
    'general.window.autostartOn': '已开启开机自启',
    'general.window.autostartOff': '已关闭开机自启',
    'general.window.autostartFailed': '设置开机自启失败',

    // —— 操作按钮 ——
    'general.actions.import': '导入模型',
    'general.actions.importUnsupported': '当前外壳不支持导入',
    'general.actions.quit': '退出',
    'general.status.ready': '就绪',
    'general.status.importPrompt': '请选择 Live2D 模型（文件夹或入口文件）…',

    // —— 外部模型文件夹 ——
    'general.ext.title': '外部模型文件夹',
    'general.ext.count': '{count} 个',
    'general.ext.countZero': '0 个',
    'general.ext.pick': '选择外部模型文件夹',
    'general.ext.view': '查看外部模型地址',
    'general.ext.add': '添加外部模型文件夹',
    'general.ext.unsupported': '当前外壳不支持外部模型文件夹',
    'general.ext.empty': '未添加外部模型文件夹',
    'general.ext.selecting': '请选择外部模型文件夹…',
    'general.ext.pickFailed': '选择外部模型文件夹失败',
    'general.ext.canceled': '已取消选择',
    'general.ext.added': '已添加外部模型文件夹（共 {count} 个）',
    'general.ext.delete': '删除',
    'general.ext.deleteFailed': '删除外部地址失败',
    'general.ext.deleted': '已删除外部地址：{path}',
    'general.ext.invalidPath': '（无效路径）',
    'general.ext.deleteTitle': '删除该外部地址：{path}',
    'general.ext.deleteTitleNoPath': '删除该外部地址',

    // —— 重置模型位置 ——
    'general.reset': '重置模型位置',
    'general.resetTitle': '将人物恢复到默认位置（底部居中）',

    // —— 全局特效（C-GLOBAL-EFFECTS-PANEL@2 固定 key）——
    'general.effects.title': '全局特效',
    'general.effects.toggle': '全局特效',
    'general.effects.type': '类型',
    'general.effects.rain': '雨',
    'general.effects.none': '无',
    'general.effects.snow': '雪',
    'general.effects.sakura': '樱花',
    'general.effects.stars': '群星',
    'general.effects.notes': '音符',
    'general.effects.level': '雨量',
    'general.effects.sound': '雨声',
    'general.effects.unavailable.rain': '雨效模块不可用',
    'general.effects.unavailable.effects': '氛围特效模块不可用',

    // 补充：雨量档位 / 提示 / 不可用总提示（T2 额外覆盖，属 `general.` 前缀）
    'general.effects.level.light': '小雨',
    'general.effects.level.moderate': '中雨',
    'general.effects.level.heavy': '大雨',
    'general.effects.level.thunder': '雷雨',
    'general.effects.hint': '',
    'general.effects.unavailable.all': '全局特效模块不可用',
    'general.effects.failPrefix': '特效操作失败：',
    'general.effects.toggleTitle': '开启或关闭全局特效',
    'general.effects.kindTitle': '选择全局特效类型',
    'general.effects.kindAria': '类型选择列表',
    'general.effects.levelTitle': '选择下雨的雨量档位',
    'general.effects.levelAria': '雨量选择列表',
    'general.effects.soundTitle': '开启或关闭雨声音效',

    // —— 已显示模型区块（ui/instancePanel.js）——
    'general.instance.title': '已显示模型',
    'general.instance.countTitle': '当前显示数量 / 上限',
    'general.instance.empty': '尚未显示任何模型',
    'general.instance.remove': '移除',
    'general.instance.confirmRemove': '确认移除',
    'general.instance.removeHint': '仅从窗口移除，不删除模型文件',
    'general.instance.removeDone': '已从窗口移除：{name}（不删除模型文件）',
    'general.instance.removeFailed': '移除失败：{error}',
    'general.instance.switched': '已切换到：{name}',
    'general.instance.itemTitle': '{name}（模型 {index}）\n点击切换到此模型',
    'general.instance.removeTitle': '仅从窗口移除「{name}」（不删除模型文件）',

    // —— 模型存放目录区块（ui/importRootPanel.js）——
    'general.importRoot.title': '模型存放目录',
    'general.importRoot.defaultPath': '默认（程序目录 models/）',
    'general.importRoot.pickUnset': '选择模型存放目录',
    'general.importRoot.pickSet': '更改模型存放目录',
    'general.importRoot.clear': '恢复默认',
    'general.importRoot.hintUnset': '未设置：导入的模型将保存到程序目录 models/。注意：删除模型会彻底删除该目录下的本地文件（不可恢复）',
    'general.importRoot.hintSet': '导入的模型将保存到该目录下的子文件夹。注意：删除模型会彻底删除该目录下的本地文件（不可恢复）',
    'general.importRoot.hintUnsupported': '当前外壳不支持设置模型存放目录',
    'general.importRoot.pickTitle': '选择导入模型的保存目录',
    'general.importRoot.clearTitle': '清除自定义导入目录，恢复默认落点',
    'general.importRoot.pickFailed': '设置模型存放目录失败：{error}',
    'general.importRoot.clearFailed': '恢复默认导入位置失败：{error}'
  },
  en: {
    // —— Panel shell ——
    'general.panel.title': 'Pet Settings',
    'general.panel.ariaLabel': 'Pet settings',
    'general.panel.close': 'Close settings panel',
    'general.panel.open': 'Open settings panel',

    // —— Scale / opacity ——
    'general.scale': 'Scale',
    'general.alpha': 'Opacity',

    // —— Model list ——
    'general.models.title': 'Models',
    'general.models.refresh': 'Refresh',
    'general.models.refreshTitle': 'Rescan model folders and refresh the list',
    'general.models.refreshing': 'Refreshing…',
    'general.models.refreshed': 'Model list refreshed',
    'general.models.refreshFailed': 'Refresh failed: ',
    'general.models.empty': 'No models available',
    'general.models.unnamed': 'Unnamed model',
    'general.models.switching': 'Switching to: {name}…',
    'general.models.current': 'Current model: {name}',
    'general.models.externalBadge': 'External',
    'general.models.addInstanceTitle': 'Show as a new instance (max {max})',
    'general.models.adding': 'Adding new instance: {name}…',
    'general.models.addFailed': 'Failed to add instance: {error}',
    'general.models.delete': 'Delete',
    'general.models.confirmDelete': 'Confirm delete',
    'general.models.deleteTitle': 'Delete model: {name} (permanently deletes local files in the model folder, cannot be undone)',
    'general.models.deleteWarn': 'Warning: confirming will permanently delete local files: {name}',
    'general.models.sourceLocal': 'Built-in model (bundled, cannot be deleted)',
    'general.models.sourceDemo': 'Demo model (loaded online, cannot be deleted)',
    'general.models.sourceImported': 'Imported into the app models/ folder (deletable: permanently deletes local files in that folder)',
    'general.models.sourceExternal': 'External: referenced from an external folder (not bundled, cannot be deleted; manage it in that folder)',
    'general.models.sourceUnknown': 'This model cannot be deleted (only models imported into the app models/ folder can be deleted)',

    // —— Expression / pose cycle ——
    'general.expression.title': 'Expression',
    'general.expression.next': 'Next expression',
    'general.expression.empty': 'This model has no expressions',
    'general.pose.title': 'Pose/Motion',
    'general.pose.next': 'Next pose/motion',
    'general.pose.empty': 'This model has no motions',
    'general.cycle.selected': '{title}: {name}',
    'general.cycle.chosen': 'Selected',
    'general.cycle.switched': 'Switched',
    'general.cycle.emptyOption': '(None)',
    'general.cycle.selectAria': '{title} selection list',
    'general.cycle.selectTitle': 'Select {title}',

    // —— Window switches ——
    'general.window.alwaysOnTop': 'Always on top',
    'general.window.penetrate': 'Click-through (only the model/panel under the cursor is clickable)',
    'general.window.autostart': 'Launch at login',
    'general.window.autostartUnsupported': 'This shell does not support launch at login',
    'general.window.autostartOn': 'Launch at login enabled',
    'general.window.autostartOff': 'Launch at login disabled',
    'general.window.autostartFailed': 'Failed to change launch-at-login setting',

    // —— Action buttons ——
    'general.actions.import': 'Import model',
    'general.actions.importUnsupported': 'Import is not supported by this shell',
    'general.actions.quit': 'Quit',
    'general.status.ready': 'Ready',
    'general.status.importPrompt': 'Choose a Live2D model (folder or entry file)…',

    // —— External model folders ——
    'general.ext.title': 'External model folders',
    'general.ext.count': '{count}',
    'general.ext.countZero': '0 folders',
    'general.ext.pick': 'Choose external model folder',
    'general.ext.view': 'View external model folders',
    'general.ext.add': 'Add external model folder',
    'general.ext.unsupported': 'External model folders are not supported by this shell',
    'general.ext.empty': 'No external model folders added',
    'general.ext.selecting': 'Choose an external model folder…',
    'general.ext.pickFailed': 'Failed to choose the external model folder',
    'general.ext.canceled': 'Selection canceled',
    'general.ext.added': 'Added external model folder(s) ({count})',
    'general.ext.delete': 'Delete',
    'general.ext.deleteFailed': 'Failed to remove the external folder',
    'general.ext.deleted': 'Removed external folder: {path}',
    'general.ext.invalidPath': '(invalid path)',
    'general.ext.deleteTitle': 'Remove this external folder: {path}',
    'general.ext.deleteTitleNoPath': 'Remove this external folder',

    // —— Reset model position ——
    'general.reset': 'Reset model position',
    'general.resetTitle': 'Restore the character to its default position (bottom center)',

    // —— Global effects (C-GLOBAL-EFFECTS-PANEL@2 fixed keys) ——
    'general.effects.title': 'Global Effects',
    'general.effects.toggle': 'Global Effects',
    'general.effects.type': 'Type',
    'general.effects.rain': 'Rain',
    'general.effects.none': 'None',
    'general.effects.snow': 'Snow',
    'general.effects.sakura': 'Sakura',
    'general.effects.stars': 'Stars',
    'general.effects.notes': 'Notes',
    'general.effects.level': 'Rain intensity',
    'general.effects.sound': 'Rain sound',
    'general.effects.unavailable.rain': 'Rain module unavailable',
    'general.effects.unavailable.effects': 'Effects module unavailable',

    // Extras: rain levels / hints / overall unavailable (T2 additions)
    'general.effects.level.light': 'Light rain',
    'general.effects.level.moderate': 'Moderate rain',
    'general.effects.level.heavy': 'Heavy rain',
    'general.effects.level.thunder': 'Thunderstorm',
    'general.effects.hint': '',
    'general.effects.unavailable.all': 'Global effects module unavailable',
    'general.effects.failPrefix': 'Effect operation failed: ',
    'general.effects.toggleTitle': 'Enable or disable global effects',
    'general.effects.kindTitle': 'Choose the global effect type',
    'general.effects.kindAria': 'Type selection list',
    'general.effects.levelTitle': 'Choose the rain intensity',
    'general.effects.levelAria': 'Rain intensity selection list',
    'general.effects.soundTitle': 'Enable or disable rain sound',

    // —— Displayed models section (ui/instancePanel.js) ——
    'general.instance.title': 'Displayed models',
    'general.instance.countTitle': 'Displayed count / limit',
    'general.instance.empty': 'No models displayed yet',
    'general.instance.remove': 'Remove',
    'general.instance.confirmRemove': 'Confirm remove',
    'general.instance.removeHint': 'Removes from the window only; model files are not deleted',
    'general.instance.removeDone': 'Removed from window: {name} (model files kept)',
    'general.instance.removeFailed': 'Remove failed: {error}',
    'general.instance.switched': 'Switched to: {name}',
    'general.instance.itemTitle': '{name} (model {index})\nClick to switch to this model',
    'general.instance.removeTitle': 'Remove "{name}" from the window only (model files kept)',

    // —— Model storage folder section (ui/importRootPanel.js) ——
    'general.importRoot.title': 'Model storage folder',
    'general.importRoot.defaultPath': 'Default (app models/ folder)',
    'general.importRoot.pickUnset': 'Choose model storage folder',
    'general.importRoot.pickSet': 'Change model storage folder',
    'general.importRoot.clear': 'Restore default',
    'general.importRoot.hintUnset': 'Not set: imported models are saved to the app models/ folder. Note: deleting a model permanently deletes its local files (cannot be undone)',
    'general.importRoot.hintSet': 'Imported models are saved to a subfolder of this folder. Note: deleting a model permanently deletes its local files (cannot be undone)',
    'general.importRoot.hintUnsupported': 'This shell does not support choosing the model storage folder',
    'general.importRoot.pickTitle': 'Choose the folder where imported models are saved',
    'general.importRoot.clearTitle': 'Clear the custom import folder and restore the default location',
    'general.importRoot.pickFailed': 'Failed to set the model storage folder: {error}',
    'general.importRoot.clearFailed': 'Failed to restore the default import location: {error}'
  }
};

// 模块加载即注册；重复 import 不会重复注册（ESM 缓存）。
registerMessages(MESSAGES);

export { MESSAGES as GENERAL_MESSAGES };
export default MESSAGES;