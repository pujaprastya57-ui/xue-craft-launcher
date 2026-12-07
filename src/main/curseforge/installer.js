'use strict';

/**
 * CurseForge 资源安装
 *
 * 安全规则（与原有逻辑对齐）：
 *   - 资源只安装到当前选中版本的隔离目录；
 *   - 不在后台静默批量下载前置 Mod，前置仅通过弹窗引导用户自行确认；
 *   - 下载完成后按 CurseForge 提供的 SHA-1 校验；接口未提供哈希时返回 hashVerified=false，
 *     由界面提示用户自行核对安全性；
 *   - CurseForge 文件未开放第三方下载（downloadUrl 为空）时给出明确提示，不绕过平台限制。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const paths = require('../core/paths');
const { downloadFile } = require('../core/http');
const { DownloadQueue } = require('../core/download');
const { listZip, readEntryData } = require('../core/zip');
const meta = require('../mc/meta');
const fabric = require('../loaders/fabric');
const forge = require('../loaders/forge');
const api = require('./api');
const { versionContext } = require('../modrinth/installer');

const CONTENT_DIRS = {
  mod: 'mods',
  resourcepack: 'resourcepacks',
  shader: 'shaderpacks',
};

function safeJoin(base, relative) {
  const target = path.resolve(base, String(relative).replace(/^[/\\]+/, ''));
  const root = path.resolve(base);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`非法路径：${relative}`);
  return target;
}

function slugify(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'modpack'
  );
}

async function resolveFileUrl(version) {
  const file = api.primaryFile(version);
  if (file && file.url) return file;
  if (!version || !version.id || !version.projectId) {
    throw new Error('该 CurseForge 文件没有可用的下载地址');
  }
  let url = '';
  try {
    url = await api.resolveDownloadUrl(version.projectId, version.id);
  } catch (err) {
    // 只有「资源不存在 / 接口明确拒绝」才按未开放第三方下载处理；
    // 网络、超时、限流、鉴权错误照实抛出，避免把镜像故障误报成作者限制下载
    if (!err || (err.code !== 'not_found' && err.code !== 'http')) throw err;
  }
  if (!url) {
    throw new Error(
      '该 CurseForge 文件未开放第三方下载，请前往 CurseForge 资源页面手动下载（启动器不会绕过作者设置）'
    );
  }
  return {
    url,
    filename: version.file_name,
    size: 0,
    hashes: file && file.hashes ? file.hashes : {},
    hashesAvailable: Boolean(file && file.hashes && file.hashes.sha1),
    primary: true,
  };
}

/**
 * 安装单个 CurseForge 资源（Mod / 资源包 / 光影 / 数据包）。
 * 注意：不自动安装前置，前置由依赖弹窗引导用户自行安装。
 */
async function installContent({
  projectId,
  versionId,
  targetVersionId,
  contentType = 'mod',
  world = '',
  loader = '',
  report,
}) {
  const { gameVersion, loader: targetLoader, json } = await versionContext(targetVersionId);
  let chosen = null;
  if (versionId) {
    chosen = await api.getVersion(projectId, versionId);
  } else {
    const versions = await api.getVersions(projectId, {
      gameVersion,
      // 光影 / 资源包 / 数据包的文件不带 Fabric / Forge 标签，只有 Mod 才按加载器过滤
      loader: contentType === 'mod' ? loader || (targetLoader !== 'vanilla' ? targetLoader : '') : '',
    });
    chosen = versions[0] || null;
  }
  if (!chosen) throw new Error('没有与当前版本兼容的 CurseForge 资源文件');

  const project = await api.getProject(projectId).catch(() => ({ title: projectId, slug: projectId }));
  const gameDir = paths.dirs.version(targetVersionId);
  if (!fs.existsSync(path.join(gameDir, `${targetVersionId}.json`))) {
    throw new Error(`目标版本「${targetVersionId}」尚未安装完成，无法安装资源`);
  }
  const hasOptiFine = /optifine:OptiFine/i.test(JSON.stringify(json.libraries || []));
  if (targetLoader === 'vanilla' && (contentType === 'mod' || (contentType === 'shader' && !hasOptiFine))) {
    throw new Error('目标版本为原版，请先安装 Fabric / Forge / NeoForge 后再安装该资源');
  }

  let targetDir;
  if (contentType === 'datapack') {
    const worldName = String(world || '').trim();
    if (!worldName || path.basename(worldName) !== worldName) throw new Error('请选择要安装数据包的存档');
    targetDir = path.join(gameDir, 'saves', worldName, 'datapacks');
  } else {
    targetDir = path.join(gameDir, CONTENT_DIRS[contentType] || 'mods');
  }
  await fsp.mkdir(targetDir, { recursive: true });

  const file = await resolveFileUrl(chosen);
  const dest = safeJoin(targetDir, file.filename);
  if (report) report({ phase: 'download', message: `正在下载 ${project.title}`, completed: 0, total: 1 });
  await downloadFile(file.url, dest, {
    sha1: (file.hashes && file.hashes.sha1) || '',
    size: file.size || 0,
    useMirror: false,
    onProgress: (p) =>
      report &&
      report({ phase: 'download', message: `正在下载 ${project.title}`, completed: p.done, total: p.total }),
  });

  const hashVerified = Boolean(file.hashes && file.hashes.sha1);
  if (report) {
    report({
      phase: 'done',
      message: hashVerified
        ? '资源安装完成，SHA-1 校验通过'
        : '资源安装完成（CurseForge 未提供哈希，请自行核对文件安全）',
      completed: 1,
      total: 1,
    });
  }
  return {
    source: 'curseforge',
    installed: [{ title: project.title, filename: file.filename, path: dest }],
    targetDir,
    hashVerified,
  };
}

/* ---------------- 整合包 ---------------- */

/** 解析 CurseForge manifest.json 中的加载器信息 */
function parseManifestLoader(manifest) {
  const list = (manifest.minecraft && manifest.minecraft.modLoaders) || [];
  const entry = list.find((item) => item.primary) || list[0] || null;
  if (!entry) return { loader: 'vanilla', version: '' };
  const id = String(entry.id || '');
  const dash = id.indexOf('-');
  const name = (dash >= 0 ? id.slice(0, dash) : id).toLowerCase();
  const version = dash >= 0 ? id.slice(dash + 1) : '';
  if (name === 'quilt') throw new Error('暂不支持 Quilt 整合包，请选择 Fabric / Forge / NeoForge 整合包');
  if (['forge', 'fabric', 'neoforge'].includes(name)) return { loader: name, version };
  return { loader: 'vanilla', version: '' };
}

async function ensurePackBase(mcVersion, loader, loaderVersion, report) {
  if (loader === 'fabric') {
    const result = await fabric.installFabric(mcVersion, loaderVersion, { report });
    return result.id;
  }
  if (loader === 'neoforge') {
    const result = await forge.installNeoForge(mcVersion, loaderVersion, { report });
    return result.id;
  }
  if (loader === 'forge') {
    const artifact = loaderVersion.startsWith(`${mcVersion}-`)
      ? loaderVersion
      : `${mcVersion}-${loaderVersion}`;
    const result = await forge.installForge(mcVersion, artifact, { report });
    return result.id;
  }
  const result = await meta.ensureVersionJson(mcVersion);
  const installer = require('../mc/installer');
  await installer.installVersion(mcVersion, { report });
  return result.id;
}

async function readPackJson(dir) {
  return paths.readJson(path.join(dir, 'xuecraft-pack.json'), null);
}

/** 查找已安装的同名 CurseForge 整合包，用于原地更新 */
async function findExistingPackId(title, mcVersion) {
  const slug = slugify(title);
  let entries = [];
  try {
    entries = await fsp.readdir(paths.dirs.versions(), { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const packMeta = await readPackJson(path.join(paths.dirs.versions(), entry.name));
    if (!packMeta || packMeta.source !== 'curseforge') continue;
    if (packMeta.gameVersion && packMeta.gameVersion !== mcVersion) continue;
    if (slugify(packMeta.title || '') === slug) return entry.name;
  }
  return '';
}

/** 解压整合包 overrides 目录 */
async function extractOverrides(zipBuffer, packDir, folder = 'overrides') {
  const prefix = `${String(folder || 'overrides').replace(/\/+$/, '')}/`;
  const files = [];
  for (const entry of listZip(zipBuffer)) {
    if (entry.name.endsWith('/') || !entry.name.startsWith(prefix)) continue;
    const relative = entry.name.slice(prefix.length);
    const dest = safeJoin(packDir, relative);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, readEntryData(zipBuffer, entry));
    files.push(relative);
  }
  return { files };
}

/** 删除旧整合包中不再包含的托管文件 */
async function removeStalePackFiles(packDir, oldManifest, keepFiles) {
  if (!oldManifest) return 0;
  const keep = new Set(keepFiles.map((name) => String(name).replace(/\\/g, '/')));
  let removed = 0;
  for (const rel of [...(oldManifest.files || []), ...(oldManifest.overrides || [])]) {
    const clean = String(rel || '').replace(/\\/g, '/');
    if (!clean || keep.has(clean)) continue;
    try {
      await fsp.rm(safeJoin(packDir, clean), { force: true });
      removed++;
    } catch {
      // 忽略无法删除的文件
    }
  }
  return removed;
}

/**
 * 从 CurseForge 整合包 zip 安装或更新。
 * zip 内需要包含 manifest.json（manifestType = minecraftModpack）。
 */
async function installModpackBuffer(zipBuffer, { report, packMeta = {} } = {}) {
  const entries = listZip(zipBuffer);
  const manifestEntry = entries.find((e) => e.name === 'manifest.json');
  if (!manifestEntry) {
    throw new Error('不是有效的 CurseForge 整合包：缺少 manifest.json');
  }
  let manifest;
  try {
    manifest = JSON.parse(readEntryData(zipBuffer, manifestEntry).toString('utf8'));
  } catch {
    throw new Error('CurseForge 整合包 manifest.json 解析失败');
  }
  const mcVersion = manifest.minecraft && manifest.minecraft.version;
  if (!mcVersion) throw new Error('整合包未指定 Minecraft 版本');

  const { loader, version: loaderVersion } = parseManifestLoader(manifest);
  const title = packMeta.title || manifest.name || 'CurseForge 整合包';
  const existingId = await findExistingPackId(title, mcVersion);
  const packId = existingId || `${slugify(title)}-${mcVersion}`;
  const packDir = paths.dirs.version(packId);
  const packJsonPath = path.join(packDir, `${packId}.json`);
  const updating = fs.existsSync(packJsonPath);
  const oldMeta = updating ? await readPackJson(packDir) : null;
  const oldManifest = updating
    ? await paths.readJson(path.join(packDir, 'xuecraft-pack-files.json'), null)
    : null;

  if (report) report({ phase: 'pack-files', message: `正在准备 ${packMeta.title || title} 的基础版本` });
  const baseVersionId = await ensurePackBase(mcVersion, loader, loaderVersion, report);
  const baseJson = await paths.readJson(
    path.join(paths.dirs.version(baseVersionId), `${baseVersionId}.json`),
    null
  );
  if (!baseJson) throw new Error('加载器版本文件缺失');
  await paths.writeJson(packJsonPath, { ...baseJson, id: packId, type: 'release' });
  await fsp.mkdir(path.join(packDir, 'mods'), { recursive: true });

  // 解析整合包内所有文件：先批量拿文件信息，拿不到下载地址时再单独换取
  const manifestFiles = Array.isArray(manifest.files) ? manifest.files : [];
  const fileIds = manifestFiles.map((item) => Number(item.fileID)).filter((n) => Number.isFinite(n));
  const fileInfos = fileIds.length ? await api.getFiles(fileIds) : [];
  const infoByFileId = new Map(fileInfos.map((version) => [version.id, version]));

  const queue = new DownloadQueue({ concurrency: 8, useMirror: false, phase: 'pack-files' });
  const managedFiles = [];
  let skipped = 0;
  for (const item of manifestFiles) {
    const info = infoByFileId.get(String(item.fileID));
    if (!info) {
      skipped++;
      continue;
    }
    let file = api.primaryFile(info);
    let url = file && file.url;
    if (!url) {
      try {
        url = await api.resolveDownloadUrl(item.projectID, item.fileID);
      } catch (err) {
        // 与单个资源安装保持一致：只有资源不存在 / 接口拒绝才跳过，网络类错误直接中止
        if (!err || (err.code !== 'not_found' && err.code !== 'http')) throw err;
        url = '';
      }
      file = file || {
        filename: info.file_name,
        size: 0,
        hashes: {},
        hashesAvailable: false,
      };
    }
    if (!url || !file || !file.filename) {
      skipped++;
      continue;
    }
    const relative = path.posix.join('mods', file.filename);
    const dest = safeJoin(packDir, relative);
    managedFiles.push(relative);
    queue.add({
      url,
      dest,
      sha1: (file.hashes && file.hashes.sha1) || '',
      size: file.size || 0,
      name: file.filename,
    });
  }

  queue.on('progress', (p) =>
    report && report({ ...p, message: updating ? '正在更新 CurseForge 整合包内容' : '正在下载 CurseForge 整合包内容' })
  );
  const queueResult = await queue.run();

  if (report) report({ phase: 'pack-files', message: '正在解压整合包配置与覆盖文件' });
  const overrideResult = await extractOverrides(zipBuffer, packDir, manifest.overrides || 'overrides');
  const allManaged = [...managedFiles, ...overrideResult.files];
  const removed = updating ? await removeStalePackFiles(packDir, oldManifest, allManaged) : 0;

  await paths.writeJson(path.join(packDir, 'xuecraft-pack-files.json'), {
    files: managedFiles,
    overrides: overrideResult.files,
  });
  await paths.writeJson(path.join(packDir, 'xuecraft-pack.json'), {
    projectId: packMeta.projectId || (oldMeta && oldMeta.projectId) || '',
    slug: packMeta.slug || (oldMeta && oldMeta.slug) || '',
    title,
    icon: packMeta.icon || (oldMeta && oldMeta.icon) || '',
    versionId: packMeta.versionId || (oldMeta && oldMeta.versionId) || '',
    versionNumber: packMeta.versionNumber || '',
    gameVersion: mcVersion,
    loader,
    loaderVersion,
    dependencies: { minecraft: mcVersion, [`${loader}-loader`]: loaderVersion },
    source: 'curseforge',
    fileName: packMeta.fileName || '',
    installedAt: (oldMeta && oldMeta.installedAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const failed = queueResult.failed.length;
  if (report) {
    const action = updating ? '更新' : '安装';
    report({
      phase: 'done',
      message: failed
        ? `整合包${action}完成，${failed} 个文件失败${skipped ? `，${skipped} 个文件跳过` : ''}`
        : `整合包${action}完成${skipped ? `，${skipped} 个文件跳过` : ''}`,
      completed: 1,
      total: 1,
    });
  }
  return {
    source: 'curseforge',
    versionId: packId,
    title,
    icon: packMeta.icon || (oldMeta && oldMeta.icon) || '',
    updated: updating,
    removed,
    failed,
    skipped,
  };
}

/** 安装 CurseForge 整合包 */
async function installModpack({ projectId, versionId, report }) {
  const project = await api.getProject(projectId);
  const chosen = versionId
    ? await api.getVersion(projectId, versionId)
    : (await api.getVersions(projectId))[0];
  if (!chosen) throw new Error('该 CurseForge 整合包没有可用版本');
  const file = await resolveFileUrl(chosen);
  if (!/\.zip$/i.test(file.filename)) {
    throw new Error('该版本不是 CurseForge 整合包格式（.zip）');
  }

  const cacheDir = paths.ensureDirSync(path.join(paths.root(), 'cache', 'curseforge'));
  const packPath = path.join(cacheDir, `${chosen.id}-${file.filename}`);
  if (report) report({ phase: 'download', message: `正在下载整合包 ${project.title}`, completed: 0, total: 1 });
  await downloadFile(file.url, packPath, {
    sha1: (file.hashes && file.hashes.sha1) || '',
    size: file.size || 0,
    useMirror: false,
    onProgress: (p) =>
      report &&
      report({ phase: 'download', message: '正在下载整合包', completed: p.done, total: p.total }),
  });
  const zipBuffer = await fsp.readFile(packPath);
  return installModpackBuffer(zipBuffer, {
    report,
    packMeta: {
      projectId: project.id,
      slug: project.slug,
      title: project.title,
      icon: project.icon_url,
      versionId: chosen.id,
      versionNumber: chosen.version_number,
      fileName: file.filename,
    },
  });
}

module.exports = {
  CONTENT_DIRS,
  installContent,
  installModpack,
  installModpackBuffer,
  parseManifestLoader,
};
