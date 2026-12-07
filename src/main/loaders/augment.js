'use strict';

/**
 * 在当前版本上「原地加装」加载器（Fabric / Forge / NeoForge）
 *
 * 与旧逻辑的区别：
 *   - 旧逻辑会新建 <mc>-forge-xxx / fabric-loader-xxx 版本目录，产生第二份「版本实例」；
 *   - 新逻辑始终只保留用户选中的这一个版本目录，把加载器 json 折叠进目标版本 json：
 *       mainClass 覆盖、libraries 去重追加、arguments 拼接、inheritsFrom 按需保留。
 *   - 折叠完成后只补齐加载器自身缺少的依赖库（原版 client / libraries 已存在且 sha1 有效会跳过），
 *     不会重复下载原版资源。
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const paths = require('../core/paths');
const meta = require('../mc/meta');
const installer = require('../mc/installer');
const fabric = require('./fabric');
const forge = require('./forge');

/** 从 version json 的 libraries 判断已挂载的加载器 */
function detectLoaderKind(json) {
  const libs = (json.libraries || []).map((l) => l.name || '').join(' ');
  if (/net\.fabricmc/.test(libs)) return 'fabric';
  if (/net\.neoforged/.test(libs)) return 'neoforge';
  if (/net\.minecraftforge/.test(libs)) return 'forge';
  if (/optifine:OptiFine/i.test(libs)) return 'optifine';
  return null;
}

/** 按完整坐标去重合并 libraries（目标版本原有库优先） */
function mergeLibraries(targetLibs, loaderLibs) {
  const seen = new Set();
  const merged = [];
  for (const lib of [...(targetLibs || []), ...(loaderLibs || [])]) {
    const key = lib && lib.name ? lib.name : JSON.stringify(lib);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(lib);
  }
  return merged;
}

/**
 * 把加载器版本 json 折叠进目标版本 json（不新增版本目录）
 * @returns {object} 合并后的、可直接启动的版本 json
 */
function foldLoaderJson(targetJson, loaderJson, targetId) {
  const merged = { ...targetJson };
  merged.id = targetId;

  // 目标版本本身没有父版本时，不能再把自己设为 inheritsFrom（否则形成自引用）；
  // 目标版本原本已有 inheritsFrom 的，继续沿用原继承关系。
  if (targetJson.inheritsFrom) merged.inheritsFrom = targetJson.inheritsFrom;
  else delete merged.inheritsFrom;

  if (loaderJson.mainClass) merged.mainClass = loaderJson.mainClass;
  merged.libraries = mergeLibraries(targetJson.libraries, loaderJson.libraries);

  const hasModernArgs = Boolean(
    (loaderJson.arguments && (loaderJson.arguments.game || loaderJson.arguments.jvm)) ||
      (targetJson.arguments && (targetJson.arguments.game || targetJson.arguments.jvm))
  );
  if (hasModernArgs) {
    merged.arguments = {
      game: [...((targetJson.arguments && targetJson.arguments.game) || []), ...((loaderJson.arguments && loaderJson.arguments.game) || [])],
      jvm: [...((targetJson.arguments && targetJson.arguments.jvm) || []), ...((loaderJson.arguments && loaderJson.arguments.jvm) || [])],
    };
    delete merged.minecraftArguments;
  } else if (loaderJson.minecraftArguments) {
    merged.minecraftArguments = loaderJson.minecraftArguments;
  }

  if (loaderJson.javaVersion) merged.javaVersion = loaderJson.javaVersion;
  if (loaderJson.logging) merged.logging = loaderJson.logging;

  // 原版资源索引、client 下载信息始终以目标版本（原版）为准
  if (targetJson.assetIndex) merged.assetIndex = targetJson.assetIndex;
  if (targetJson.assets) merged.assets = targetJson.assets;
  if (targetJson.downloads) merged.downloads = targetJson.downloads;

  const now = new Date().toISOString();
  merged.time = now;
  merged.releaseTime = targetJson.releaseTime || now;

  // 运行时字段不落盘
  delete merged._inheritsChain;
  delete merged.assetIndexId;
  return merged;
}

/** 写入目标版本 json，并保留一份改动前备份 */
async function writeTargetJson(targetId, json) {
  const file = meta.versionJsonPath(targetId);
  try {
    await fsp.copyFile(file, `${file}.bak`);
  } catch {
    // 原文件不存在时无需备份
  }
  await paths.writeJson(file, json);
  return file;
}

/** 过滤子流程的 done，避免提前收起渲染层进度卡 */
function makeInnerReport(report) {
  if (typeof report !== 'function') return undefined;
  return (data) => {
    if (data && data.phase === 'done') return;
    report(data);
  };
}

/** 生成加载器版本 json；Forge/NeoForge 需要运行官方安装器并返回其临时版本目录 */
async function buildLoaderJson({ mcVersion, type, artifact, report }) {
  if (type === 'fabric') {
    const profile = await fabric.fetchFabricProfile(mcVersion, artifact);
    return { loaderJson: profile, tempId: '' };
  }
  if (type === 'forge' || type === 'neoforge') {
    const innerReport = makeInnerReport(report);
    const result =
      type === 'forge'
        ? await forge.installForge(mcVersion, artifact, { report: innerReport })
        : await forge.installNeoForge(mcVersion, artifact, { report: innerReport });
    if (result.result && result.result.failedCount) throw new Error(`加载器依赖下载失败：${result.result.failedCount} 个文件`);
    const loaderJson = await meta.readLocalVersionJson(result.id);
    if (!loaderJson) throw new Error(`加载器安装完成但未找到版本 ${result.id}`);
    return { loaderJson, tempId: result.id };
  }
  throw new Error(`未知的加载器类型：${type}`);
}

/**
 * 在目标版本上原地加装加载器
 * @param {string} targetId 用户选中的版本 id（该版本目录不会被复制或改名）
 * @param {'fabric'|'forge'|'neoforge'} type
 * @param {string} artifact 加载器版本号
 * @param {{report?: Function}} options
 */
async function applyLoader(targetId, type, artifact, { report } = {}) {
  const id = String(targetId || '').trim();
  if (!id) throw new Error('请选择要加装加载器的版本');
  const targetJson = await meta.readLocalVersionJson(id);
  if (!targetJson) throw new Error(`版本不存在：${id}`);

  const existing = detectLoaderKind(targetJson);
  if (existing === type) throw new Error(`该版本已安装 ${type}，无需重复安装`);
  if (existing && existing !== type) {
    throw new Error(`该版本已安装 ${existing}，不能在同一个版本上再叠加 ${type}`);
  }

  const mcVersion = targetJson.inheritsFrom || targetJson.id || id;
  if (typeof report === 'function') {
    report({
      phase: 'loader',
      message: `正在为版本 ${id} 加装 ${type} ${artifact}（不创建新版本）`,
      completed: 0,
      total: 1,
    });
  }

  // Forge / NeoForge 官方安装器会生成临时版本目录，先记录其是否本来就存在
  const versionRoot = paths.dirs.versions();
  const tempCheckId =
    type === 'forge'
      ? `${mcVersion}-forge-${artifact.replace(`${mcVersion}-`, '')}`
      : type === 'neoforge'
        ? `neoforge-${artifact}`
        : '';
  const tempExistedBefore = tempCheckId ? fs.existsSync(path.join(versionRoot, tempCheckId)) : false;

  const { loaderJson, tempId } = await buildLoaderJson({ mcVersion, type, artifact, report });

  // 折叠进目标版本 json：版本目录、版本 id 全部保持原样
  const folded = foldLoaderJson(targetJson, loaderJson, id);
  await writeTargetJson(id, folded);

  // 清理安装器产生的临时版本目录（原先已存在的目录绝不删除）
  if (tempId && tempId !== id && !tempExistedBefore) {
    await fsp.rm(path.join(versionRoot, tempId), { recursive: true, force: true }).catch(() => {});
  }

  if (typeof report === 'function') report({ phase: 'loader', message: '正在补齐加载器依赖库', completed: 0, total: 1 });
  // 只补齐缺失库；原版 client / libraries 已存在且校验通过时会自动跳过
  const resolved = await meta.resolveVersion(id);
  const result = await installer.installResolved(resolved, id, { report: makeInnerReport(report), skipAssets: true });
  if (result.failedCount) throw new Error(`加载器依赖下载失败：${result.failedCount} 个文件`);

  return {
    ok: true,
    id,
    versionId: id,
    mcVersion,
    loader: type,
    loaderVersion: artifact,
    foldedFrom: tempId || '',
  };
}

module.exports = { applyLoader, detectLoaderKind, foldLoaderJson };
