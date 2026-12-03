'use strict';

/**
 * OptiFine 自动安装
 *
 * 标准流程（与 HMCL 的 OptiFineInstallTask 一致）：
 *   1. 从 BMCLAPI 镜像获取对应 Minecraft 版本的 OptiFine 版本列表并下载安装器 jar；
 *   2. 确保原版客户端已安装（缺少时自动补装原版）；
 *   3. 若安装器内含 optifine/Patcher.class，调用
 *        java -cp OptiFine.jar optifine.Patcher <原版 client.jar> <OptiFine.jar> <输出库.jar>
 *      生成可被 LaunchWrapper 加载的 OptiFine 库；
 *   4. 提取安装器内置的 launchwrapper-of / launchwrapper-2.0（没有时补 net.minecraft:launchwrapper:1.12）；
 *   5. 生成 inheritsFrom 原版的版本 JSON，注册到本地版本列表。
 *
 * 这样用户无需双击 OptiFine jar，也无需手动选择 .minecraft 目录；安装完成后版本列表中
 * 会直接出现 OptiFine_<MC版本>_<OptiFine版本>，可选中启动。
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const paths = require('../core/paths');
const { fetchJson, downloadFile } = require('../core/http');
const { listZip, readEntryData } = require('../core/zip');
const { mavenToPath } = require('../core/rules');
const meta = require('../mc/meta');
const installer = require('../mc/installer');
const java = require('../mc/java');
const versions = require('../mc/versions');

// OptiFine 官方下载页有 Cloudflare 人机验证，改用 BMCLAPI 镜像（与启动器现有下载镜像一致）
const MIRROR = 'https://bmclapi2.bangbang93.com/optifine';
const TWEAK_CLASS = 'optifine.OptiFineTweaker';
const LAUNCHWRAPPER_112 =
  'https://libraries.minecraft.net/net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar';
const LAUNCHWRAPPER_112_PATH = mavenToPath('net.minecraft:launchwrapper:1.12');
const GAME_DIRS = ['mods', 'saves', 'resourcepacks', 'shaderpacks', 'config', 'logs', 'crash-reports'];

function reportProgress(report, data) {
  if (typeof report === 'function') report(data);
}

/** 预览版安装器文件名以 preview_ 开头，例如 preview_OptiFine_1.20.4_HD_U_I8_pre4.jar */
function isPreviewFile(filename) {
  return /^preview_/i.test(String(filename || ''));
}

/**
 * 从安装器文件名推导 OptiFine 自版本号：
 *   OptiFine_1.20.1_HD_U_I6.jar            -> HD_U_I6
 *   preview_OptiFine_1.20.4_HD_U_I8_pre4.jar -> HD_U_I8_pre4
 */
function selfVersionFromFilename(filename, mcVersion) {
  const base = String(filename || '')
    .replace(/^preview_/i, '')
    .replace(/\.jar$/i, '');
  const prefix = `OptiFine_${mcVersion}_`;
  return base.startsWith(prefix) ? base.slice(prefix.length) : '';
}

/**
 * 查询某个 Minecraft 版本可用的 OptiFine 列表。
 * 返回顺序：正式版在前（新版本优先），预览版在后（新版本优先）；第一项标记 recommended。
 */
async function listVersions(mcVersion) {
  const mc = String(mcVersion || '').trim();
  if (!/^\d[\w.-]*$/.test(mc)) throw new Error(`无效的 Minecraft 版本：${mcVersion}`);

  const rows = await fetchJson(`${MIRROR}/${encodeURIComponent(mc)}`, {
    useMirror: false,
    retries: 2,
    timeout: 30000,
  });
  if (!Array.isArray(rows)) throw new Error(`OptiFine 版本列表格式异常：${mc}`);

  const mapped = rows
    .map((row) => {
      const filename = String(row.filename || '');
      const type = String(row.type || '');
      const patch = String(row.patch || '');
      const selfVersion = selfVersionFromFilename(filename, mc) || (type && patch ? `${type}_${patch}` : '');
      if (!filename || !type || !patch || !selfVersion) return null;
      return {
        mcVersion: mc,
        type,
        patch,
        filename,
        selfVersion,
        preview: isPreviewFile(filename),
        forge: String(row.forge || ''),
        url: `${MIRROR}/${encodeURIComponent(mc)}/${encodeURIComponent(type)}/${encodeURIComponent(patch)}`,
      };
    })
    .filter(Boolean);

  // BMCLAPI 按发布时间正序返回，倒序后新版在前
  const stable = mapped.filter((item) => !item.preview).reverse();
  const preview = mapped.filter((item) => item.preview).reverse();
  return [...stable, ...preview].map((item, index) => ({ ...item, recommended: index === 0 }));
}

/** 原版客户端是 OptiFine 的 inheritsFrom 父版本，缺失时自动补装 */
async function ensureVanilla(mc, report) {
  const versionDir = paths.dirs.version(mc);
  const jarPath = path.join(versionDir, `${mc}.jar`);
  let json = await meta.readLocalVersionJson(mc);
  if (json && fs.existsSync(jarPath)) return { json, jarPath };

  reportProgress(report, {
    phase: 'client',
    message: `正在安装 Minecraft ${mc} 原版（OptiFine 的前置）`,
    completed: 0,
    total: 1,
  });
  await installer.installVersion(mc, { report });
  json = await meta.readLocalVersionJson(mc);
  if (!json || !fs.existsSync(jarPath)) {
    throw new Error(`Minecraft ${mc} 原版安装失败，无法继续安装 OptiFine`);
  }
  return { json, jarPath };
}

/** 选择一个可用的 Java 执行 Patcher；优先 Java 8，没有则使用已检测到的最高版本 */
function resolveJava() {
  const picked = java.pickJava(8) || java.detectInstalled()[0];
  return picked && picked.path ? picked : null;
}

function extractEntry(buffer, entry, dest) {
  const data = readEntryData(buffer, entry);
  paths.ensureDirSync(path.dirname(dest));
  fs.writeFileSync(dest, data);
  return data;
}

/**
 * 安装 OptiFine 并注册版本。
 * @param {string} mcVersion  Minecraft 原版版本号
 * @param {{type?: string, patch?: string, report?: Function}} options
 * @returns {Promise<{id: string, versionId: string, mcVersion: string, selfVersion: string}>}
 */
async function install(mcVersion, options = {}) {
  const mc = String(mcVersion || '').trim();
  const report = options.report;
  const list = await listVersions(mc);
  if (!list.length) throw new Error(`OptiFine 暂未发布 Minecraft ${mc} 的版本`);

  const selected =
    (options.type && options.patch
      ? list.find((item) => item.type === options.type && item.patch === options.patch)
      : null) ||
    list.find((item) => item.recommended) ||
    list[0];

  const base = await ensureVanilla(mc, report);

  // ---------- 1. 下载安装器 ----------
  const cacheDir = paths.ensureDirSync(path.join(paths.root(), 'cache', 'optifine'));
  const installerPath = path.join(cacheDir, selected.filename);
  let installerReady = false;
  try {
    const stat = await fsp.stat(installerPath);
    installerReady = stat.isFile() && stat.size > 1024 * 1024;
  } catch {
    // 未缓存
  }
  if (!installerReady) {
    reportProgress(report, {
      phase: 'client',
      message: `正在下载 OptiFine ${selected.selfVersion}`,
      completed: 0,
      total: 1,
    });
    await downloadFile(selected.url, installerPath, {
      useMirror: false,
      retries: 2,
      timeout: 120000,
      onProgress: (p) =>
        reportProgress(report, {
          phase: 'client',
          message: `正在下载 OptiFine ${selected.selfVersion}`,
          completed: p.done,
          total: p.total || p.done,
          bytesDone: p.done,
          bytesTotal: p.total || 0,
        }),
    });
  }

  // ---------- 2. 生成 OptiFine 库 ----------
  const mavenVersion = `${mc}_${selected.selfVersion}`;
  const optifineRel = mavenToPath(`optifine:OptiFine:${mavenVersion}`);
  const optifinePath = path.join(paths.dirs.libraries(), optifineRel);
  paths.ensureDirSync(path.dirname(optifinePath));

  const installerBuffer = await fsp.readFile(installerPath);
  const entries = listZip(installerBuffer);
  const entryMap = new Map(entries.map((entry) => [entry.name, entry]));

  if (entryMap.has('optifine/Patcher.class')) {
    const runtime = resolveJava();
    if (!runtime) throw new Error('未找到可用的 Java 运行时，无法执行 OptiFine 安装器');
    reportProgress(report, {
      phase: 'patch',
      message: `正在注入 OptiFine ${selected.selfVersion} 补丁`,
      completed: 0,
      total: 1,
    });
    // Patcher 直接操作原版 client.jar，输出带 OptiFine 类的库 jar，避免运行安装器 GUI
    const result = spawnSync(
      runtime.path,
      ['-cp', installerPath, 'optifine.Patcher', base.jarPath, installerPath, optifinePath],
      { encoding: 'utf8', windowsHide: true, timeout: 300000 }
    );
    if (result.status !== 0 || !fs.existsSync(optifinePath)) {
      const detail = String(result.stderr || result.stdout || '').trim().slice(-400);
      throw new Error(`OptiFine 安装器执行失败${detail ? `：${detail}` : `（退出码 ${result.status}）`}`);
    }
  } else {
    // 部分版本没有独立 Patcher，安装器 jar 本身即可作为 OptiFine 库
    await fsp.copyFile(installerPath, optifinePath);
  }

  const optifineStat = await fsp.stat(optifinePath);
  const libraries = [
    {
      name: `optifine:OptiFine:${mavenVersion}`,
      downloads: {
        artifact: {
          path: optifineRel,
          // 本地生成，不提供远程下载地址；启动时直接从 libraries 目录加入 classpath
          url: '',
          size: optifineStat.size,
        },
      },
    },
  ];

  // ---------- 3. LaunchWrapper ----------
  let hasLaunchWrapper = false;

  if (entryMap.has('launchwrapper-2.0.jar')) {
    const rel = mavenToPath('optifine:launchwrapper:2.0');
    const dest = path.join(paths.dirs.libraries(), rel);
    extractEntry(installerBuffer, entryMap.get('launchwrapper-2.0.jar'), dest);
    libraries.push({
      name: 'optifine:launchwrapper:2.0',
      downloads: { artifact: { path: rel, url: '', size: fs.statSync(dest).size } },
    });
    hasLaunchWrapper = true;
  }

  if (entryMap.has('launchwrapper-of.txt')) {
    const lwVersion = readEntryData(installerBuffer, entryMap.get('launchwrapper-of.txt'))
      .toString('utf8')
      .trim();
    const lwJar = entryMap.get(`launchwrapper-of-${lwVersion}.jar`);
    if (lwVersion && lwJar) {
      const rel = mavenToPath(`optifine:launchwrapper-of:${lwVersion}`);
      const dest = path.join(paths.dirs.libraries(), rel);
      extractEntry(installerBuffer, lwJar, dest);
      libraries.push({
        name: `optifine:launchwrapper-of:${lwVersion}`,
        downloads: { artifact: { path: rel, url: '', size: fs.statSync(dest).size } },
      });
      hasLaunchWrapper = true;
    }
  }

  if (!hasLaunchWrapper) {
    const dest = path.join(paths.dirs.libraries(), LAUNCHWRAPPER_112_PATH);
    if (!fs.existsSync(dest)) {
      reportProgress(report, {
        phase: 'client',
        message: '正在下载 LaunchWrapper',
        completed: 0,
        total: 1,
      });
      await downloadFile(LAUNCHWRAPPER_112, dest, {
        useMirror: paths.loadConfig().useMirror !== false,
        retries: 2,
        timeout: 60000,
      });
    }
    libraries.push({
      name: 'net.minecraft:launchwrapper:1.12',
      downloads: {
        artifact: {
          path: LAUNCHWRAPPER_112_PATH,
          url: LAUNCHWRAPPER_112,
          size: fs.statSync(dest).size,
        },
      },
    });
  }

  // ---------- 4. 版本 JSON ----------
  const id = `OptiFine_${mc}_${selected.selfVersion}`;
  const parent = base.json || {};
  const usesModernArgs = Boolean(parent.arguments && Array.isArray(parent.arguments.game));
  const now = new Date().toISOString();
  const patchJson = {
    id,
    inheritsFrom: mc,
    type: 'release',
    mainClass: 'net.minecraft.launchwrapper.Launch',
    time: now,
    releaseTime: now,
    libraries,
  };

  if (usesModernArgs) {
    patchJson.arguments = { game: ['--tweakClass', TWEAK_CLASS] };
  } else {
    // 1.12 及更早版本使用 minecraftArguments；必须保留父版本原有参数再追加 tweakClass
    patchJson.minecraftArguments = `${parent.minecraftArguments || ''} --tweakClass ${TWEAK_CLASS}`.trim();
  }

  await paths.writeJson(path.join(paths.dirs.version(id), `${id}.json`), patchJson);

  // 与 installer.installVersion 保持一致，提前创建版本隔离目录
  const gameDir = paths.gameDir(id);
  for (const sub of GAME_DIRS) paths.ensureDirSync(path.join(gameDir, sub));

  return {
    ok: true,
    id,
    versionId: id,
    mcVersion: mc,
    selfVersion: selected.selfVersion,
    type: selected.type,
    patch: selected.patch,
    filename: selected.filename,
  };
}

/** 某些 Minecraft 版本是否已安装过 OptiFine（用于光影加载器引导） */
async function findInstalled(mcVersion) {
  const mc = String(mcVersion || '').trim();
  const list = await versions.listLocalVersions();
  return list.filter((item) => item.loader === 'optifine' && item.gameVersion === mc);
}

module.exports = { listVersions, install, findInstalled };
