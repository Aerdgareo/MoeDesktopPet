# MoeDesktopPet · 跨平台桌面宠物

基于 **Electron + pixi-live2d-display** 的桌面宠物：透明、无边框、置顶、鼠标逐区穿透；支持 Live2D Cubism 2/4 模型，可视线跟随、拖拽、点击反应，模型放在外部文件夹即可随时增删。跨平台支持 **Windows / Linux / macOS**，就绪包见 [Releases](https://github.com/Aerdgareo/MoeDesktopPet/releases)，下载即用。

---

## 食用方法

| 平台 | 安装包 |
|---|---|
| Windows x64 | `MoeDesktopPet.Setup.x.y.z.x64.exe`（Inno，默认安装到 `D:\MoeDesktopPet`） |
| Windows x86 | `MoeDesktopPet.Setup.x.y.z.x86.exe` |
| Linux | `MoeDesktopPet-x.y.z.AppImage` / `moe-desktop-pet-web_x.y.z_amd64.deb` |
| macOS | `MoeDesktopPet-x.y.z.dmg`（Intel）/ `MoeDesktopPet-x.y.z-arm64.dmg`（Apple 芯片） |

- **获取模型**：同一 Release 附带的 `MoeDesktopPet-Models-Setup.exe`。Windows 双击安装（自动定位主程序目录并导入 `models\`）；Linux/macOS 用压缩软件打开提取模型即可。
- **加载模型**：启动后打开 **设置 → 外部模型文件夹** 选择模型目录（可多个，增删即时生效）；入口为 `.model3.json`（Cubism 4）或 `.model.json`（Cubism 2）。

## Tauri 版（绿色版，仅 Windows）
另提供 **Tauri v2 外壳**（分支 `tauri`），单文件免安装，模型目录为 exe 同级 `models/`；下载见 Releases 的 `MoeDesktopPet-Tauri-*.exe`。

## 功能特性
- **桌面宠物**：透明 / 无边框 / 置顶，**鼠标逐区穿透**（仅人物与设置面板可点）；支持 Live2D Cubism 2/4，视线跟随、拖拽、点击反应、待机动作
- **AI 对话**：双击角色打开聊天输入框（可关闭），可配置模型 / API；内置「妹系」角色预设（中英，可编辑）
- **对话记忆**：本地保存对话历史与长期记忆，可开关、限条数、清空（含隐私提示）
- **个性化**：设置窗「文字样式」页调文字色 / 描边色 / 字号 / 描边宽度 / 字体 / 实时预览；气泡默认白字黑边（字幕风）
- **外观与特效**：外部模型文件夹（可多个）、缩放（10%–300%）、模型切换、表情 / 动作、全屏特效（雨 / 雪 / 樱花 / 群星 / 音符）+ 音效
- **便捷**：托盘左键切换设置窗、检查更新（GitHub Releases）、作者主页；Windows 默认安装到 `D:\MoeDesktopPet`

## 模型
仓库随附一组角色模型（`web/models/`，共 24 个，已登记于 `models.json`；**版权归各自原作者**，许可与再分发要求见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）。也可通过「外部模型文件夹」加载任意磁盘位置的模型。

## 许可与第三方
- 源码：**GPL-3.0-or-later**（见 [LICENSE](LICENSE)）；分发二进制须同时提供对应源码。
- 运行依赖/素材**不受 GPL 约束**，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)（Live2D 内核专有许可；角色模型版权归原作者；雨声为 CC0-1.0）。

## 致谢
- Live2D Cubism · pixi-live2d-display · PixiJS · Electron
- Cutiei/-live2d、morettt/my-neuro、玄宝酱（B站 space.bilibili.com/131661224）提供的资源/模型支持

---

## 源码版（开发者）

> 想从源码构建、二次开发或自行打包——看这一节。普通用户无需阅读。

### 环境要求
- Node.js ≥ 18（推荐 20），npm
- 无需联网运行（运行时库已本地化到 `web/vendor/`）

### 首次准备：拉取运行时库（Live2D 内核）
本仓库**不随附** Live2D Cubism 内核（专有许可，见 `THIRD-PARTY-NOTICES.md`）。首次开发/构建前执行：
```bash
npm run fetch-vendor      # 下载 live2dcubismcore.min.js / live2d.min.js 到 web/vendor/
```
（`pixi.min.js`、`pixi-live2d-display.min.js` 为 MIT，已随仓库提供。）

### 本地开发运行
```bash
npm install
npm start
```
> 若终端设置了 `ELECTRON_RUN_AS_NODE`，请先清除：`env -u ELECTRON_RUN_AS_NODE npm start`

### 打包
```bash
npm run dist                 # 当前平台
npx electron-builder --win   # Windows (nsis)
npx electron-builder --linux AppImage deb
npx electron-builder --mac dmg      # 需在 macOS 上执行
```
> **跨平台注意**：本发布仓库的 `package.json` **已移除** `build.electronDist`（该离线构建项仅保留在开发仓库）。如需在本机离线 Windows 构建，请在开发仓库操作；本仓库 CI 由 electron-builder 自行下载对应 Electron。macOS dmg **必须在 macOS 上**构建。

---
