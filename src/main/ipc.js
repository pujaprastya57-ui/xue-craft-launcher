'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { ipcMain, dialog, shell, app, BrowserWindow } = require('electron');
const paths = require('./core/paths');
const meta = require('./mc/meta');
const installer = require('./mc/installer');
const versions = require('./mc/versions');
const java = require('./mc/java');
const launch = require('./mc/launch');
const microsoft = require('./auth/microsoft');
const fabric = require('./loaders/fabric');
const forge = require('./loaders/forge');
const optifine = require('./loaders/optifine');
const augment = require('./loaders/augment');
const modrinthApi = require('./modrinth/api');
const modrinthInstaller = require('./modrinth/installer');
const modrinthDeps = require('./modrinth/dependencies');
const curseforgeApi = require('./curseforge/api');
const curseforgeInstaller = require('./curseforge/installer');
const curseforgeDeps = require('./curseforge/dependencies');
const translate = require('./translate');
const updater = require('./updater');

/** 版本目录名校验：禁止路径分隔符与 ..，防止渲染进程传入穿越路径 */
const VERSION_ID_RE = /^(?!.*\.\.)[^\\/:*?"<>|]{1,64}$/;
function assertVersionId(id) {
  const value = String(id || '');
  if (!VERSION_ID_RE.test(value)) throw new Error(`非法的版本名称：${value}`);
  return value;
}

/** 打开微软官方登录窗口，拦截 oauth20_desktop.srf 的跳转以获取授权码 */
function openMicrosoftLogin(parent) {
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      width: 500,
      height: 760,
      parent: parent || undefined,
      modal: Boolean(parent),
      show: true,
      autoHideMenuBar: true,
      title: '登录 Microsoft 账号',
      backgroundColor: '#ffffff',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: 'persist:microsoft-login',
      },
    });

    let settled = false;
    const finish = (err, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!win.isDestroyed()) win.close();
      if (err) reject(err);
      else resolve(code);
    };

    const inspect = (url) => {
      if (!url || !String(url).startsWith(microsoft.LIVE_REDIRECT)) return;
      try {
        const parsed = new URL(url);
        const code = parsed.searchParams.get('code');
        const error = parsed.searchParams.get('error_description') || parsed.searchParams.get('error');
        if (code) finish(null, code);
        else finish(new Error(error || '登录未返回授权码'));
      } catch {
        finish(new Error('无法解析登录回调地址'));
      }
    };

    win.webContents.on('will-redirect', (event, url) => {
      inspect(url);
      if (settled) event.preventDefault();
    });
    win.webContents.on('will-navigate', (_event, url) => inspect(url));
    win.webContents.on('did-navigate', (_event, url) => inspect(url));
    win.webContents.setWindowOpenHandler(({ url }) => {
      inspect(url);
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.on('closed', () => finish(new Error('登录窗口已关闭')));
    win.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3) finish(new Error(`登录页面加载失败：${description}`));
    });

    const timer = setTimeout(() => finish(new Error('登录超时，请重试')), 15 * 60 * 1000);
    win.loadURL(microsoft.buildAuthorizeUrl()).catch((err) => finish(err));
  });
}

function registerIpc(getWindow) {
  const send = (channel, payload) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (channel === 'progress') updateTaskbar(win, payload);
    win.webContents.send(channel, payload);
  };
  const reporter = (scope, title) => (data) => send('progress', { scope, title, ...data });

  // ---------- 任务栏进度条 ----------
  // 只有下载/安装类任务显示在任务栏图标上，避免登录、启动游戏时误显示
  const TASKBAR_SCOPES = new Set(['install', 'repair', 'loader', 'modrinth', 'curseforge', 'java']);
  let taskbarTimer = null;
  const resetTaskbar = () => {
    if (taskbarTimer) {
      clearTimeout(taskbarTimer);
      taskbarTimer = null;
    }
    const win = getWindow();
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
  };
  function updateTaskbar(win, payload) {
    if (!payload || !TASKBAR_SCOPES.has(payload.scope)) return;
    if (taskbarTimer) {
      clearTimeout(taskbarTimer);
      taskbarTimer = null;
    }
    if (payload.phase === 'done') {
      win.setProgressBar(1);
      taskbarTimer = setTimeout(resetTaskbar, 1200);
      taskbarTimer.unref?.();
      return;
    }
    const total = Number(payload.total || 0);
    const done = Number(payload.completed || 0);
    const bytesTotal = Number(payload.bytesTotal || 0);
    const bytesDone = Number(payload.bytesDone || 0);
    let fraction = -1;
    if (bytesTotal > 0) fraction = bytesDone / bytesTotal;
    else if (total > 0) fraction = done / total;
    if (fraction < 0) {
      // 无法估算时显示滚动的不确定进度
      try {
        win.setProgressBar(1, { status: 'indeterminate' });
      } catch {
        win.setProgressBar(0.5);
      }
      return;
    }
    win.setProgressBar(Math.max(0.01, Math.min(1, fraction)));
  }

  // 同一时间只允许一个耗时任务（下载/安装/修复），避免下载未完成时启动导致相互等待
  let activeTask = null;
  const exclusive = async (label, fn) => {
    if (activeTask) throw new Error(`正在${activeTask}，请等待完成后再操作`);
    activeTask = label;
    try {
      return await fn();
    } catch (err) {
      resetTaskbar();
      throw err;
    } finally {
      activeTask = null;
    }
  };

  ipcMain.handle('app:info', async () => {
    const config = paths.loadConfig();
    const accounts = await microsoft.listAccounts();
    return {
      root: paths.root(),
      minecraftDir: paths.gameRoot(),
      loginDir: paths.loginRoot(),
      config,
      accounts: accounts.accounts,
      activeId: accounts.activeId,
      java: java.detectInstalled(),
      versions: await versions.listLocalVersions(),
      appVersion: app.getVersion(),
      platform: process.platform,
    };
  });

  ipcMain.handle('config:get', () => paths.loadConfig());
  ipcMain.handle('config:save', (_e, patch) => {
    const config = paths.saveConfig(patch || {});
    if (patch && patch.javaPath !== undefined) java.detectInstalled({ rescan: true });
    return config;
  });
  ipcMain.handle('config:pickDir', async () => {
    const result = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? '' : result.filePaths[0];
  });
  ipcMain.handle('config:pickJava', async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ['openFile'],
      filters: [{ name: 'Java 可执行文件', extensions: ['exe'] }],
    });
    return result.canceled ? '' : result.filePaths[0];
  });
  ipcMain.handle('java:detect', () => java.detectInstalled({ rescan: true }));
  ipcMain.handle('java:download', async (_e, major) => java.ensureJava(major, { onProgress: reporter('java', 'Java 运行时') }));

  // ---------- 账号 ----------
  // 浏览器登录（推荐）：官方 MSA 客户端 ID，登录窗口捕获授权码
  ipcMain.handle('auth:loginBrowser', async () => {
    const code = await openMicrosoftLogin(getWindow());
    send('auth:status', { phase: 'xbox', message: '正在验证 Xbox 账号…' });
    const account = await microsoft.loginWithLiveCode(code);
    send('auth:state', await microsoft.listAccounts());
    return account;
  });

  // 设备代码登录：需要支持设备代码流的 Entra 应用客户端 ID
  const startDeviceLogin = async () => {
    const code = await microsoft.requestDeviceCode();
    if (code.verificationUri) shell.openExternal(code.verificationUri).catch(() => {});
    microsoft
      .pollForAccount(code.deviceCode, {
        interval: code.interval,
        expiresIn: code.expiresIn,
        clientId: code.clientId,
        onStatus: (status) => send('auth:status', status),
      })
      .then(async () => {
        const accounts = await microsoft.listAccounts();
        send('auth:state', accounts);
        send('progress', { scope: 'auth', phase: 'done', message: '登录成功', completed: 1, total: 1 });
      })
      .catch((err) => send('auth:error', { message: err.message }));
    return { userCode: code.userCode, verificationUri: code.verificationUri, expiresIn: code.expiresIn };
  };
  ipcMain.handle('auth:loginDevice', startDeviceLogin);
  ipcMain.handle('auth:accounts', () => microsoft.listAccounts());
  ipcMain.handle('auth:setActive', async (_e, uuid) => microsoft.setActive(uuid));
  ipcMain.handle('auth:logout', async (_e, uuid) => microsoft.removeAccount(uuid));

  // ---------- 版本 ----------
  ipcMain.handle('mc:manifest', async (_e, type) => meta.listVersions({ type: type || 'all' }));
  ipcMain.handle('versions:local', () => versions.listLocalVersions());
  ipcMain.handle('versions:detail', (_e, id) => versions.versionDetail(assertVersionId(id)));
  ipcMain.handle('versions:delete', async (_e, id) => {
    const result = await versions.deleteVersion(assertVersionId(id));
    const cfg = paths.loadConfig();
    if (cfg.selectedVersion === id) paths.saveConfig({ selectedVersion: '' });
    return result;
  });
  ipcMain.handle('versions:saves', (_e, id) => versions.listSaves(assertVersionId(id)));
  ipcMain.handle('versions:openDir', (_e, id) => shell.openPath(paths.dirs.version(assertVersionId(id))));

  const setup = require('./loaders/setup');
  ipcMain.handle('mc:install', async (_e, input) =>
    exclusive('下载游戏', () => setup.install(input, { report: reporter('install', typeof input === 'string' ? input : input.mc) }))
  );
  ipcMain.handle('mc:repair', async (_e, versionId) =>
    exclusive(`修复 ${versionId}`, () =>
      installer.repairVersion(assertVersionId(versionId), { report: reporter('repair', versionId) })
    )
  );

  // ---------- 加载器 ----------
  ipcMain.handle('loaders:fabricVersions', (_e, mc) => fabric.listFabricLoaders(mc));
  ipcMain.handle('loaders:forgeVersions', (_e, mc) => forge.listForgeVersions(mc));
  ipcMain.handle('loaders:neoForgeVersions', (_e, mc) => forge.listNeoForgeVersions(mc));
  // OptiFine：列表来自 BMCLAPI 镜像；安装在后端完成下载、Patcher 注入与版本注册
  ipcMain.handle('optifine:versions', (_e, mc) => optifine.listVersions(mc));
  ipcMain.handle('optifine:install', async (_e, { mc, type, patch, targetVersionId }) =>
    exclusive('安装 OptiFine', async () => {
      const gameVersion = assertVersionId(mc);
      if (!targetVersionId) throw new Error('补装 OptiFine 必须指定目标版本');
      const target = assertVersionId(targetVersionId);
      const report = reporter('loader', `OptiFine ${gameVersion}`);
      try {
        // 传 targetVersionId 时原地写入选中版本，不新建版本实例
        const options = await setup.shaderOptions(target);
        const selected = type !== undefined || patch !== undefined
          ? options.shaders.find((item) => item.value === `optifine:${type}|${patch}`)
          : options.shaders.find((item) => item.value.startsWith('optifine:'));
        if (!selected) throw new Error('没有与目标版本确认兼容的 OptiFine 构建');
        const result = await setup.installShader({ targetVersionId: target, shader: selected.value }, { report: (event) => { if (event.phase !== 'done') report(event); } });
        report({ phase: 'done', message: 'OptiFine 安装完成', completed: 1, total: 1 });
        return result;
      } catch (err) {
        // 失败时也发送 done，避免进度卡停在原地
        report({ phase: 'done', message: `OptiFine 安装失败：${err.message}`, completed: 1, total: 1 });
        throw err;
      }
    })
  );
  ipcMain.handle('loaders:install', async () => {
    throw new Error('加载器只能在下载游戏时选择，安装后不能添加或切换加载器');
  });

  // ---------- Modrinth ----------
  ipcMain.handle('modrinth:search', (_e, options) => modrinthApi.search(options || {}));
  ipcMain.handle('modrinth:project', (_e, id) => modrinthApi.getProject(id));
  // 资源标题/简介的中文翻译（Modrinth 只有英文元数据）
  ipcMain.handle('translate:texts', (_e, texts) => translate.translateTexts(texts));
  ipcMain.handle('modrinth:versions', (_e, { projectId, gameVersion, loader }) =>
    modrinthApi.getVersions(projectId, { gameVersion, loader })
  );
  // 前置依赖 / 光影加载器引导：读取失败时返回 ok:false，由界面提示「自行注意前置」，不阻塞安装
  ipcMain.handle('modrinth:dependencies', async (_e, payload) => {
    try {
      return await modrinthDeps.resolve(payload || {});
    } catch (err) {
      return { ok: false, message: err.message || String(err) };
    }
  });
  ipcMain.handle('modrinth:install', async (_e, payload) =>
    exclusive('安装 Modrinth 资源', async () => {
      const report = reporter('modrinth', 'Modrinth');
      try {
        if (payload.contentType === 'modpack') {
          return await modrinthInstaller.installModpack({ projectId: payload.projectId, versionId: payload.versionId, report });
        }
        // 资源安装必须落到选中版本的隔离目录；隔离关闭时自动开启，避免装进共享目录
        const targetVersionId = assertVersionId(payload.targetVersionId);
        let isolationEnabled = false;
        if (!paths.loadConfig().isolation) {
          paths.saveConfig({ isolation: true });
          isolationEnabled = true;
        }
        const result = await modrinthInstaller.installContent({
          ...payload,
          targetVersionId,
          report,
        });
        return { ...result, isolationEnabled };
      } catch (err) {
        // 改动点：失败时也结束进度，避免任务栏与进度卡停在 100%
        report({ phase: 'done', message: '安装失败', completed: 1, total: 1 });
        throw err;
      }
    })
  );

  // ---------- CurseForge ----------
  // 与 Modrinth 完全独立：独立缓存、独立错误码、独立安装入口，不做跨平台 ID 映射
  ipcMain.handle('curseforge:status', () => curseforgeApi.status());
  ipcMain.handle('curseforge:test', () => curseforgeApi.test());
  ipcMain.handle('curseforge:search', (_e, options) => curseforgeApi.search(options || {}));
  ipcMain.handle('curseforge:project', (_e, id) => curseforgeApi.getProject(id));
  ipcMain.handle('curseforge:versions', (_e, { projectId, gameVersion, loader }) =>
    curseforgeApi.getVersions(projectId, { gameVersion, loader })
  );
  // 依赖读取失败时返回 ok:false，由界面提示「自行注意前置」，不阻断下载
  ipcMain.handle('curseforge:dependencies', async (_e, payload) => {
    try {
      return await curseforgeDeps.resolve(payload || {});
    } catch (err) {
      return {
        ok: false,
        source: 'curseforge',
        code: (err && err.code) || 'error',
        message: (err && err.message) || String(err),
      };
    }
  });
  ipcMain.handle('curseforge:install', async (_e, payload) =>
    exclusive('安装 CurseForge 资源', async () => {
      const report = reporter('curseforge', 'CurseForge');
      try {
        if (payload.contentType === 'modpack') {
          return await curseforgeInstaller.installModpack({
            projectId: payload.projectId,
            versionId: payload.versionId,
            report,
          });
        }
        // 资源安装必须落到选中版本的隔离目录；隔离关闭时自动开启，避免装进共享目录
        const targetVersionId = assertVersionId(payload.targetVersionId);
        let isolationEnabled = false;
        if (!paths.loadConfig().isolation) {
          paths.saveConfig({ isolation: true });
          isolationEnabled = true;
        }
        const result = await curseforgeInstaller.installContent({
          ...payload,
          targetVersionId,
          report,
        });
        return { ...result, isolationEnabled };
      } catch (err) {
        report({ phase: 'done', message: '安装失败', completed: 1, total: 1 });
        throw err;
      }
    })
  );

  ipcMain.handle('modrinth:pickPackFile', async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ['openFile'],
      filters: [{ name: 'Modrinth 整合包', extensions: ['mrpack'] }],
    });
    return result.canceled ? '' : result.filePaths[0];
  });
  ipcMain.handle('modrinth:installPackFile', async (_e, filePath) => {
    const pack = String(filePath || '');
    if (!/\.mrpack$/i.test(pack) || !fs.existsSync(pack)) {
      throw new Error('请选择有效的 .mrpack 整合包文件');
    }
    return exclusive('导入整合包', () =>
      modrinthInstaller.installModpackFromFile(pack, { report: reporter('modrinth', '整合包') })
    );
  });

  // ---------- 启动器自更新 ----------
  const updateStatus = (payload) =>
    send('progress', { scope: 'updater', title: '启动器更新', ...payload });

  ipcMain.handle('updater:current', () => updater.currentVersion());
  ipcMain.handle('updater:pickInstaller', async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ['openFile'],
      filters: [{ name: 'xue Craft launcher 安装包', extensions: ['exe'] }],
    });
    return result.canceled ? '' : result.filePaths[0];
  });
  ipcMain.handle('updater:applyInstaller', async (_e, filePath) =>
    updater.applyInstaller(filePath, { getWindow })
  );
  ipcMain.handle('updater:pickUpdatePackage', async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      properties: ['openFile'],
      filters: [{ name: 'xueCraft 增量更新包', extensions: ['zip'] }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return exclusive('导入更新包', () => updater.prepareUpdatePackage(result.filePaths[0]));
  });
  ipcMain.handle('updater:preparePackage', async (_e, filePath) =>
    exclusive('导入更新包', () => updater.prepareUpdatePackage(filePath))
  );

  // 在线增量更新：只下载 app.asar 更新包，GitHub 优先，5 秒超时回退官网
  ipcMain.handle('updater:check', () => updater.checkForUpdates({ onStatus: updateStatus }));
  ipcMain.handle('updater:download', async () =>
    exclusive('更新启动器', () =>
      updater.downloadUpdate({
        onStatus: updateStatus,
        onProgress: (p) =>
          send('progress', {
            scope: 'updater',
            title: '启动器更新',
            phase: 'download',
            bytesDone: p.done,
            bytesTotal: p.total,
            message: `正在从 ${p.sourceName} 下载更新包${
              p.total ? `（${Math.min(100, Math.round((p.done / p.total) * 100))}%）` : ''
            }`,
          }),
      })
    )
  );
  ipcMain.handle('updater:install', () => updater.installDownloadedUpdate());
  ipcMain.handle('updater:openSite', () => shell.openExternal(`${updater.SITE_ORIGIN}/#download`));

  // ---------- 启动 ----------
  ipcMain.handle('game:launch', async (_e, versionId) => {
    assertVersionId(versionId);
    if (activeTask) throw new Error(`正在${activeTask}，请等待完成后再启动游戏`);
    const local = await versions.listLocalVersions();
    const target = local.find((v) => v.id === versionId);
    if (!target) throw new Error(`版本「${versionId}」尚未安装完成，请先等待下载结束或重新安装`);
    if (!target.hasJar) throw new Error(`版本「${versionId}」主文件尚未就绪，请等待下载完成或在「版本管理」中点击「修复」`);

    const account = await microsoft.getAccountForLaunch();
    const report = reporter('launch', versionId);
    let lastLogAt = 0;
    const child = await exclusive('启动游戏', () =>
      launch.launchGame(versionId, account, {
        onProgress: (p) => report({ ...p, message: p.message || '正在准备启动' }),
        onLog: (data) => {
          const now = Date.now();
          if (now - lastLogAt > 40) {
            lastLogAt = now;
            send('game:log', data);
          }
        },
        onExit: (data) => send('game:exit', data),
      })
    );
    return { pid: child.pid, logFile: child.logFile };
  });
  ipcMain.handle('game:openFolder', (_e, versionId) =>
    shell.openPath(paths.gameDir(assertVersionId(versionId)))
  );
  // 打开该版本游戏目录下的 Mod / 光影 / 资源包文件夹（不存在时自动创建）
  const CONTENT_FOLDERS = { mods: 'mods', shaderpacks: 'shaderpacks', resourcepacks: 'resourcepacks' };
  ipcMain.handle('game:openContentFolder', async (_e, versionId, kind) => {
    const folder = CONTENT_FOLDERS[kind];
    if (!folder) throw new Error('未知的文件夹类型');
    const dir = path.join(paths.gameDir(assertVersionId(versionId)), folder);
    await fs.promises.mkdir(dir, { recursive: true });
    return shell.openPath(dir);
  });
  ipcMain.handle('logs:openDir', () => shell.openPath(paths.dirs.logs()));
  ipcMain.handle('logs:latest', async (_e, versionId) => {
    const dir = paths.dirs.logs();
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(`${versionId}-`))
      .map((f) => ({ name: f, time: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    if (!files.length) return { name: '', content: '' };
    const latest = files[0];
    return { name: latest.name, content: fs.readFileSync(path.join(dir, latest.name), 'utf8').slice(-20000) };
  });
  ipcMain.handle('shell:openExternal', (_e, url) => {
    if (/^https?:\/\//i.test(url)) return shell.openExternal(url);
    return null;
  });
}

module.exports = { registerIpc };
