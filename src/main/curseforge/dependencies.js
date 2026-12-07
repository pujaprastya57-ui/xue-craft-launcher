'use strict';

/**
 * CurseForge 依赖解析
 *
 * 与 Modrinth 完全独立：CurseForge 的依赖只查询 CurseForge，
 * 不会把 modId 映射到 Modrinth 项目，反之亦然。
 */

const fs = require('fs/promises');
const path = require('path');
const api = require('./api');
const { walkDependencies, matchInstalled } = require('../deps/resolver');
const optifineLoader = require('../loaders/optifine');

/** 光影渲染器与所需加载器（CurseForge 内部搜索，不跨平台映射） */
const SHADER_RENDERERS = [
  {
    key: 'iris',
    name: 'Iris Shaders',
    // role=loader 与界面分组约定一致：showShaderGate 只把 role === 'loader' 的项放入「所需光影加载器」
    role: 'loader',
    engines: ['fabric', 'quilt', 'neoforge'],
    query: 'Iris Shaders',
    match: /^iris(\s+shaders)?$/i,
    site: 'https://www.curseforge.com/minecraft/mc-mods/iris',
    manual: false,
  },
  {
    key: 'oculus',
    name: 'Oculus',
    role: 'loader',
    engines: ['forge'],
    query: 'Oculus',
    match: /^oculus$/i,
    site: 'https://www.curseforge.com/minecraft/mc-mods/oculus',
    manual: false,
  },
  {
    key: 'optifine',
    name: 'OptiFine',
    role: 'loader',
    engines: ['forge', 'vanilla'],
    query: '',
    match: null,
    site: 'https://optifine.net/downloads',
    manual: true,
  },
];

const LOADER_NAMES = {
  vanilla: '原版',
  fabric: 'Fabric',
  forge: 'Forge',
  neoforge: 'NeoForge',
  quilt: 'Quilt',
};

function isCompatible(version, gameVersion, loader) {
  if (!version) return false;
  if (gameVersion && !(version.game_versions || []).includes(gameVersion)) return false;
  if (loader && !(version.loaders || []).includes(loader)) return false;
  return true;
}

function pickVersion(versions, gameVersion, loader) {
  const list = (versions || []).filter((v) => isCompatible(v, gameVersion, loader));
  return list[0] || null;
}

const adapter = {
  getProject: (id) => api.getProject(id),
  getVersions: (projectId, context) => api.getVersions(projectId, context),
  getVersion: (projectId, versionId) => api.getVersion(projectId, versionId),
  pickVersion,
  fileOf: (version) => api.primaryFile(version),
  pageOf: (project) =>
    (project && project.links && project.links.websiteUrl) ||
    `https://www.curseforge.com/minecraft/search?search=${encodeURIComponent((project && project.title) || '')}`,
  typeOf: (project) => (project && project.project_type) || 'mod',
  isCompatible: (version, gameVersion, loader) => isCompatible(version, gameVersion, loader),
};

/** 读取某个版本目录（关闭隔离时同时扫描共享目录）下指定子目录的文件名，用于判断前置是否已安装 */
async function listInstalled(versionId, subDir) {
  const id = String(versionId || '');
  // 版本目录名必须安全，避免渲染进程传入穿越路径
  if (!id || path.basename(id) !== id) return new Set();
  const paths = require('../core/paths');
  const cfg = paths.loadConfig();
  const dirs = [path.join(paths.dirs.version(id), subDir)];
  if (!cfg.isolation && cfg.gameDir) dirs.push(path.join(cfg.gameDir, subDir));
  const names = new Set();
  for (const dir of dirs) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) names.add(entry.name.toLowerCase());
      }
    } catch {
      // 目录不存在时忽略
    }
  }
  return names;
}

function markInstalled(node, installed) {
  node.installed = matchInstalled(node, installed);
  for (const child of node.children || []) markInstalled(child, installed);
}

/** 在 CurseForge 内搜索光影加载器项目，命中失败时返回 null */
async function searchLoaderProject(renderer, gameVersion, loader, cache) {
  if (renderer.manual) return null;
  const cacheKey = `${renderer.key}:${gameVersion}:${loader}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const engine = renderer.engines.includes(loader) ? loader : renderer.engines[0];
  const result = await api.search({
    query: renderer.query,
    type: 'mod',
    gameVersion,
    loader: engine,
    limit: 10,
    sort: 'downloads',
  });
  const hits = result.hits || [];
  const project =
    hits.find((hit) => renderer.match && renderer.match.test(hit.title || '')) ||
    hits.find((hit) => renderer.match && renderer.match.test(hit.slug || '')) ||
    null;
  if (project) cache.set(cacheKey, project);
  return project;
}

/** 解析 Iris / Oculus / OptiFine，供光影弹窗展示 */
async function resolveShaderLoaders(project, version, loader, gameVersion, targetVersionId) {
  // 光影加载器本身是 Mod，安装后会落在版本的 mods 目录，而不是 shaderpacks
  const installed = await listInstalled(targetVersionId, 'mods');
  const cache = new Map();
  const result = [];
  // 空 loader 表示原版，OptiFine 在原版下同样可用
  const engineLoader = loader || 'vanilla';

  for (const renderer of SHADER_RENDERERS) {
    const engine = renderer.engines.includes(engineLoader) ? engineLoader : renderer.engines[0];
    const item = {
      key: renderer.key,
      name: renderer.name,
      role: renderer.role,
      slug: renderer.manual ? '' : renderer.key,
      title: renderer.name,
      icon: '',
      projectId: '',
      versionId: '',
      versionNumber: '',
      fileName: '',
      description: renderer.manual
        ? 'OptiFine 未在 CurseForge 上提供官方下载，需要在 OptiFine 官网手动安装。'
        : `从 CurseForge 搜索并安装 ${renderer.name}。`,
      engines: renderer.engines,
      engineNames: renderer.engines.map((name) => LOADER_NAMES[name] || name),
      gameVersions: [],
      supported: false,
      installable: false,
      installed: false,
      installedVersionId: '',
      url: renderer.site,
      error: '',
    };

    if (renderer.manual) {
      // OptiFine 不在 CurseForge 上，改用 BMCLAPI 镜像版本列表；安装后注册为独立版本
      const available = await optifineLoader.listVersions(gameVersion).catch(() => []);
      const installedOf = await optifineLoader.findInstalled(gameVersion, targetVersionId).catch(() => []);
      item.supported = renderer.engines.includes(engineLoader) && available.length > 0;
      item.installable = item.supported;
      item.installed = installedOf.length > 0;
      item.installedVersionId = (installedOf[0] && installedOf[0].id) || '';
      item.gameVersions = available.length ? [gameVersion] : [];
      item.description = item.supported
        ? '可在启动器内自动安装：原版版本写入启动参数，Forge 版本直接作为模组放入 mods。'
        : 'OptiFine 暂未发布该游戏版本。';
      if (!available.length) item.error = `OptiFine 暂未发布 Minecraft ${gameVersion} 的版本`;
      result.push(item);
      continue;
    }

    try {
      const loaderProject = await searchLoaderProject(renderer, gameVersion, loader, cache);
      if (!loaderProject) {
        item.error = 'CurseForge 未搜索到该加载器的项目';
        result.push(item);
        continue;
      }
      item.projectId = loaderProject.id;
      item.slug = loaderProject.slug;
      item.title = loaderProject.title;
      item.icon = loaderProject.icon || '';
      item.url = loaderProject.links?.websiteUrl || renderer.site;
      const versions = await api.getVersions(loaderProject.id, { gameVersion, loader: engine });
      const chosen = versions[0] || null;
      if (chosen) {
        item.versionId = chosen.id;
        item.versionNumber = chosen.version_number;
        item.fileName = chosen.file_name;
        item.gameVersions = chosen.game_versions;
      }
      item.supported = renderer.engines.includes(engineLoader) && Boolean(chosen);
      item.installable = item.supported && Boolean(chosen && chosen.files && chosen.files[0] && chosen.files[0].url);
      item.installed = item.fileName
        ? installed.has(String(item.fileName).toLowerCase()) ||
          [...installed].some((name) => name.includes(renderer.key) || name.includes(loaderProject.slug))
        : [...installed].some((name) => name.includes(renderer.key));
    } catch (err) {
      item.error = (err && err.message) || String(err);
    }
    result.push(item);
  }

  // 按「可直接安装 > 已安装 > 兼容但需手动 > 不兼容」排序，前端默认选第一个可用项
  result.sort((a, b) => {
    const score = (item) =>
      item.installable && !item.installed ? 0 : item.installed ? 1 : item.supported ? 2 : 3;
    return score(a) - score(b);
  });
  return result;
}

/**
 * 解析 CurseForge 资源的前置依赖与光影加载器。
 * @param {{projectId:string, versionId?:string, contentType?:string, gameVersion:string, loader?:string, targetVersionId?:string}} payload
 */
async function resolve(payload = {}) {
  const projectId = String(payload.projectId || '').trim();
  const contentType = payload.contentType || 'mod';
  const gameVersion = String(payload.gameVersion || '').trim();
  const loader = String(payload.loader || '').trim();
  if (!projectId) throw new Error('缺少 CurseForge 项目 ID');
  if (!gameVersion) throw new Error('缺少当前游戏版本');

  const project = await api.getProject(projectId);
  // 只有 Mod / 整合包才按加载器过滤；光影、资源包、数据包的版本文件不带 Fabric / Forge 标签
  const versionLoader = ['mod', 'modpack'].includes(contentType) ? loader : '';
  let versions = [];
  if (payload.versionId) {
    versions = [await api.getVersion(projectId, payload.versionId)];
  } else {
    versions = await api.getVersions(projectId, { gameVersion, loader: versionLoader });
  }
  const chosen = payload.versionId
    ? versions[0]
    : pickVersion(versions, gameVersion, versionLoader) || versions[0];

  const base = {
    ok: true,
    source: 'curseforge',
    // kind 与 Modrinth 保持同名，界面据此区分光影 / 前置依赖两种弹窗
    kind: contentType === 'shader' ? 'shader' : 'mod',
    mcVersion: gameVersion,
    loader,
    loaderName: LOADER_NAMES[loader] || LOADER_NAMES.vanilla,
    project: {
      id: project.id,
      slug: project.slug,
      title: project.title,
      icon: project.icon || project.icon_url || '',
      type: project.type || project.project_type || contentType,
    },
    version: chosen || null,
    versionId: chosen ? chosen.id : '',
    versionNumber: chosen ? chosen.version_number : '',
    gameVersion,
    targetVersionId: payload.targetVersionId || '',
    contentType,
    installable: Boolean(chosen),
    required: [],
    optional: [],
    tools: [],
    embedded: [],
    incompatible: 0,
    incompatibleCount: 0,
    missingRequired: 0,
    allRequiredInstalled: true,
    warnings: [],
    shaderLoaders: [],
  };

  if (!chosen) {
    throw new Error(
      `CurseForge 上没有与 Minecraft ${gameVersion}${loader ? ` / ${LOADER_NAMES[loader] || loader}` : ''} 兼容的文件`
    );
  }

  if (contentType === 'shader') {
    base.shaderLoaders = await resolveShaderLoaders(
      project,
      chosen,
      loader,
      gameVersion,
      payload.targetVersionId
    );
    return base;
  }

  if (contentType === 'mod') {
    const deps = await walkDependencies(chosen, {
      adapter,
      gameVersion,
      loader,
    });
    const installed = await listInstalled(payload.targetVersionId, 'mods');
    for (const node of [...deps.required, ...deps.optional, ...deps.tools]) markInstalled(node, installed);
    base.required = deps.required;
    base.optional = deps.optional;
    base.tools = deps.tools;
    base.embedded = deps.embedded;
    base.incompatible = deps.incompatible;
    base.incompatibleCount = deps.incompatible;
    base.warnings = deps.warnings;
    // 必需前置中尚未安装的数量（含 CurseForge 未返回信息的缺失项）
    base.missingRequired = deps.required.filter((node) => !node.installed).length;
    base.allRequiredInstalled = base.missingRequired === 0;
  }

  return base;
}

module.exports = {
  SHADER_RENDERERS,
  LOADER_NAMES,
  resolve,
  resolveShaderLoaders,
  listInstalled,
  pickVersion,
  isCompatible,
};
