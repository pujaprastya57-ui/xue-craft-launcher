'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, Menu, safeStorage, shell, dialog } = require('electron');
const paths = require('./core/paths');
const microsoft = require('./auth/microsoft');
const { registerIpc } = require('./ipc');

const SMOKE_TEST = process.argv.includes('--smoke-test');
let mainWindow = null;

// 启动器安装目录（exe 所在目录）。
// - 安装版：用户安装时选择的目录
// - 便携版：exe 所在目录（electron-builder 会注入 PORTABLE_EXECUTABLE_DIR）
// - 开发模式：项目根目录，避免污染 node_modules 内的 electron
function resolveInstallDir() {
  if (!app.isPackaged) return path.resolve(__dirname, '..', '..');
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR;
  return path.dirname(process.execPath);
}
const INSTALL_DIR = resolveInstallDir();

/** 目录是否可写（创建+写+删探针文件） */
function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

// 数据根目录（游戏、账号、配置、缓存）。
//
// ⚠️ 必须位于「安装目录之外」：electron-builder 的 NSIS 卸载器在更新时会把整个
// $INSTDIR（含运行时生成的 data 文件夹）搬进临时目录后丢弃，导致每次更新都丢档。
//
// 目录结构（安装版）：
//   <安装盘>:\xclcore\                 统一的启动器根目录
//     xue Craft launcher\              程序安装目录（exe 所在目录）
//     xueCraft\                        数据目录（minecraft、login、config.json、updater）
// 便携版：数据放在 exe 同级 xueCraft 文件夹，和安装版结构保持一致。
const CORE_DIR_NAME = 'xclcore';
const DATA_DIR_NAME = 'xueCraft';
/** 数据目录归属标记：写入数据根目录，用于区分本启动器的数据与用户自己的同名文件夹 */
const DATA_MARKER = '.xuecraft-data';
/** Windows 下路径比较需忽略大小写 */
function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
/** 统一根目录：<安装盘>:\xclcore */
function coreRootDir(installDir) {
  return path.join(path.parse(path.resolve(installDir)).root, CORE_DIR_NAME);
}
/**
 * 安装版的数据根目录：<安装盘>:\xclcore\xueCraft。
 * 若安装目录本身在 xclcore 下（正常安装），数据目录与安装目录互为兄弟，卸载/更新不会触碰。
 */
function defaultDataRoot(installDir) {
  // 开发模式：数据留在项目目录内，不污染系统盘
  if (!app.isPackaged) return path.join(installDir, 'data');
  // 便携版：数据放在 exe 同级 xueCraft 文件夹
  if (process.env.PORTABLE_EXECUTABLE_DIR) return path.join(installDir, DATA_DIR_NAME);
  const core = coreRootDir(installDir);
  const primary = path.join(core, DATA_DIR_NAME);
  if (samePath(primary, installDir)) return path.join(core, `${DATA_DIR_NAME}-data`);
  return primary;
}
/** child 是否位于 parent 目录之内（含相等） */
function isInside(child, parent) {
  const normalize = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const c = normalize(child) + path.sep;
  const p = normalize(parent) + path.sep;
  return c === p || c.startsWith(p);
}
let LAUNCHER_ROOT = defaultDataRoot(INSTALL_DIR);
// 兜底：<安装盘>:\xclcore 不可写（如装在 C 盘且当前不是管理员）时，依次尝试
// 安装目录的兄弟目录，最后回退到用户目录，保证程序仍然可用。
if (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR) {
  const candidates = [
    defaultDataRoot(INSTALL_DIR),
    path.join(path.dirname(INSTALL_DIR), DATA_DIR_NAME),
  ];
  const picked = candidates.find((dir) => !isInside(dir, INSTALL_DIR) && dirWritable(dir));
  LAUNCHER_ROOT = picked || path.join(app.getPath('appData'), 'xueCraft-data');
}

// 已知的旧数据位置（仅用于读取并迁移，不再写入）。按新旧程度排序，优先迁移最新的。
const EXPLICIT_LEGACY_ROOTS = [
  path.join(app.getPath('appData'), 'xueCraft-data'), // 1.5.7 / 1.5.8：安装目录不可写时的回退位置
  path.join(INSTALL_DIR, 'data'), // 1.5.3 ~ 1.5.6：放在安装目录内（正是每次更新被清空的位置）
  path.join(INSTALL_DIR, 'xueCraft'), // 1.5.4 早期构建
  path.join(app.getPath('appData'), 'xueCraft'), // 1.5.2
  path.join(app.getPath('appData'), 'TraeCraft'), // 更早版本
];

/** 统一根目录是否已经初始化过（带归属标记），用于决定是否需要在全盘查找旧数据 */
function coreRootInitialized() {
  try {
    return fs.existsSync(path.join(LAUNCHER_ROOT, DATA_MARKER));
  } catch {
    return false;
  }
}

/**
 * 在安装盘下查找旧版数据目录（如 H:\mcqd\xueCraft）。
 * 只在首次使用 xclcore 结构时执行一次，避免每次启动都扫描磁盘。
 */
function discoverDriveLegacyRoots() {
  const out = [];
  const driveRoot = path.parse(path.resolve(INSTALL_DIR)).root;
  const skip = new Set([
    'windows',
    'program files',
    'program files (x86)',
    'programdata',
    'users',
    'recovery',
    'perflogs',
    'msocache',
    'config.msi',
    '$recycle.bin',
    'system volume information',
    '$windows.~bt',
    '$windows.~ws',
  ]);
  let entries = [];
  try {
    entries = fs.readdirSync(driveRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  let scanned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name.toLowerCase();
    if (skip.has(name)) continue;
    const parent = path.join(driveRoot, entry.name);
    if (samePath(parent, path.resolve(INSTALL_DIR))) continue;
    if (samePath(parent, path.dirname(path.resolve(INSTALL_DIR)))) continue;
    if (/^xuecraft/i.test(entry.name)) {
      if (isLauncherDataDir(parent)) out.push(parent);
      continue;
    }
    if (scanned++ > 500) break;
    let kids = [];
    try {
      kids = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const kid of kids) {
      if (!kid.isDirectory() || !/^xuecraft/i.test(kid.name)) continue;
      const full = path.join(parent, kid.name);
      if (isLauncherDataDir(full)) out.push(full);
    }
  }
  return out;
}

/** 收集所有可能存在旧数据的目录：已知位置 + 安装目录兄弟目录 + 安装盘下的旧数据目录 */
function discoverLegacyRoots() {
  const roots = [];
  const seen = new Set();
  const add = (dir) => {
    const r = path.resolve(dir);
    if (seen.has(r)) return;
    if (samePath(dir, LAUNCHER_ROOT)) return;
    if (samePath(dir, INSTALL_DIR)) return;
    seen.add(r);
    roots.push(dir);
  };
  EXPLICIT_LEGACY_ROOTS.forEach(add);
  try {
    const parent = path.dirname(INSTALL_DIR);
    for (const name of fs.readdirSync(parent)) {
      if (!/^xuecraft/i.test(name)) continue;
      const full = path.join(parent, name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      // 只认本启动器创建的数据目录，避免把用户自己的同名文件夹当成旧数据搬走
      if (!isLauncherDataDir(full)) continue;
      add(full);
    }
  } catch {
    /* 读不到父目录就忽略 */
  }
  // 首次使用 xclcore 结构时，安装目录已搬走，旧数据可能在同盘的其他目录（如 H:\mcqd\xueCraft）
  // 仅安装版需要全盘查找；开发模式与便携版保持轻量，避免启动时扫描磁盘
  if (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR && !coreRootInitialized()) {
    for (const dir of discoverDriveLegacyRoots()) add(dir);
  }
  return roots;
}

/** 目录是否为启动器数据目录：有归属标记，或包含启动器自己的配置文件 */
function isLauncherDataDir(dir) {
  try {
    if (fs.existsSync(path.join(dir, DATA_MARKER))) return true;
    if (fs.existsSync(path.join(dir, 'accounts.json'))) return true;
    if (fs.existsSync(path.join(dir, 'login', 'accounts.json'))) return true;
    if (fs.existsSync(path.join(dir, 'config.json'))) return true;
    return false;
  } catch {
    return false;
  }
}

/** 判断目录里是否真的存在用户数据（区别于只有 config/缓存的空壳目录） */
function hasUserData(dir) {
  try {
    if (!fs.existsSync(dir)) return false;
    if (fs.existsSync(path.join(dir, 'login', 'accounts.json'))) return true;
    // 兼容新旧两种布局：旧版直接把 versions/accounts.json 放在数据根目录
    for (const sub of [dir, path.join(dir, 'minecraft')]) {
      if (fs.existsSync(path.join(sub, 'accounts.json'))) return true;
      for (const name of ['versions', 'libraries', 'assets', 'runtime', 'game']) {
        const item = path.join(sub, name);
        if (fs.existsSync(item) && fs.readdirSync(item).length > 0) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** 把 src 下的内容逐项移动到 dest，已存在的文件不覆盖；跨盘时退化为复制后删除 */
function moveDirContents(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  // 更新缓存/日志不属于用户数据，且可能被正在运行的旧版占用，迁移时直接跳过
  const skip = new Set(['updater', '.cache', '.temp', 'logs']);
  for (const entry of fs.readdirSync(src)) {
    if (skip.has(entry)) continue;
    const s = path.join(src, entry);
    const d = path.join(dest, entry);
    if (fs.existsSync(d)) continue;
    try {
      fs.renameSync(s, d);
    } catch (err) {
      if (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EBUSY') {
        fs.cpSync(s, d, { recursive: true, force: false });
        fs.rmSync(s, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }
  try {
    if (fs.readdirSync(src).length === 0) fs.rmdirSync(src);
  } catch {
    // 旧目录删不掉不影响使用
  }
}

// 首次（及每次）启动时，把散落在旧位置的数据合并到新的数据根目录。
// - 新目录已有数据时也会继续合并残留旧目录（已存在的文件不覆盖），保证不丢档。
// - 全部迁移失败且新目录为空时，回退到旧目录继续运行并提示用户。
let migrationOk = true;
let migrationNote = '';
// 只扫描一次，迁移与清理共用同一份结果（首次启动时扫盘较慢，避免重复扫描）
const LEGACY_ROOTS = discoverLegacyRoots();
function migrateLegacyDataDir() {
  const legacy = LEGACY_ROOTS;
  let hasData = hasUserData(LAUNCHER_ROOT);
  let failedRoot = null;
  let failedErr = null;
  for (const oldRoot of legacy) {
    if (!hasUserData(oldRoot)) continue;
    if (samePath(oldRoot, LAUNCHER_ROOT)) continue;
    let ok = false;
    let lastErr = null;
    for (let i = 0; i < 4; i++) {
      try {
        moveDirContents(oldRoot, LAUNCHER_ROOT);
        ok = true;
        break;
      } catch (err) {
        lastErr = err;
      }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400 * (i + 1)); } catch (_) {}
    }
    if (ok) {
      hasData = true;
      migrationNote = migrationNote
        ? `${migrationNote}；已将旧数据从 ${oldRoot} 合并到 ${LAUNCHER_ROOT}`
        : `已将旧数据从 ${oldRoot} 迁移到 ${LAUNCHER_ROOT}`;
    } else {
      failedRoot = oldRoot;
      failedErr = lastErr;
    }
  }
  // 新目录没有任何数据、且某个旧目录迁移失败（多半是旧版仍在占用）→ 回退到旧目录，不丢档
  if (!hasData && failedRoot) {
    console.error('[xueCraft] 数据目录迁移失败，回退到旧目录:', failedErr && failedErr.message);
    LAUNCHER_ROOT = failedRoot;
    migrationNote = `迁移失败，本次继续使用 ${failedRoot}`;
    return false;
  }
  return true;
}
migrationOk = migrateLegacyDataDir();

// 迁移完成后清理旧位置的空壳目录（仅在确认没有任何账号或游戏文件时才删除）。
// 包括已知位置与本次扫描到的旧数据目录（如 H:\mcqd\xueCraft），迁移成功后旧目录不再保留。
if (migrationOk) {
  for (const dir of LEGACY_ROOTS) {
    if (samePath(dir, LAUNCHER_ROOT)) continue;
    try {
      if (fs.existsSync(dir) && !hasUserData(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
}

/**
 * 把数据根目录整理为两类独立的数据文件夹：
 *   minecraft/  版本、依赖、资源、Java、游戏目录与日志
 *   login/      账号与登录凭据
 * 旧版（1.6.1 及以前）把这些内容直接放在数据根目录，这里做一次性搬迁；
 * 已存在同名目标时保留目标、不覆盖，搬迁失败也不会删除原数据。
 */
function migrateDataLayout() {
  const gameRootDir = path.join(LAUNCHER_ROOT, 'minecraft');
  const loginRootDir = path.join(LAUNCHER_ROOT, 'login');
  try {
    fs.mkdirSync(gameRootDir, { recursive: true });
    fs.mkdirSync(loginRootDir, { recursive: true });
  } catch {
    return;
  }
  const moveEntry = (from, to) => {
    if (!fs.existsSync(from) || fs.existsSync(to)) return;
    for (let i = 0; i < 4; i++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch {
        try {
          fs.cpSync(from, to, { recursive: true, force: false });
          fs.rmSync(from, { recursive: true, force: true });
          return;
        } catch (err) {
          if (err.code === 'ENOENT') return;
        }
      }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300 * (i + 1)); } catch (_) {}
    }
  };
  for (const name of ['versions', 'libraries', 'assets', 'runtime', 'game', 'logs']) {
    moveEntry(path.join(LAUNCHER_ROOT, name), path.join(gameRootDir, name));
  }
  moveEntry(path.join(LAUNCHER_ROOT, 'accounts.json'), path.join(loginRootDir, 'accounts.json'));
}
migrateDataLayout();

// 所有 Electron / Chromium 缓存同样落在数据根目录内（随数据一起保留，更新不丢）
const CACHE_DIR = path.join(LAUNCHER_ROOT, '.cache');
const TEMP_DIR = path.join(LAUNCHER_ROOT, '.temp');
for (const dir of [LAUNCHER_ROOT, CACHE_DIR, TEMP_DIR]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}
// 写入归属标记，后续迁移只认带标记或含启动器配置的目录，避免误动用户同名文件夹
try { fs.writeFileSync(path.join(LAUNCHER_ROOT, DATA_MARKER), 'xueCraft launcher data\n', 'utf8'); } catch (_) {}
app.setPath('userData', CACHE_DIR);
app.setPath('cache', CACHE_DIR);
app.setPath('crashDumps', path.join(CACHE_DIR, 'crashDumps'));
app.setPath('logs', path.join(LAUNCHER_ROOT, 'minecraft', 'logs'));
app.setPath('temp', TEMP_DIR);

/** 检测数据目录是否可写（例如被装到 Program Files 时普通权限无法写入） */
function installDirWritable() {
  return dirWritable(LAUNCHER_ROOT);
}
const writable = installDirWritable();

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !SMOKE_TEST) {
  // 直接结束本进程：仅调用 quit() 时 ready 回调仍可能继续执行数据迁移与建窗
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('com.xuecraft.launcher');

function launcherRoot() {
  return LAUNCHER_ROOT;
}

function setupVault() {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      microsoft.setVault({
        encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
        decrypt: (text) => safeStorage.decryptString(Buffer.from(text, 'base64')),
      });
    }
  } catch {
    // 系统不支持加密时退回 base64（仍可正常使用）
  }
}

/**
 * 清理旧版本遗留的失效配置：gameDir 指向已不存在的旧路径（如 C:\...\TraeCraft\game）
 * 时，重置为数据根目录下的 game，避免关闭版本隔离后游戏装到错误位置。
 * 用户自定义的、仍然存在的 gameDir 不会被改动。
 */
function sanitizeConfig() {
  try {
    const cfg = paths.loadConfig();
    if (cfg.gameDir) {
      const g = path.resolve(cfg.gameDir);
      const root = path.resolve(paths.root());
      const underRoot = g === root || g.startsWith(root + path.sep);
      const newDefault = path.join(paths.gameRoot(), 'game');
      // 旧布局的默认游戏目录：数据根/game。搬迁到 minecraft/game 后同步改写配置
      const legacyDefault = path.join(paths.root(), 'game');
      if (g === path.resolve(legacyDefault) && !fs.existsSync(legacyDefault)) {
        paths.saveConfig({ gameDir: newDefault });
      } else if (!underRoot && !fs.existsSync(g)) {
        paths.saveConfig({ gameDir: newDefault });
      }
    }
  } catch {
    // 忽略配置清理失败
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b0f14',
    title: 'xue Craft launcher',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (SMOKE_TEST) mainWindow.setOpacity(1);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (SMOKE_TEST) runSmokeTest();
}

function runSmokeTest() {
  const messages = [];
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    messages.push(`[${level}] ${message} (${sourceId}:${line})`);
  });
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 3500));
      const outDir = path.join(paths.root(), 'smoke');
      fs.mkdirSync(outDir, { recursive: true });
      // 首次启动的协议同意层：截图后按真实交互勾选并同意
      const consentVisible = await mainWindow.webContents.executeJavaScript('Boolean(document.querySelector(".legal-mask"))');
      if (consentVisible) {
        const legalImage = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(outDir, 'ui-legal.png'), legalImage.toPNG());
        await mainWindow.webContents.executeJavaScript('document.querySelector("#legalAgree")?.click()');
        await new Promise((r) => setTimeout(r, 200));
        await mainWindow.webContents.executeJavaScript('document.querySelector("#legalAccept")?.click()');
        await new Promise((r) => setTimeout(r, 1500));
      }
      for (const view of ['home', 'versions', 'download', 'modrinth', 'account', 'settings']) {
        await mainWindow.webContents.executeJavaScript(
          `document.querySelector('.nav-item[data-view="${view}"]')?.click()`
        );
        await new Promise((r) => setTimeout(r, 900));
        const image = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(outDir, `ui-${view}.png`), image.toPNG());
      }
      fs.writeFileSync(path.join(outDir, 'console.log'), messages.join('\n'), 'utf8');
      console.log('SMOKE_OK', messages.filter((m) => m.startsWith('[3]') || m.includes('error')).join(' | '));
    } catch (err) {
      console.error('SMOKE_FAIL', err);
    } finally {
      app.exit(0);
    }
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!writable) {
    dialog.showMessageBoxSync({
      type: 'error',
      title: '安装目录不可写',
      message: '无法在数据目录内写入数据。',
      detail: `所有账号、存档与缓存都保存在 ${LAUNCHER_ROOT}，但当前没有写入权限。\n\n请改用以下任一方式：\n1. 以管理员身份运行本启动器；\n2. 重新安装到你有写入权限的盘符（安装程序默认使用 <盘符>:\\xclcore\\xue Craft launcher）。`,
      buttons: ['退出'],
      noLink: true,
    });
    app.exit(1);
    return;
  }
  paths.init(launcherRoot());
  paths.dirs.root();
  sanitizeConfig();
  setupVault();
  registerIpc(() => mainWindow);
  createWindow();
  if (!migrationOk) {
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '数据目录迁移',
      message: '旧版数据未能迁移到新数据目录。',
      detail: `通常是旧版启动器仍在运行并占用了文件。${migrationNote}，账号、存档与配置不会丢失。请关闭所有正在运行的 xue Craft 启动器后重新打开，即可完成迁移。`,
      buttons: ['我知道了'],
      noLink: true,
    }).catch(() => {});
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

process.on('uncaughtException', (err) => {
  try {
    const dir = path.join(launcherRoot(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'launcher-error.log'), `[${new Date().toISOString()}] ${err.stack || err}\n`);
  } catch {
    // 忽略记录失败
  }
  console.error('[xueCraft] 未捕获异常:', err);
});
