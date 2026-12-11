# xue Craft launcher

当前最新版本：v1.6.20，提供完整安装版、便携版与增量更新包。

> **本次更新：** CurseForge 官方线路因 API Key 无效或无权限返回 401/403 时，自动回退 MCIM 镜像重试；保留原有 Key 配置。
>
> **历史版本说明与致歉：** 由于制作失误，v1.6.18 版本出现内容丢失，因此直接升级至 v1.6.19。对由此带来的困扰，我们深表歉意。建议使用最新版本。
>
> v1.6.2 及更早版本无法在线升级，请下载最新完整安装版覆盖安装；账号、存档与设置会自动保留。

基于 Electron 的第三方非官方 Minecraft Windows 启动器，提供微软正版账号登录、游戏版本管理、加载器安装、Modrinth 与 CurseForge 资源检索与整合包更新等功能。

[下载最新发行版](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/latest) · [v1.6.20 发布说明](https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/tag/v1.6.20) · [☕ 爱发电支持](https://ifdian.net/a/nxueingnb)

## 功能

- 微软正版账号登录、账号切换与皮肤头像显示
- Minecraft 原版全版本下载、版本隔离与 Java 环境管理
- 下载游戏时选择 Fabric、Forge、NeoForge 等 Mod 加载器及其版本
- 移除独立补装光影入口，光影支持 Mod 统一从资源中心的 Mod 分类下载
- Modrinth 与 CurseForge 双资源源检索，可单独搜索或同时并行检索并合并展示；两个来源 ID、缓存与哈希校验完全独立，不跨平台映射
- Mod / 整合包 / 资源包 / 光影 / 数据包检索，支持中文检索词；常见资源显示社区通用中文名称与中文简介，未收录资源保留英文原文，不调用在线翻译服务
- 下载 Mod / 光影前自动解析前置依赖与光影加载器；CurseForge 依赖区分 Required / Optional / Embedded / Tool，只跳转 CurseForge 页面，不在后台静默下载前置
- 资源统一写入当前选中版本的隔离目录，Mod、光影、资源包、数据包均可在资源中心内直接安装，无需打开浏览器
- 首页可直接打开当前版本的 mods、shaderpacks、resourcepacks 文件夹
- 拖入 `.mrpack` 整合包原地更新，保留存档、日志等用户数据
- 官方源 5 秒无响应自动切换 BMCLAPI 镜像，已校验文件自动跳过
- 安装与下载任务互斥，下载期间显示任务栏进度
- 在线增量更新（GitHub 优先，失败自动切换官网），只替换程序文件
- 支持导入官网下载的增量更新包（zip），自动校验并重启替换
- 绿色化运行：账号、存档、游戏文件与缓存全部写在 `xclcore` 数据目录，不写注册表
- 内置服务条款、隐私政策、个人信息清单和三方信息共享清单

## 下载与使用

- 安装版：`xueCraft-Setup-1.6.20.exe`，默认安装到 `<盘符>:\xclcore\xue Craft launcher`，数据在 `<盘符>:\xclcore\xueCraft`。
- 便携版：`xueCraft-1.6.20-portable.exe`，数据保存在 exe 同级的 `xueCraft` 文件夹。
- 增量更新包：`xueCraft-1.6.20-update.zip`，已有启动器可在线更新，或在设置中导入此更新包；新用户直接下载 v1.6.20 完整安装版或便携版。
- 覆盖安装与在线更新只替换程序文件，`minecraft` 与 `login` 数据全程保留；旧版数据首次启动时自动迁移。

### 在线更新

「设置 → 启动器更新」可手动检测，默认启动时自动检测。更新包只包含 `app.asar`（约 0.2 MB），不会修改游戏与登录数据。在线更新失败时可从官网下载增量更新包，在「设置 → 启动器更新 → 导入更新包」中导入。便携版请下载完整安装包。

CurseForge 未配置 Key 时自动使用社区镜像 MCIM（`mod.mcimirror.top`）检索与下载，无需 Key；在「设置 → CurseForge API Key」填写自己的 Key（申请地址：`https://console.curseforge.com/` → API Keys）后切换为官方线路，也可通过环境变量 `CURSEFORGE_API_KEY` 提供。官方请求返回 401/403 时会自动回退 MCIM 重试一次，不向镜像发送 Key、不清除原配置；其他错误保持原有处理策略。

## 本地开发

环境要求：Windows 10/11 x64、Node.js 22+、npm。

```powershell
npm install
npm start

npm run selftest   # 核心模块自检
npm run smoke      # Electron 界面冒烟测试
npm run dist       # 构建 NSIS 安装版与便携版
```

术语数据来自 [CFPATools/i18n-dict](https://github.com/CFPATools/i18n-dict)（CC BY-NC-SA 4.0），生成结果位于 `src/main/cfpa-dict.json`。

## 目录结构

```text
src/main/       主进程、游戏安装、账号登录、下载与更新逻辑
src/preload/    主进程与渲染进程之间的安全桥接
src/renderer/   界面、样式、中文术语词典与法律文本
scripts/        自检与更新包生成脚本
build/          安装包图标等构建资源
```

## 用户数据

```text
<安装盘符>:\xclcore\xueCraft     安装版
<exe 所在目录>\xueCraft          便携版
  minecraft\   版本、依赖、资源、Java、游戏目录与日志
  login\       账号与登录凭据（safeStorage 加密）
  config.json  启动器配置
```

不可写时会依次回退到安装目录旁的 `xueCraft` 与 `%APPDATA%\xueCraft-data`。账号配置包含敏感登录信息，请勿公开分享。

## 支持本项目

欢迎到 [爱发电主页](https://ifdian.net/a/nxueingnb) 支持持续维护 ☕。

## 声明与许可

- 本项目是第三方非官方启动器，不隶属于 Mojang Studios 或 Microsoft。
- Minecraft、Mojang 及相关名称和素材的权利归各自权利人所有；本启动器不内置游戏资源，不提供账号或破解。
- Modrinth 资源版权归相应作者所有，使用时请遵守资源页面的许可条款。
- 当前项目标记为 `UNLICENSED`，公开仓库不代表授予复制、修改、再分发或商业使用许可。
