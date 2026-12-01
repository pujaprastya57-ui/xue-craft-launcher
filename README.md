# xue Craft launcher

当前最新版本：v1.6.7

> ⚠️ **重要：v1.6.3 及更早版本已停止更新，请升级到 v1.6.7。**
> v1.5.8 及更早版本已全部停止使用并下架（发行版与代码标签均已从 GitHub 删除，官网不再提供下载）；v1.5.9 与 v1.6.0 仅作 GitHub 归档保留，官网不再提供。v1.6.0 及更早版本的在线更新与导入更新包会报"未找到 app.asar"（Electron 把 `.asar` 路径当成压缩包目录），已在 v1.6.1 修复。v1.6.2 及更早版本点击"立即重启并更新"后不会重启、版本也不会变化（更新助手随主进程一起被结束），已在 v1.6.3 修复。这些旧版无法通过更新包自行升级，请直接下载 v1.6.7 安装版覆盖安装一次，账号与游戏会自动保留。v1.6.4 起安装版与数据目录统一到安装盘根目录的 `xclcore` 文件夹中，旧数据首次启动自动迁移。v1.6.5 起下载游戏文件时官方源 5 秒无响应会自动切换到镜像源。v1.6.6 起资源中心的整合包、光影、资源包与数据包标题和简介会自动翻译成中文；v1.6.7 起翻译前会先用 CFPA 词典对齐标准译名，Forge、Fabric 等专有名词与资源标题保留英文。

基于 Electron 的第三方非官方 Minecraft Windows 启动器，提供微软正版账号登录、游戏版本管理、加载器安装、Modrinth 资源检索与整合包更新等功能。

[下载最新发行版](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/latest) · [查看 v1.6.7 发布说明](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/tag/v1.6.7) · [☕ 爱发电支持](https://ifdian.net/a/nxueingnb)

## 功能

- 微软正版账号登录、账号切换与皮肤头像显示
- Minecraft 原版全版本下载、版本隔离与 Java 环境管理
- Fabric、Forge、NeoForge 加载器安装
- Modrinth Mod、整合包、资源包、光影与数据包检索，支持中文检索词；资源简介自动翻译为中文，并优先用 CFPA 词典对齐标准译名（CC BY-NC-SA 4.0），Forge、Fabric 等专有名词保留英文
- 拖入 `.mrpack` 整合包原地更新，保留存档、日志等用户数据
- 安装与下载任务互斥，避免游戏文件未就绪时重复启动
- 下载期间显示 Windows 任务栏进度
- 下载游戏清单、版本文件、依赖库、资源与 Java 时，Mojang 官方源 5 秒无响应自动切换 BMCLAPI 镜像源，本次运行中后续文件直接优先走镜像
- 启动器在线增量更新：只下载约 2-3 MB 的更新包，GitHub 优先，5 秒无响应自动切换官网
- 更新只替换程序文件，Minecraft 数据（`minecraft/`）与登录数据（`login/`）全程保留，重启后自动重新识别加载
- 设置页支持导入官网下载的增量更新包（zip），自动校验并重启替换，无需手动覆盖文件
- 修复更新时旧更新包被占用导致的 EBUSY 错误，以及 `app.asar` 被误判为压缩包目录导致更新包校验失败的问题
- 导入启动器安装包进行原地覆盖升级
- 绿色化运行：账号、存档、游戏文件与全部缓存都写在安装盘 `xclcore` 下的数据文件夹，不写注册表、不污染其他目录
- 内置服务条款、隐私政策、个人信息清单和三方信息共享清单

## 下载与使用

### 安装版（推荐）

下载 `xueCraft-Setup-1.6.7.exe`，运行后按照安装向导操作。安装版默认安装到 `<盘符>:\xclcore\xue Craft launcher`（升级时沿用原安装盘符），支持桌面快捷方式、开始菜单快捷方式和自定义安装目录。

**数据与程序统一在 xclcore 下**：安装版的数据目录为 `<安装盘符>:\xclcore\xueCraft`，与程序目录互为兄弟，内部再分为 `minecraft`（游戏数据）与 `login`（登录数据）两个独立文件夹。例如安装到 `H:\xclcore\xue Craft launcher`，数据就在 `H:\xclcore\xueCraft`。若 xclcore 不可写，会依次尝试安装目录旁的 `xueCraft`，最后回退到 `%APPDATA%\xueCraft-data`。首次启动会自动把旧版本散落在各处的数据迁移到新目录。

### 便携版

下载 `xueCraft-1.6.7-portable.exe`，无需安装即可运行。数据保存在该 exe 所在文件夹的 `xueCraft` 子目录中，与安装版结构一致，适合放在 U 盘或移动硬盘随身携带。

首次启动时需要阅读并同意内置法律与隐私条款。v1.6.3 及更早版本已停止更新，请直接运行 v1.6.7 安装版覆盖安装，无需先卸载旧版。

### 在线更新

在「设置 → 启动器更新」可手动检测更新，默认启动时也会自动检测。发现新版本会先询问，确认后才下载。

- 更新包只包含启动器程序文件（`app.asar`，约 2-3 MB），不下载游戏版本、资源、存档或完整安装包。
- 更新过程只替换 `resources\app.asar`，不会修改、删除或覆盖 `minecraft` 与 `login` 文件夹；程序重启后会自动重新扫描并加载这两个文件夹中的原有数据。
- 更新源优先 GitHub；超过 5 秒无响应自动切换到官网 `https://www.xclcore.com/updates/`。
- 下载完成后立即重启即可完成替换；账号、存档与设置不会丢失。
- 在线更新失败时，可从官网下载增量更新包，在「设置 → 启动器更新 → 导入更新包」选择该 zip，启动器会自动校验并重启替换，无需手动解压或覆盖文件（该功能在 v1.6.1 及以后版本可用）。
- 便携版不支持原地覆盖，会引导打开官网下载完整安装包。

## 本地开发

### 环境要求

- Windows 10/11 x64
- Node.js 22 或更高版本
- npm

### 安装与启动

```powershell
npm install
npm start
```

### 检查与构建

```powershell
# 核心模块自检
npm run selftest

# Electron 界面冒烟测试
npm run smoke

# 构建 NSIS 安装版与便携版
npm run dist

# 更新内置 CFPA 术语表（先下载 Dict-Mini.json）
npm run cfpa-dict -- <Dict-Mini.json 路径>
```

术语数据来自 [CFPATools/i18n-dict](https://github.com/CFPATools/i18n-dict)（由 [CFPAOrg/Minecraft-Mod-Language-Package](https://github.com/CFPAOrg/Minecraft-Mod-Language-Package) 的 zh_cn 翻译整理），采用 CC BY-NC-SA 4.0 许可，生成结果位于 `src/main/cfpa-dict.json`。

构建结果默认输出到 `dist/`。`node_modules/`、`dist/`、日志和本地环境文件已通过 `.gitignore` 排除。

## 目录结构

```text
src/main/       主进程、游戏安装、账号登录、下载与更新逻辑
src/preload/    主进程与渲染进程之间的安全桥接
src/renderer/   界面、样式、中文资源词典与法律文本
scripts/        自检与图标处理脚本
build/          安装包图标等构建资源
```

## 用户数据

账号、配置、游戏版本、存档、Java 运行时以及全部缓存都不会写进安装目录，而是统一放在旁边独立的数据文件夹：

```text
<安装目录的上一级>\xueCraft    安装版：默认位置（上一级不可写时改用 %APPDATA%\xueCraft-data）
<安装目录的上一级>\xueCraft-data  安装版：安装目录本身叫 xueCraft 时改用此目录
<exe 所在目录>\data            便携版：与 exe 同级
```

目录结构示例（安装到 `D:\Games\xueCraft launcher`）：

```text
D:\Games\
├─ xueCraft launcher\           安装目录（只有程序主体）
│  ├─ xue Craft launcher.exe    程序本体
│  ├─ resources\app.asar        启动器程序文件（更新只替换这一项）
│  └─ locales / *.dll ...       程序运行库
└─ xueCraft\                    数据根目录（更新不触碰）
   ├─ .xuecraft-data            数据目录归属标记
   ├─ config.json               启动器配置
   ├─ minecraft\                Minecraft 数据文件夹
   │  ├─ versions\              游戏版本与版本隔离的存档
   │  ├─ libraries\ assets\     游戏依赖与资源
   │  ├─ runtime\               自动下载的 Java
   │  ├─ game\                  关闭版本隔离时的共享游戏目录
   │  └─ logs\                  游戏与启动器日志
   ├─ login\                    用户登录数据文件夹
   │  └─ accounts.json          账号（safeStorage 加密）
   ├─ .cache\                   Electron / Chromium 缓存、崩溃转储
   └─ .temp\                    临时文件
```

这样安装目录被更新或卸载器清空时，数据也不会跟着消失。账号配置中包含敏感登录信息，请勿公开分享。升级前建议备份重要存档。

## 支持本项目

如果 xue Craft launcher 对你有帮助，欢迎到 [爱发电主页](https://ifdian.net/a/nxueingnb) 请我喝杯咖啡 ☕。你的支持是持续维护、修复问题和加入新功能的动力。

## 声明与许可

- 本项目是第三方非官方启动器，不隶属于 Mojang Studios 或 Microsoft，也未获得其背书。
- Minecraft、Mojang 及相关名称和素材的权利归各自权利人所有。
- 本项目不内置 Minecraft 游戏资源，不提供游戏账号或破解功能。
- Modrinth 资源的名称、简介、图标及文件版权归相应作者所有，使用时请遵守资源页面的许可条款。
- 当前项目标记为 `UNLICENSED`，尚未选择开源许可证。公开仓库不代表授予复制、修改、再分发或商业使用许可。
