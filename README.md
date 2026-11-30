# xue Craft launcher

当前最新版本：v1.5.9

> ⚠️ **重要：v1.5.9 以前的版本已全部停止使用并下架，请立即更新。**
> v1.5.8 及更早版本会在更新时清空旧数据目录，导致已下载游戏和登录状态永久丢失，还可能报"未找到 app.asar"。这些版本的发行版与代码标签均已从 GitHub 删除，官网也不再提供下载，旧版的在线更新也可能失败。请直接下载 v1.5.9 安装版覆盖安装，账号与游戏会自动迁移保留。

基于 Electron 的第三方非官方 Minecraft Windows 启动器，提供微软正版账号登录、游戏版本管理、加载器安装、Modrinth 资源检索与整合包更新等功能。

[下载最新发行版](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/latest) · [查看 v1.5.9 发布说明](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/tag/v1.5.9) · [☕ 爱发电支持](https://ifdian.net/a/nxueingnb)

## 功能

- 微软正版账号登录、账号切换与皮肤头像显示
- Minecraft 原版全版本下载、版本隔离与 Java 环境管理
- Fabric、Forge、NeoForge 加载器安装
- Modrinth Mod 与整合包检索，支持中文检索词和常见资源中文名称
- 拖入 `.mrpack` 整合包原地更新，保留存档、日志等用户数据
- 安装与下载任务互斥，避免游戏文件未就绪时重复启动
- 下载期间显示 Windows 任务栏进度
- 启动器在线增量更新：只下载约 2-3 MB 的更新包，GitHub 优先，5 秒无响应自动切换官网
- 设置页支持导入官网下载的增量更新包（zip），自动校验并重启替换，无需手动覆盖文件
- 修复更新时旧更新包被占用导致的 EBUSY 错误，并自动迁移旧 `xueCraft` 数据目录
- 导入启动器安装包进行原地覆盖升级
- 绿色化运行：账号、存档、游戏文件与全部缓存都写在安装目录旁边的数据文件夹，不写注册表、不污染其他目录
- 内置服务条款、隐私政策、个人信息清单和三方信息共享清单

## 下载与使用

### 安装版（推荐）

下载 `xueCraft-Setup-1.5.9.exe`，运行后按照安装向导操作。安装版支持桌面快捷方式、开始菜单快捷方式和自定义安装目录。

**数据在安装目录旁边**：安装目录的上一级会创建 `xueCraft` 数据文件夹。例如安装到 `D:\Games\xueCraft launcher`，数据就存放在 `D:\Games\xueCraft`。建议选在非系统盘；若上一级目录不可写，会自动改用 `%APPDATA%\xueCraft-data`；若安装目录本身就叫 `xueCraft`（会与数据目录重合），数据同样改用旁边的 `xueCraft-data`。

### 便携版

下载 `xueCraft-1.5.9-portable.exe`，无需安装即可运行。数据保存在该 exe 所在文件夹的 `data` 子目录中，适合放在 U 盘或移动硬盘随身携带。

首次启动时需要阅读并同意内置法律与隐私条款。v1.5.8 及更早版本已停止使用并下架，请直接运行 v1.5.9 安装版覆盖安装，无需先卸载旧版。

### 从旧版本升级（数据目录迁移）

自 v1.5.7 起，所有用户数据与缓存统一放在安装目录旁边的 `xueCraft` 数据文件夹中，不再写入 `%APPDATA%`（安装目录不可写时除外）。

首次启动时会自动把旧版本遗留在 `%APPDATA%\xueCraft` 或 `%APPDATA%\TraeCraft` 的数据迁移过来，账号、存档与配置不会丢失。升级前请先关闭正在运行的旧版启动器，避免文件被占用导致迁移失败；若迁移失败，启动器会继续使用旧目录并弹窗提示，数据不受影响，关闭旧版启动器后重启即可完成迁移。

> 注意：如果安装到了 `C:\Program Files` 等需要管理员权限的目录，数据目录会自动改用 `%APPDATA%\xueCraft-data` 并在界面上提示。建议直接安装到有写入权限的非系统盘。

### 在线更新

在「设置 → 启动器更新」可手动检测更新，默认启动时也会自动检测。发现新版本会先询问，确认后才下载。

- 更新包只包含启动器程序文件（`app.asar`，约 2-3 MB），不下载游戏版本、资源、存档或完整安装包。
- 更新源优先 GitHub；超过 5 秒无响应自动切换到官网 `https://www.xclcore.com/updates/`。
- 下载完成后立即重启即可完成替换；账号、存档与设置不会丢失。
- 在线更新失败时，可从官网下载增量更新包，在「设置 → 启动器更新 → 导入更新包」选择该 zip，启动器会自动校验并重启替换，无需手动解压或覆盖文件。
- 导入更新包功能从 v1.5.5 开始提供；v1.5.8 及更早版本已下架，请直接下载 v1.5.9 完整安装包覆盖安装。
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
```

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
├─ xueCraft launcher\           安装目录
│  ├─ xue Craft launcher.exe    程序本体
│  └─ locales / *.dll ...       程序运行库
└─ xueCraft\                    全部用户数据与缓存
   ├─ .xuecraft-data            数据目录归属标记
   ├─ accounts.json             账号（safeStorage 加密）
   ├─ config.json               启动器配置
   ├─ versions/                 游戏版本与版本隔离的存档
   ├─ libraries/ assets/        游戏依赖与资源
   ├─ runtime/                  自动下载的 Java
   ├─ logs/                     日志
   ├─ .cache/                   Electron / Chromium 缓存、崩溃转储
   └─ .temp/                    临时文件
```

这样安装目录被更新或卸载器清空时，数据也不会跟着消失。账号配置中包含敏感登录信息，请勿公开分享。升级前建议备份重要存档。

旧版本使用过的数据位置（`%APPDATA%\xueCraft-data`、`%APPDATA%\xueCraft`、`%APPDATA%\TraeCraft` 以及安装目录内的 `data`、`xueCraft`）会在启动时自动迁移到上述目录，迁移成功后旧目录即被清空删除。

## 支持本项目

如果 xue Craft launcher 对你有帮助，欢迎到 [爱发电主页](https://ifdian.net/a/nxueingnb) 请我喝杯咖啡 ☕。你的支持是持续维护、修复问题和加入新功能的动力。

## 声明与许可

- 本项目是第三方非官方启动器，不隶属于 Mojang Studios 或 Microsoft，也未获得其背书。
- Minecraft、Mojang 及相关名称和素材的权利归各自权利人所有。
- 本项目不内置 Minecraft 游戏资源，不提供游戏账号或破解功能。
- Modrinth 资源的名称、简介、图标及文件版权归相应作者所有，使用时请遵守资源页面的许可条款。
- 当前项目标记为 `UNLICENSED`，尚未选择开源许可证。公开仓库不代表授予复制、修改、再分发或商业使用许可。
