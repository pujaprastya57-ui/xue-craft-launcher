'use strict';

const { app, dialog, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const paths = require('./core/paths');
const { extractZipFile } = require('./core/zip');

// Electron 会把以 .asar 结尾的路径当作 asar 压缩包目录处理，
// 导致解压到磁盘的 app.asar 无法被 stat/open（曾导致“未找到 app.asar”）。
// 这里统一使用未被打补丁的 original-fs 访问更新包文件。
let ofs;
try {
  ofs = require('original-fs');
} catch {
  ofs = fs;
}

const GITHUB_RELEASES =
  'https://github.com/pujaprastya57-ui/xue-craft-launcher/releases/latest/download';
const SITE_ORIGIN = 'https://www.xclcore.com';
const SITE_UPDATES = `${SITE_ORIGIN}/updates`;

/**
 * 更新源顺序：GitHub 优先；超过 5 秒没有响应则自动回退到自建官网。
 * 更新包只包含 app.asar，体积远小于完整安装包。
 */
const UPDATE_SOURCES = [
  {
    id: 'github',
    name: 'GitHub',
    base: GITHUB_RELEASES,
    timeout: 5000,
    referer: 'https://github.com/',
  },
  {
    id: 'site',
    name: '官方网站',
    base: SITE_UPDATES,
    timeout: 20000,
    referer: `${SITE_ORIGIN}/`,
  },
];

/**
 * 更新请求统一使用的标准浏览器 UA。
 * Cloudflare 等 WAF 会拦截 Electron/Node 的默认 UA，更新接口不再携带启动器标识。
 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 构造更新请求头（改动点：模拟正常浏览器请求，避免被 WAF 按 UA/Referer 拦截）。
 * 说明：Host 由 fetch 根据 URL 自动生成，浏览器与 Electron 都禁止手动设置 Host；
 * 只要请求地址是更新域名本身（如 https://www.example.com/updates/latest.json），Host 即正确。
 * 这里不使用任何绕过人机校验的手段，403 仍需在 Cloudflare 侧为更新路径配置放行规则。
 */
function updateHeaders(source, json = true) {
  return {
    'User-Agent': BROWSER_UA,
    Accept: json ? 'application/json, text/plain, */*' : '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Cache-Control': 'no-cache',
    Referer: source.referer || `${source.base}/`,
  };
}

/** 最近一次检测到的更新清单，供下载时复用 */
let lastManifest = null;
/** 检测阶段 GitHub 是否可用；不可用时下载直接走官网，避免重复等待 5 秒 */
let githubReachable = null;

/** 当前启动器版本 */
function currentVersion() {
  return app.getVersion();
}

/** 解析 x.y.z 版本号为数字数组 */
function parseVersion(value) {
  return String(value || '')
    .trim()
    .split(/[._-]/)
    .slice(0, 3)
    .map((n) => parseInt(n, 10) || 0);
}

/** 比较两个版本号：a>b 返回 1，a<b 返回 -1，相等返回 0 */
function compareVersion(a, b) {
  const A = parseVersion(a);
  const B = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (A[i] > B[i]) return 1;
    if (A[i] < B[i]) return -1;
  }
  return 0;
}

const FILENAME_VERSION_RE = /(\d+\.\d+\.\d+)/;

/** 从文件名（xueCraft-Setup-1.4.2.exe）解析版本号 */
function versionFromFileName(filePath) {
  const base = path.basename(filePath);
  const m = base.match(FILENAME_VERSION_RE);
  return m ? m[1] : '';
}

/** 通过 PowerShell 读取 exe 的文件版本信息（作为文件名解析的交叉校验） */
function getFileVersion(filePath) {
  return new Promise((resolve) => {
    try {
      const escaped = filePath.replace(/'/g, "''");
      const ps = `(Get-Item -LiteralPath '${escaped}').VersionInfo.FileVersion`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (data) => {
        out += data.toString();
      });
      child.on('error', () => resolve(''));
      child.on('close', () => resolve(out.trim()));
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve('');
      }, 8000).unref?.();
    } catch {
      resolve('');
    }
  });
}

/** 识别安装包版本：优先文件版本信息，回退到文件名 */
async function detectInstallerVersion(filePath) {
  const byFile = await getFileVersion(filePath);
  const byName = versionFromFileName(filePath);
  if (byFile && parseVersion(byFile)[0]) return byFile;
  return byName;
}

/** 判断是否为 xue Craft launcher 的 NSIS 安装包（便携版 exe 不能用于更新） */
function isLikelyInstaller(filePath) {
  if (!filePath || !/\.exe$/i.test(filePath)) return false;
  const base = path.basename(filePath).toLowerCase();
  const compact = base.replace(/[\s_-]/g, '');
  if (!compact.includes('xuecraft') && !compact.includes('traecraft')) return false;
  if (base.includes('portable')) return false;
  return base.includes('setup') || base.includes('install');
}

/**
 * 直接拉起 NSIS 安装包：
 * /S 静默安装（安装器会自动关闭仍在运行的旧版进程），
 * --force-run 让安装器在装完后自动启动新版本。
 * 全程无控制台窗口，无需额外的脚本助手。
 */
function launchInstaller(filePath) {
  try {
    // 与更新助手相同：主进程直接 spawn 的子进程会随主进程退出被结束，
    // 需通过 cmd /c start 交给系统启动器拉起。
    const command = `start "" "${filePath}" /S --force-run`;
    const child = spawn('cmd.exe', ['/c', command], {
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.on('error', () => {
      shell.openPath(filePath).catch(() => {});
    });
    return true;
  } catch (err) {
    console.error('[xueCraft] 启动安装包失败:', err);
    shell.openPath(filePath).catch(() => {});
    return false;
  }
}

/**
 * 导入并应用安装包：校验版本、向用户确认，确认后在退出时静默安装。
 * 这是“手动导入安装包”的完整包更新方式；在线更新优先使用下方的小体积更新包。
 * @returns {{cancelled?: boolean, applying?: boolean, current: string, detected: string, newer: boolean}}
 */
async function applyInstaller(filePath, { getWindow } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('当前平台不支持通过安装包更新');
  }
  if (!app.isPackaged) {
    throw new Error('开发模式不支持自动更新，请在已安装的正式版本中使用');
  }
  if (!filePath) throw new Error('未选择更新包');
  if (!fs.existsSync(filePath)) throw new Error('更新包文件不存在');
  if (!isLikelyInstaller(filePath)) {
    throw new Error('文件不是有效的安装包（应为 xueCraft-Setup-x.x.x.exe，便携版无法用于更新）');
  }

  const detected = await detectInstallerVersion(filePath);
  const current = currentVersion();
  const newer = detected ? compareVersion(detected, current) > 0 : true;
  const same = detected ? compareVersion(detected, current) === 0 : false;

  const detail = same
    ? '该版本与当前启动器版本相同，仍可重新安装以修复损坏的文件。'
    : newer
      ? '更新完成后会自动启动新版本；账号、存档与设置都保存在安装目录的 data 文件夹内，不会丢失。'
      : '该更新包版本低于当前版本，安装后会降级到旧版本。';

  const result = await dialog.showMessageBox(getWindow ? getWindow() : undefined, {
    type: 'question',
    buttons: ['取消', '开始更新'],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
    title: '更新 xue Craft launcher',
    message: detected
      ? `更新包版本：${detected}\n当前版本：${current}`
      : `当前版本：${current}\n未能识别更新包版本，仍尝试安装。`,
    detail,
  });

  if (result.response !== 1) {
    return { cancelled: true, current, detected, newer };
  }

  // 先拉起安装包，再立即退出本进程；安装器会负责关闭残留进程并在装完后启动新版
  launchInstaller(filePath);
  setTimeout(() => app.exit(0), 1200);
  return { applying: true, current, detected, newer };
}

/* ------------------------------------------------------------------ *
 * 在线增量更新
 * 官网 / GitHub 只托管 app.asar 压缩包（几 MB），不下载完整安装包。
 * ------------------------------------------------------------------ */

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** 便携版解压到临时目录运行，无法原地替换程序文件 */
function isPortable() {
  return Boolean(process.env.PORTABLE_EXECUTABLE_DIR || process.env.PORTABLE_EXECUTABLE_FILE);
}

/** 待安装更新包目录（与游戏数据同根，升级/重启都不会丢） */
function pendingDir() {
  return path.join(paths.root(), 'updater', 'pending');
}

/**
 * 每次下载/导入使用独立子目录，避免旧更新包被占用时 rmdir 抛 EBUSY 导致更新失败。
 * 旧目录只做尽力清理，删不掉就留着，不影响本次更新。
 */
async function createPendingRun() {
  const base = pendingDir();
  await fsp.mkdir(base, { recursive: true });
  const run = path.join(base, `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  await fsp.mkdir(run, { recursive: true });
  try {
    // 只清理 30 分钟前的旧任务：避免并发/重试时误删刚解压好的 app.asar（曾导致“未找到 app.asar”）
    const staleBefore = Date.now() - 30 * 60 * 1000;
    for (const name of await fsp.readdir(base)) {
      if (name === path.basename(run) || name === 'pending.json') continue;
      const full = path.join(base, name);
      try {
        const stat = await fsp.stat(full);
        if (stat.mtimeMs > staleBefore) continue;
      } catch {
        continue;
      }
      await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    /* 旧目录清理失败忽略 */
  }
  return run;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 递归查找 payload 目录中的 app.asar（兼容被二次打包到子目录的更新包） */
function findAsarDeep(dir, depth = 0) {
  if (depth > 3) return '';
  let names;
  try {
    names = ofs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of names) {
    if (entry.isFile() && entry.name.toLowerCase() === 'app.asar') {
      const candidate = path.join(dir, entry.name);
      try {
        if (ofs.statSync(candidate).size > 0) return candidate;
      } catch {
        /* 忽略 */
      }
    }
  }
  for (const entry of names) {
    if (entry.isDirectory()) {
      const found = findAsarDeep(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function listDirNames(dir) {
  try {
    return fs.readdirSync(dir).join('、') || '空';
  } catch {
    return '无法读取';
  }
}

/**
 * 解压完成后定位 app.asar：被杀毒软件 / Windows 索引器短暂占用时会轮询重试，
 * 避免刚写好的文件瞬间读取失败而误报“未找到 app.asar”。
 * @returns {Promise<string>} 找到的绝对路径；超时返回空串
 */
async function locatePayloadAsar(payloadDir, timeoutMs = 8000) {
  const direct = path.join(payloadDir, 'app.asar');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stat = await ofs.promises.stat(direct);
      if (stat.isFile() && stat.size > 0) return direct;
    } catch {
      /* 文件尚未就绪，稍后重试 */
    }
    const deep = findAsarDeep(payloadDir);
    if (deep) return deep;
    if (Date.now() >= deadline) return '';
    await sleep(400);
  }
}

/** 在待安装子目录中解压更新包并定位 app.asar（在线下载与手动导入共用） */
async function extractPayload(dir, zipPath) {
  const payloadDir = path.join(dir, 'payload');
  await fsp.mkdir(payloadDir, { recursive: true });
  await extractZipFile(zipPath, payloadDir);
  const asarPath = await locatePayloadAsar(payloadDir);
  if (!asarPath) {
    throw new Error(`更新包内容无效：未找到 app.asar（解压后目录：${listDirNames(payloadDir)}）`);
  }
  return asarPath;
}

/** 记录待安装状态，重启后由更新助手替换 app.asar */
async function writePendingState(state) {
  await fsp.writeFile(path.join(pendingDir(), 'pending.json'), JSON.stringify(state, null, 2), 'utf8');
}

/** 规范化更新清单，允许 zip 使用相对路径 */
function normalizeManifest(raw, source) {
  if (!raw || typeof raw !== 'object') throw new Error('更新清单格式无效');
  const version = String(raw.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('更新清单缺少有效版本号');
  const pkg = String(raw.zip || raw.package || '').trim();
  if (!pkg) throw new Error('更新清单缺少更新包文件名');
  const zipUrl = new URL(pkg, `${source.base}/`).toString();
  return {
    version,
    notes: String(raw.notes || raw.changelog || '').trim(),
    publishedAt: raw.publishedAt || '',
    size: Number(raw.size || 0),
    sha256: String(raw.sha256 || '').toLowerCase(),
    zipUrl,
    zipName: path.basename(new URL(zipUrl).pathname) || `xueCraft-${version}-update.zip`,
    source: source.id,
    sourceName: source.name,
  };
}

async function fetchManifest(source) {
  const controller = new AbortController();
  // 先限制响应头时间（GitHub 5 秒），拿到响应后再限制清单正文读取时间
  let timer = setTimeout(() => controller.abort(), source.timeout);
  try {
    const res = await fetch(`${source.base}/latest.json?t=${Date.now()}`, {
      signal: controller.signal,
      headers: updateHeaders(source, true),
    });
    // 改动点：Cloudflare 托管挑战/防火墙拦截时给出明确提示，避免只显示 “HTTP 403”
    if (res.status === 403) {
      throw new Error('更新服务器拒绝访问（403）：请求被 WAF 人机校验拦截，需在 Cloudflare 为更新路径放行');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 15000);
    return normalizeManifest(await res.json(), source);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 检测更新：GitHub 优先，5 秒无响应自动回退官网。
 * @param {{onStatus?: (s:object)=>void}} options
 */
async function checkForUpdates({ onStatus } = {}) {
  const current = currentVersion();
  let lastError = null;
  let best = null;

  for (let i = 0; i < UPDATE_SOURCES.length; i++) {
    const source = UPDATE_SOURCES[i];
    try {
      if (onStatus) {
        onStatus({
          phase: 'check',
          source: source.id,
          message: `正在从 ${source.name} 检测更新…`,
        });
      }
      const manifest = await fetchManifest(source);
      if (source.id === 'github') githubReachable = true;
      if (!best || compareVersion(manifest.version, best.version) > 0) best = manifest;
      // GitHub 已给出更高版本时不必再等官网；GitHub 没更新时继续查官网，
      // 避免 GitHub 发版滞后导致用户看不到官网已发布的新版本。
      if (source.id === 'github' && compareVersion(best.version, current) > 0) break;
    } catch (err) {
      lastError = err;
      if (source.id === 'github') githubReachable = false;
      if (onStatus && i < UPDATE_SOURCES.length - 1) {
        onStatus({
          phase: 'check',
          source: source.id,
          message: `${source.name} ${/abort/i.test(err.name + err.message) ? '5 秒内未响应' : '检测失败'}，正在切换到官方网站…`,
        });
      }
    }
  }

  if (!best) {
    throw new Error(`无法连接更新服务器（${lastError ? lastError.message : '网络不可用'}）`);
  }

  const updateAvailable = compareVersion(best.version, current) > 0;
  lastManifest = updateAvailable ? best : null;
  return {
    current,
    latest: best.version,
    updateAvailable,
    notes: best.notes,
    size: best.size,
    source: best.source,
    sourceName: best.sourceName,
    portable: isPortable(),
    packaged: app.isPackaged,
  };
}

/** 安装目录是否可写（每用户安装默认可写；Program Files 可能需要管理员） */
async function canWriteResources() {
  const probe = path.join(process.resourcesPath, `.xuecraft-write-${process.pid}`);
  try {
    await fsp.writeFile(probe, 'ok');
    await fsp.rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 下载文件，响应头/数据块超时都会中止，便于切换更新源 */
async function downloadToFile(
  url,
  dest,
  { timeout = 15000, idleTimeout = 15000, expectedSize = 0, onProgress, headers = {} } = {}
) {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), timeout);
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  const tmp = `${dest}.part`;

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers,
    });
    arm(Math.max(timeout, idleTimeout));
    // 改动点：区分 WAF 拦截与普通 HTTP 错误，便于用户判断是否为 Cloudflare 403
    if (res.status === 403) {
      throw new Error('更新包下载被拒绝（403）：请求被 WAF 人机校验拦截，需在 Cloudflare 为更新路径放行');
    }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);

    const total = Number(res.headers.get('content-length') || expectedSize || 0);
    let done = 0;
    const hash = crypto.createHash('sha256');
    const body = Readable.fromWeb(res.body);

    body.on('data', (chunk) => {
      done += chunk.length;
      hash.update(chunk);
      arm(idleTimeout);
      if (onProgress) onProgress({ done, total });
    });
    await pipeline(body, fs.createWriteStream(tmp));
    await fsp.rename(tmp, dest);
    return { size: done, sha256: hash.digest('hex') };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载更新包（只含 app.asar）。
 * GitHub 优先，失败或 5 秒无响应自动回退官网。
 */
async function downloadUpdate({ onStatus, onProgress } = {}) {
  if (process.platform !== 'win32') throw new Error('当前平台不支持在线更新');
  if (!app.isPackaged) throw new Error('开发模式不支持在线更新，请在已安装的正式版本中使用');
  if (isPortable()) throw new Error('便携版不支持在线覆盖更新，请从官网下载最新便携版');

  const current = currentVersion();
  if (!lastManifest || compareVersion(lastManifest.version, current) <= 0) {
    throw new Error('没有可用的更新，请先检测更新');
  }
  if (!(await canWriteResources())) {
    throw new Error('当前安装目录不可写，请以管理员身份运行启动器，或从官网下载最新安装版覆盖安装');
  }

  const dir = await createPendingRun();

  let manifest = lastManifest;
  let packagePath = '';
  let lastError = null;

  for (let i = 0; i < UPDATE_SOURCES.length; i++) {
    const source = UPDATE_SOURCES[i];
    // 检测阶段已确认 GitHub 不可用时直接跳过
    if (source.id === 'github' && githubReachable === false) continue;
    try {
      // 回退到官网时重新读取该源的清单，避免文件名/版本不一致
      if (source.id !== lastManifest.source) {
        if (onStatus) {
          onStatus({ phase: 'download', source: source.id, message: `正在从 ${source.name} 准备更新包…` });
        }
        manifest = await fetchManifest(source);
        if (compareVersion(manifest.version, current) <= 0) {
          throw new Error('该更新源没有更高版本');
        }
      }

      if (onStatus) {
        onStatus({
          phase: 'download',
          source: source.id,
          message: `正在从 ${source.name} 下载更新包${manifest.size ? `（约 ${formatBytes(manifest.size)}）` : ''}…`,
        });
      }

      packagePath = path.join(dir, manifest.zipName.replace(/[\\/]/g, '_'));
      const info = await downloadToFile(manifest.zipUrl, packagePath, {
        timeout: source.timeout,
        idleTimeout: source.timeout,
        expectedSize: manifest.size,
        headers: updateHeaders(source, false),
        onProgress: (p) =>
          onProgress && onProgress({ ...p, sourceName: source.name, version: manifest.version }),
      });

      if (!/^[0-9a-f]{64}$/.test(manifest.sha256)) {
        throw new Error('更新清单缺少 SHA-256 校验值，已拒绝安装');
      }
      if (info.sha256 !== manifest.sha256) {
        throw new Error('更新包 SHA-256 校验失败');
      }
      if (manifest.size && info.size !== manifest.size) {
        throw new Error('更新包大小不一致，可能未下载完整');
      }

      lastManifest = manifest;
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (packagePath) await fsp.rm(packagePath, { force: true }).catch(() => {});
      packagePath = '';
      if (onStatus && i < UPDATE_SOURCES.length - 1) {
        onStatus({
          phase: 'download',
          source: source.id,
          message: `${source.name} 下载失败，正在切换到官方网站…`,
        });
      }
    }
  }

  if (!packagePath) {
    throw new Error(`更新包下载失败：${lastError ? lastError.message : '未知错误'}`);
  }

  if (onStatus) onStatus({ phase: 'extract', message: '正在解压更新包…' });
  const asarPath = await extractPayload(dir, packagePath);
  await fsp.rm(packagePath, { force: true }).catch(() => {});

  const state = {
    version: manifest.version,
    notes: manifest.notes || '',
    asarPath,
    resourcesPath: process.resourcesPath,
    exePath: process.execPath,
    downloadedAt: new Date().toISOString(),
  };
  await writePendingState(state);

  if (onStatus) {
    onStatus({ phase: 'done', message: `更新包 v${manifest.version} 已下载完成，重启后生效` });
  }
  return { ready: true, version: state.version, notes: state.notes, size: manifest.size };
}

/** 从 app.asar 头部读取 package.json 中的版本号 */
function readAsarVersion(asarPath) {
  let fd;
  try {
    fd = ofs.openSync(asarPath, 'r');
    const sizeBuf = Buffer.alloc(8);
    if (ofs.readSync(fd, sizeBuf, 0, 8, 0) !== 8) return '';
    const headerSize = sizeBuf.readUInt32LE(4);
    if (!headerSize || headerSize > 16 * 1024 * 1024) return '';
    const headerBuf = Buffer.alloc(headerSize);
    if (ofs.readSync(fd, headerBuf, 0, headerSize, 8) !== headerSize) return '';
    const raw = headerBuf.toString('utf8').replace(/^\0+/, '').replace(/\0+$/, '');
    const header = JSON.parse(raw.slice(raw.indexOf('{')));
    const entry = header.files && header.files['package.json'];
    if (!entry || !entry.size) return '';
    const offset = 8 + headerSize + parseInt(entry.offset, 10);
    const pkgBuf = Buffer.alloc(entry.size);
    if (ofs.readSync(fd, pkgBuf, 0, entry.size, offset) !== entry.size) return '';
    const version = String(JSON.parse(pkgBuf.toString('utf8')).version || '');
    return /^\d+\.\d+\.\d+$/.test(version) ? version : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        ofs.closeSync(fd);
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}

/**
 * 手动导入官网下载的增量更新包（zip），解压到待安装目录。
 * 不直接覆盖正在运行的程序文件，由安装步骤在退出后替换。
 */
async function prepareUpdatePackage(filePath) {
  if (process.platform !== 'win32') throw new Error('当前平台不支持导入更新包');
  if (!app.isPackaged) throw new Error('开发模式不支持导入更新包，请在已安装的正式版本中使用');
  if (isPortable()) throw new Error('便携版不支持原地更新，请从官网下载最新便携版');
  if (!filePath || !/\.zip$/i.test(filePath)) throw new Error('请选择 xueCraft 增量更新包（.zip）');
  if (!(await canWriteResources())) {
    throw new Error('当前安装目录不可写，请以管理员身份运行启动器，或下载完整安装版覆盖安装');
  }

  const dir = await createPendingRun();
  const asarPath = await extractPayload(dir, filePath);
  const info = await ofs.promises.stat(asarPath);
  if (info.size < 1024 * 1024) throw new Error('更新包内容异常：app.asar 文件过小');

  let version = readAsarVersion(asarPath);
  if (!version) {
    const matched = path.basename(filePath).match(/(\d+\.\d+\.\d+)/);
    version = matched ? matched[1] : '';
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('无法识别更新包版本，请从官网重新下载');
  }

  const current = currentVersion();
  if (compareVersion(version, current) < 0) {
    throw new Error(`更新包版本 v${version} 低于当前 v${current}`);
  }

  const state = {
    version,
    notes: '手动导入更新包',
    asarPath,
    resourcesPath: process.resourcesPath,
    exePath: process.execPath,
    importedAt: new Date().toISOString(),
  };
  await writePendingState(state);
  return { ready: true, version, sameVersion: compareVersion(version, current) === 0 };
}

/** 更新助手日志：保留在数据目录，更新失败时可以据此定位 */
function applyLogPath() {
  return path.join(paths.root(), 'updater', 'apply.log');
}

/**
 * 重启并在后台替换 app.asar。
 * Electron 退出后才能覆盖正在使用的 asar，因此由独立 PowerShell 进程等待主进程退出。
 *
 * 注意：主进程直接 spawn 的 `detached` 子进程会被 Electron 一并结束，
 * 曾导致点击“立即重启并更新”后既不重启也不更新。这里改为写入 .ps1 脚本，
 * 再用 `cmd /c start` 交给系统启动器拉起，从而真正脱离主进程。
 */
function launchApplyHelper(dir, state) {
  const updaterDir = path.dirname(dir);
  const scriptPath = path.join(updaterDir, 'apply-update.ps1');
  const logPath = applyLogPath();
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const target = path.join(state.resourcesPath, 'app.asar');
  const script = [
    `$targetPid = ${process.pid}`,
    `$src = ${q(state.asarPath)}`,
    `$dst = ${q(target)}`,
    `$exe = ${q(state.exePath)}`,
    `$pending = ${q(dir)}`,
    `$log = ${q(logPath)}`,
    `$self = ${q(scriptPath)}`,
    "function Write-Log([string]$text) { try { [System.IO.File]::AppendAllText($log, ((Get-Date).ToString('s') + ' ' + $text + [Environment]::NewLine)) } catch {} }",
    "Write-Log 'helper started'",
    'for ($w = 0; $w -lt 600; $w++) { if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 100 }',
    "Write-Log 'launcher exited'",
    'Start-Sleep -Milliseconds 600',
    '$ok = $false',
    '$size = 0',
    'for ($i = 0; $i -lt 60; $i++) { try { Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop; $size = (Get-Item -LiteralPath $dst).Length; if ($size -eq (Get-Item -LiteralPath $src).Length) { $ok = $true; break } } catch { Start-Sleep -Milliseconds 500 } }',
    "if ($ok) { Write-Log ('asar replaced, ' + $size + ' bytes'); Remove-Item -LiteralPath $pending -Recurse -Force -ErrorAction SilentlyContinue } else { Write-Log 'asar replace FAILED' }",
    "Write-Log 'restarting launcher'",
    'Start-Process -FilePath $exe',
    'Remove-Item -LiteralPath $self -Force -ErrorAction SilentlyContinue',
  ].join('\r\n');

  // PowerShell 5 需要 BOM 才能正确识别 UTF-8 中的中文路径
  fs.writeFileSync(scriptPath, `\ufeff${script}`, 'utf8');

  const command = `start "" /b powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
  const child = spawn('cmd.exe', ['/c', command], {
    stdio: 'ignore',
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  child.on('error', (err) => console.error('[xueCraft] 启动更新助手失败:', err));
}

/** 等待更新助手写下第一行日志，确认它已经真正运行 */
async function waitHelperStarted(logPath, sizeBefore, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stat = await fsp.stat(logPath);
      if (stat.size > sizeBefore) return true;
    } catch {
      /* 日志尚未生成 */
    }
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

/** 安装已下载的更新包并重启 */
async function installDownloadedUpdate() {
  const dir = pendingDir();
  let state;
  try {
    state = JSON.parse(await fsp.readFile(path.join(dir, 'pending.json'), 'utf8'));
  } catch {
    throw new Error('没有已下载的更新包，请先检测并下载更新');
  }
  if (!state.asarPath || !state.resourcesPath) throw new Error('更新包状态损坏，请重新下载');
  // pending.json 位于数据目录，可能被本地其他程序改写；只接受 pending 目录内的 asar，
  // 资源目录与可执行文件路径一律使用当前进程的真实值。
  const asarPath = path.resolve(state.asarPath);
  const pendingBase = path.resolve(dir) + path.sep;
  if (!asarPath.startsWith(pendingBase) || path.basename(asarPath).toLowerCase() !== 'app.asar') {
    throw new Error('更新包路径异常，请重新下载');
  }
  try {
    await ofs.promises.access(asarPath);
  } catch {
    throw new Error('更新包文件已丢失，请重新下载');
  }
  if (compareVersion(state.version, currentVersion()) < 0) {
    throw new Error('更新包版本低于当前版本');
  }

  const logPath = applyLogPath();
  let sizeBefore = 0;
  try {
    sizeBefore = (await fsp.stat(logPath)).size;
  } catch {
    /* 首次更新时还没有日志 */
  }

  launchApplyHelper(dir, {
    ...state,
    asarPath,
    resourcesPath: process.resourcesPath,
    exePath: process.execPath,
  });

  // 确认助手已启动再退出，避免更新助手没起来而启动器已经关掉
  if (!(await waitHelperStarted(logPath, sizeBefore))) {
    throw new Error('更新助手启动失败，请重试；若仍然失败，请从官网下载最新安装包覆盖安装');
  }
  setTimeout(() => app.exit(0), 300);
  return { applying: true, version: state.version };
}

module.exports = {
  currentVersion,
  compareVersion,
  applyInstaller,
  checkForUpdates,
  downloadUpdate,
  prepareUpdatePackage,
  installDownloadedUpdate,
  SITE_ORIGIN,
};
