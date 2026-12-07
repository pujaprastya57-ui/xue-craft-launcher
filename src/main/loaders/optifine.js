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
 *   5. 把 OptiFine 库与 LaunchWrapper 启动参数合并进目标版本 JSON（原地写入，不新建版本）。
 *
 * 这样用户无需双击 OptiFine jar，也无需手动选择 .minecraft 目录；加装完成后选中的版本
 * 本身即可直接启动并加载 OptiFine，版本列表不会多出副本。
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('../core/paths');
const { fetchJson, downloadFile } = require('../core/http');
const { listZip, readEntryData } = require('../core/zip');
const { mavenToPath } = require('../core/rules');
const meta = require('../mc/meta');
const installer = require('../mc/installer');
const java = require('../mc/java');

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
  const result = await installer.installVersion(mc, { report });
  if (result.failedCount) throw new Error(`原版依赖下载失败：${result.failedCount} 个文件`);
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

/**
 * 异步执行 OptiFine Patcher。
 * 不能用 spawnSync：同步等待 Java 进程会阻塞 Electron 主进程事件循环，
 * 注入期间进度事件与 IPC 响应全部发不出去，界面就会「卡在 0%」。
 */
function runPatcher(javaPath, args, timeout = 300000) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;

    const finish = (status, reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status, stdout, stderr, reason });
    };

    const child = spawn(javaPath, args, { windowsHide: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      stderr += String((err && err.message) || err);
      finish(null, 'error');
    });
    child.on('close', (code) => finish(code, code === 0 ? 'ok' : 'failed'));

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已自行退出
      }
      finish(null, 'timeout');
    }, timeout);
  });
}

function extractEntry(buffer, entry, dest) {
  const data = readEntryData(buffer, entry);
  paths.ensureDirSync(path.dirname(dest));
  fs.writeFileSync(dest, data);
  return data;
}

/**
 * 安装 OptiFine。
 *
 * 两种模式：
 *   - 传 options.targetVersionId：原地写入用户选中的那个版本（不新建版本目录、不复制实例）；
 *   - 不传 targetVersionId：保留旧的「注册独立 OptiFine_<mc>_<ver> 版本」行为。
 *
 * @param {string} mcVersion  Minecraft 原版版本号（target 模式下以目标版本 json 为准）
 * @param {{type?: string, patch?: string, report?: Function, targetVersionId?: string}} options
 * @returns {Promise<{id: string, versionId: string, mcVersion: string, selfVersion: string}>}
 */
async function install(mcVersion, options = {}) {
  const targetId = String(options.targetVersionId || '').trim();
  const targetJson = targetId ? await meta.readLocalVersionJson(targetId) : null;
  let forgeModMode = false;
  if (targetId && !targetJson) throw new Error(`目标版本不存在：${targetId}`);
  if (targetId) {
    const libs = (targetJson.libraries || []).map((lib) => lib.name || '').join(' ');
    const hasOptiFine = /optifine:OptiFine/i.test(libs);
    if (hasOptiFine) throw new Error(`版本 ${targetId} 已安装 OptiFine，无需重复安装`);
    const otherLoader = /net\.fabricmc/.test(libs)
      ? 'Fabric'
      : /net\.neoforged/.test(libs)
        ? 'NeoForge'
        : /net\.minecraftforge/.test(libs)
          ? 'Forge'
          : '';
    // Forge 版本：OptiFine 安装包内含 META-INF/mods.toml，可直接作为模组放进 mods，不启动补丁流程。
    // Fabric / NeoForge 无法用这种方式加载 OptiFine，仍需原版版本。
    forgeModMode = otherLoader === 'Forge';
    if (otherLoader && !forgeModMode) {
      throw new Error(`版本 ${targetId} 已安装 ${otherLoader}，OptiFine 只能添加到原版或 Forge 版本`);
    }
  }

  const mc = String(
    targetId ? targetJson.inheritsFrom || targetJson.id || targetId : mcVersion || ''
  ).trim();
  const report = options.report;
  const list = await listVersions(mc);
  if (!list.length) throw new Error(`OptiFine 暂未发布 Minecraft ${mc} 的版本`);

  const explicit = options.type !== undefined || options.patch !== undefined;
  const selected = explicit
    ? list.find((item) => item.type === options.type && item.patch === options.patch)
    : list.find((item) => item.recommended) || list[0];
  if (!selected) throw new Error('所选 OptiFine 版本无效或已不可用');
  if (forgeModMode) {
    const context = await require('../modrinth/installer').versionContext(targetId);
    if (!isForgeCompatible(selected, context.gameVersion, forgeVersion(context.json, context.gameVersion))) {
      throw new Error('无法确认所选 OptiFine 与当前 Forge 版本兼容');
    }
    paths.saveConfig({ isolation: true });
  }

  // 原地模式下客户端 jar 位于目标版本（或它的父版本）目录，绝不新建版本目录
  const baseId = targetId ? targetJson.inheritsFrom || targetId : mc;
  // Forge 模组模式不修补原版 client，无需补装原版
  const base = forgeModMode ? { json: targetJson, jarPath: '' } : await ensureVanilla(baseId, report);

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

  // ---------- 1.5 Forge 模组模式 ----------
  // OptiFine 安装包本身带 Forge 的 mods.toml，直接放进目标版本的 mods 目录即可，
  // 不改版本 json、不注入 LaunchWrapper，Forge 版本保持原有启动方式。
  if (forgeModMode) {
    const modsDir = paths.ensureDirSync(path.join(paths.gameDir(targetId), 'mods'));
    const modDest = path.join(modsDir, selected.filename);
    await fsp.copyFile(installerPath, modDest);
    reportProgress(report, {
      phase: 'done',
      message: `OptiFine ${selected.selfVersion} 已作为 Forge 模组添加到版本 ${targetId}`,
      completed: 1,
      total: 1,
    });
    return {
      ok: true,
      id: targetId,
      versionId: targetId,
      mcVersion: mc,
      selfVersion: selected.selfVersion,
      type: selected.type,
      patch: selected.patch,
      filename: selected.filename,
      mode: 'mod',
    };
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
    const result = await runPatcher(runtime.path, [
      '-cp',
      installerPath,
      'optifine.Patcher',
      base.jarPath,
      installerPath,
      optifinePath,
    ]);
    if (result.reason === 'timeout') {
      throw new Error('OptiFine 安装器执行超时（超过 5 分钟），请检查 Java 环境后重试');
    }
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
  const parent = base.json || {};
  const now = new Date().toISOString();

  // 原地模式：OptiFine 折叠进目标版本 json，版本 id / 目录保持不变
  if (targetId) {
    const merged = { ...targetJson };
    merged.id = targetId;
    merged.mainClass = 'net.minecraft.launchwrapper.Launch';
    merged.time = now;
    // 去重合并：目标版本原有库（原版 + 已装加载器）优先，避免重复条目
    const seen = new Set();
    merged.libraries = [];
    for (const lib of [...(targetJson.libraries || []), ...libraries]) {
      const key = lib && lib.name ? lib.name : JSON.stringify(lib);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.libraries.push(lib);
    }

    const ownGameArgs = merged.arguments && Array.isArray(merged.arguments.game);
    if (merged.inheritsFrom && !ownGameArgs) {
      // 目标版本本身带 inheritsFrom：只写增量参数，父版本参数由继承解析补全，避免重复
      merged.arguments = { game: ['--tweakClass', TWEAK_CLASS], jvm: [] };
    } else {
      const hasModernGameArgs =
        ownGameArgs ||
        (!merged.minecraftArguments && parent.arguments && Array.isArray(parent.arguments.game));
      if (hasModernGameArgs) {
        merged.arguments = {
          game: [...((merged.arguments && merged.arguments.game) || (parent.arguments && parent.arguments.game) || []), '--tweakClass', TWEAK_CLASS],
          jvm: [...((merged.arguments && merged.arguments.jvm) || (parent.arguments && parent.arguments.jvm) || [])],
        };
        delete merged.minecraftArguments;
      } else {
        merged.minecraftArguments = `${merged.minecraftArguments || parent.minecraftArguments || ''} --tweakClass ${TWEAK_CLASS}`.trim();
      }
    }
    delete merged._inheritsChain;
    delete merged.assetIndexId;

    const file = meta.versionJsonPath(targetId);
    await fsp.copyFile(file, `${file}.bak`).catch(() => {});
    await paths.writeJson(file, merged);

    reportProgress(report, {
      phase: 'done',
      message: `OptiFine ${selected.selfVersion} 已添加到版本 ${targetId}`,
      completed: 1,
      total: 1,
    });

    return {
      ok: true,
      id: targetId,
      versionId: targetId,
      mcVersion: mc,
      selfVersion: selected.selfVersion,
      type: selected.type,
      patch: selected.patch,
      filename: selected.filename,
    };
  }

  // 旧模式：注册独立 OptiFine_<mc>_<ver> 版本
  const id = `OptiFine_${mc}_${selected.selfVersion}`;
  const usesModernArgs = Boolean(parent.arguments && Array.isArray(parent.arguments.game));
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

  // 必须发送 done，渲染层据此关闭进度卡并刷新版本列表
  reportProgress(report, {
    phase: 'done',
    message: `OptiFine ${selected.selfVersion} 安装完成`,
    completed: 1,
    total: 1,
  });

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

/** 版本 mods 目录里是否存在 OptiFine 安装包（Forge 模组模式） */
async function hasOptiFineMod(versionId) {
  try {
    const files = await fsp.readdir(path.join(paths.gameDir(versionId), 'mods'));
    return files.some((name) => /^(preview_)?OptiFine.*\.jar$/i.test(name));
  } catch {
    return false;
  }
}

/**
 * 某些 Minecraft 版本是否已安装过 OptiFine（用于光影加载器引导）。
 * 原地安装后版本 id 不再带 OptiFine 前缀，因此按 libraries 判断；
 * Forge 模组模式不会写 libraries，改为检查 mods 目录。
 */
async function findInstalled(mcVersion, targetVersionId) {
  const mc = String(mcVersion || '').trim();
  const target = String(targetVersionId || '').trim();
  const dir = paths.dirs.versions();
  let ids = [];
  if (target) {
    ids = [target];
  } else {
    try {
      ids = (await fsp.readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }
  const result = [];
  for (const id of ids) {
    const json = await paths.readJson(path.join(dir, id, `${id}.json`), null);
    if (!json) continue;
    const gameVersion = json.inheritsFrom || json.id || id;
    if (gameVersion !== mc) continue;
    const libs = (json.libraries || []).map((lib) => lib.name || '').join(' ');
    const hasLib = /optifine:OptiFine/i.test(libs);
    if (!hasLib && !(await hasOptiFineMod(id))) continue;
    result.push({ id, gameVersion, loader: 'optifine', mode: hasLib ? 'tweak' : 'mod' });
  }
  return result;
}

function forgeVersion(json, mc) {
  const lib = (json.libraries || []).find((item) => /^net\.minecraftforge:(forge|fmlloader):/.test(item.name || ''));
  return lib ? lib.name.split(':')[2].replace(`${mc}-`, '') : '';
}

function isForgeCompatible(build, mc, version) {
  const required = String(build.forge || '').trim().replace(`${mc}-`, '');
  const actual = String(version || '').trim().replace(`${mc}-`, '');
  return Boolean(required && actual && /^\d+(\.\d+)+$/.test(required) && required === actual);
}

module.exports = { listVersions, install, findInstalled, forgeVersion, isForgeCompatible };
