'use strict';

/**
 * Modrinth 前置依赖解析（只做识别与引导，不负责静默下载）
 *
 * 用到的 Modrinth v2 接口：
 *   1. GET /v2/project/{id|slug}
 *      → 项目基础信息：id、slug、title、icon_url、project_type、loaders、game_versions
 *   2. GET /v2/project/{id|slug}/version
 *      → 版本数组，每个版本包含：
 *        {
 *          id, project_id, version_number,
 *          game_versions: ["1.20.1"],
 *          loaders: ["fabric"],
 *          dependencies: [
 *            {
 *              version_id: "作者指定的版本 ID，可为 null",
 *              project_id: "前置项目 ID",
 *              file_name: "作者记录的前置文件名，可用于检测本地是否已装",
 *              dependency_type: "required | optional | incompatible | embedded"
 *            }
 *          ],
 *          files: [{ url, filename, hashes: { sha1 }, primary }]
 *        }
 *
 * 解析策略：
 *   - required 为强制前置，递归解析其自身的前置（最多 MAX_DEPTH 层，带环检测）；
 *   - optional 为可选前置，只展示一层，不再向下展开；
 *   - incompatible 直接忽略，embedded 视为已内置不提示；
 *   - 按当前 MC 版本 + 加载器过滤：没有兼容版本的前置不进入列表，只计入 incompatibleCount；
 *   - 通过扫描本地 mods 目录判断前置是否已安装，已安装的不再高亮提示。
 */

const fsp = require('node:fs').promises;
const path = require('node:path');
const paths = require('../core/paths');
const api = require('./api');
const optifineLoader = require('../loaders/optifine');

const MAX_DEPTH = 6;

/** 资源类型 → Modrinth 页面路径 */
const TYPE_PATH = {
  mod: 'mod',
  modpack: 'modpack',
  resourcepack: 'resourcepack',
  shader: 'shader',
  datapack: 'datapack',
  plugin: 'plugin',
};

/**
 * 光影加载器 / 渲染器对照表。
 * Modrinth 光影项目的 loaders 字段可能包含 iris、optifine、canvas 等渲染器标签。
 * role = loader 表示光影加载器，renderer 表示配套渲染优化 Mod。
 */
const SHADER_RENDERERS = {
  iris: { slug: 'iris', name: 'Iris Shaders', engines: ['fabric', 'neoforge'], role: 'loader' },
  oculus: { slug: 'oculus', name: 'Oculus', engines: ['forge', 'neoforge'], role: 'loader' },
  optifine: { slug: '', name: 'OptiFine', engines: ['forge', 'vanilla'], role: 'loader', site: 'https://optifine.net/downloads' },
  canvas: { slug: 'canvas', name: 'Canvas', engines: ['fabric'], role: 'loader' },
  embeddium: { slug: 'embeddium', name: 'Embeddium', engines: ['forge', 'neoforge'], role: 'renderer' },
  sodium: { slug: 'sodium', name: 'Sodium', engines: ['fabric', 'neoforge'], role: 'renderer' },
  'sodium-extra': { slug: 'sodium-extra', name: 'Sodium Extra', engines: ['fabric', 'neoforge'], role: 'renderer' },
};

const ENGINE_NAME = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt', vanilla: '原版' };

function engineName(value) {
  return ENGINE_NAME[value] || value;
}

function projectPage(type, slug) {
  const kind = TYPE_PATH[type] || 'project';
  return `https://modrinth.com/${kind}/${encodeURIComponent(slug || '')}`;
}

function versionPage(type, slug, versionId) {
  const base = projectPage(type, slug);
  return versionId ? `${base}/version/${encodeURIComponent(versionId)}` : base;
}

/** 版本按发布时间从新到旧排序 */
function sortByDateDesc(versions) {
  return [...versions].sort((a, b) => new Date(b.date_published || 0) - new Date(a.date_published || 0));
}

/** 挑选与当前 MC 版本 / 加载器兼容的最新版本 */
function pickCompatible(versions, gameVersion, loader) {
  return (
    sortByDateDesc(versions).find(
      (v) =>
        (!gameVersion || (v.game_versions || []).includes(gameVersion)) &&
        (!loader || (v.loaders || []).includes(loader))
    ) || null
  );
}

function isCompatible(version, gameVersion, loader) {
  if (!version) return false;
  if (gameVersion && !(version.game_versions || []).includes(gameVersion)) return false;
  if (loader && !(version.loaders || []).includes(loader)) return false;
  return true;
}

/** 未传版本上下文时，尝试从本地已安装的版本推断 MC 版本与加载器 */
async function contextFromTarget(targetVersionId) {
  if (!targetVersionId) return {};
  try {
    const installer = require('./installer');
    const ctx = await installer.versionContext(targetVersionId);
    return { gameVersion: ctx.gameVersion || '', loader: ctx.loader === 'vanilla' ? '' : ctx.loader || '' };
  } catch {
    return {};
  }
}

/**
 * 读取本地已安装的 Mod / 光影文件名（小写），用于避免重复提示。
 * 资源统一安装到版本隔离目录；关闭隔离时同时扫描共享目录，兼容旧数据。
 */
async function scanInstalled(targetVersionId) {
  const empty = { mods: new Set(), shaderpacks: new Set() };
  const id = String(targetVersionId || '');
  if (!id || path.basename(id) !== id) return empty;
  const cfg = paths.loadConfig();
  const dirs = [path.join(paths.dirs.versions(), id)];
  if (!cfg.isolation && cfg.gameDir) dirs.push(cfg.gameDir);
  const read = async (gameDir, sub) => {
    try {
      const entries = await fsp.readdir(path.join(gameDir, sub), { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase());
    } catch {
      return [];
    }
  };
  const mods = new Set();
  const shaderpacks = new Set();
  for (const dir of dirs) {
    const [m, s] = await Promise.all([read(dir, 'mods'), read(dir, 'shaderpacks')]);
    m.forEach((name) => mods.add(name));
    s.forEach((name) => shaderpacks.add(name));
  }
  return { mods, shaderpacks };
}

/** 文件名匹配：优先精确匹配 Modrinth 记录的 file_name，其次用 slug 做包含匹配 */
function isInstalled(node, installed) {
  const pool = node.contentKind === 'shader' ? installed.shaderpacks : installed.mods;
  const fileName = String(node.fileName || '').toLowerCase();
  if (fileName && pool.has(fileName)) return true;
  const slug = String(node.slug || '').toLowerCase();
  if (slug.length >= 4) {
    for (const name of pool) {
      if (name.includes(slug)) return true;
    }
  }
  return false;
}

/**
 * 创建一次解析会话：缓存项目/版本请求，避免递归时重复调用 API。
 */
function createSession({ gameVersion, loader }) {
  const projectCache = new Map();
  const versionCache = new Map();

  const getProject = async (idOrSlug) => {
    const key = String(idOrSlug);
    if (projectCache.has(key)) return projectCache.get(key);
    const promise = api.getProject(key).catch(() => null);
    projectCache.set(key, promise);
    return promise;
  };

  const getVersion = async (id) => {
    if (!id) return null;
    if (versionCache.has(id)) return versionCache.get(id);
    const promise = api.getVersion(id).catch(() => null);
    versionCache.set(id, promise);
    return promise;
  };

  /**
   * 构建单个前置节点。
   * @returns {Promise<object|null>} null 表示信息完全不可读，忽略该条
   */
  async function buildNode(dep, depth, dependencyType) {
    const project = await getProject(dep.project_id);
    let chosen = dep.version_id ? await getVersion(dep.version_id) : null;
    let pinned = Boolean(chosen);

    // 作者没有指定版本时，按当前 MC 版本 + 加载器挑选兼容版本
    if (!chosen && project) {
      const versions = await api
        .getVersions(dep.project_id, {
          gameVersion,
          loader: ['mod', 'modpack'].includes(project.project_type) ? loader : '',
        })
        .catch(() => []);
      chosen = pickCompatible(versions, gameVersion, loader);
    }
    if (!project && !chosen) return null;

    const compatible = chosen ? isCompatible(chosen, gameVersion, loader) : false;
    const type = (project && project.project_type) || 'mod';
    const slug = (project && project.slug) || dep.project_id;
    const file = chosen ? api.primaryFile(chosen) : null;

    return {
      projectId: dep.project_id,
      slug,
      title: (project && project.title) || dep.file_name || dep.project_id,
      icon: (project && project.icon_url) || '',
      description: (project && project.description) || '',
      projectType: type,
      dependencyType,
      required: dependencyType === 'required',
      depth,
      versionId: chosen ? chosen.id : '',
      versionNumber: chosen ? chosen.version_number : '',
      gameVersions: chosen ? chosen.game_versions || [] : [],
      loaders: chosen ? chosen.loaders || [] : [],
      fileName: (file && file.filename) || dep.file_name || '',
      fileUrl: (file && file.url) || '',
      compatible,
      pinned,
      url: versionPage(type, slug, chosen && pinned ? chosen.id : ''),
      children: [],
    };
  }

  /** 递归解析某个资源版本的依赖列表 */
  async function walk(version, depth, visited) {
    const result = { required: [], optional: [], incompatible: 0 };
    const deps = (version && Array.isArray(version.dependencies) && version.dependencies) || [];
    for (const dep of deps) {
      if (!dep) continue;
      // 少数依赖只给 version_id、不给 project_id，先反查版本补全项目 ID
      let current = dep;
      if (!current.project_id && current.version_id) {
        const version = await getVersion(current.version_id);
        if (!version || !version.project_id) continue;
        current = { ...current, project_id: version.project_id };
      }
      if (!current.project_id) continue;
      const depType = current.dependency_type || 'required';
      if (depType === 'incompatible' || depType === 'embedded') continue;
      if (visited.has(current.project_id)) continue;
      visited.add(current.project_id);

      const node = await buildNode(current, depth, depType).catch(() => null);
      if (!node) continue;

      // 与当前 MC 版本 / 加载器不兼容的前置不展示，只计数提示
      if (!node.compatible && !node.pinned) {
        result.incompatible += 1;
        continue;
      }

      if (node.required) {
        // 必需前置继续向下递归，避免漏掉多层前置
        if (node.versionId && depth < MAX_DEPTH) {
          const child = await walk(
            { dependencies: (await getVersion(node.versionId))?.dependencies || [] },
            depth + 1,
            visited
          );
          node.children = [...child.required, ...child.optional];
          result.incompatible += child.incompatible;
        }
        result.required.push(node);
      } else {
        result.optional.push(node);
      }
    }
    return result;
  }

  return { getProject, getVersion, buildNode, walk };
}

/** 解析光影包需要的加载器，并给出与当前渲染引擎的兼容性 */
async function resolveShaderLoaders(project, version, loader, session, gameVersion, targetVersionId) {
  const tags = new Set([...(version?.loaders || []), ...(project?.loaders || [])]);
  const result = [];

  const build = async (tag) => {
    const meta = SHADER_RENDERERS[tag];
    if (!meta) return;
    const loaderProject = meta.slug ? await session.getProject(meta.slug) : null;
    // 只按当前目标 MC 版本判断兼容性，不能用光影版本的全量 game_versions
    const shaderGameVersions = gameVersion
      ? [gameVersion]
      : (version && version.game_versions) || [];
    const projectGameVersions = (loaderProject && loaderProject.game_versions) || [];
    const sharedVersions =
      shaderGameVersions.length && projectGameVersions.length
        ? shaderGameVersions.filter((v) => projectGameVersions.includes(v))
        : shaderGameVersions.length
          ? shaderGameVersions
          : projectGameVersions;
    // 双方都有版本列表但完全没有交集，说明该加载器不支持当前游戏版本
    let mcSupported = !(shaderGameVersions.length && projectGameVersions.length) || sharedVersions.length > 0;
    let supported = (!loader || meta.engines.includes(loader)) && mcSupported;

    // OptiFine 不在 Modrinth 上，没有 slug / projectId；改为查询镜像版本列表，
    // 并扫描本地版本列表判断是否已经自动安装过
    const isOptiFine = tag === 'optifine';
    const optifineMc = gameVersion || (version && (version.game_versions || [])[0]) || '';
    let optifineInstalled = false;
    let optifineInstalledId = '';
    let optifineAvailable = false;
    if (isOptiFine && optifineMc) {
      const available = await optifineLoader.listVersions(optifineMc).catch(() => []);
      optifineAvailable = available.length > 0;
      mcSupported = optifineAvailable;
      supported = (!loader || meta.engines.includes(loader)) && mcSupported;
      const installedOf = await optifineLoader.findInstalled(optifineMc, targetVersionId).catch(() => []);
      optifineInstalled = installedOf.length > 0;
      optifineInstalledId = (installedOf[0] && installedOf[0].id) || '';
    }

    // 与当前渲染引擎和 MC 版本都匹配的加载器版本，供「在启动器内安装」直接使用
    let chosen = null;
    if (loaderProject && meta.slug && supported) {
      const engine = meta.engines.includes(loader) ? loader : meta.engines[0];
      const all = await api.getVersions(meta.slug, {}).catch(() => []);
      const pool = sharedVersions.length
        ? all.filter((v) => (v.game_versions || []).some((g) => sharedVersions.includes(g)))
        : all;
      chosen = sortByDateDesc(pool).find((v) => !engine || (v.loaders || []).includes(engine)) || null;
    }

    result.push({
      key: tag,
      name: meta.name,
      role: meta.role,
      slug: meta.slug,
      icon: (loaderProject && loaderProject.icon_url) || '',
      title: (loaderProject && loaderProject.title) || meta.name,
      projectId: (loaderProject && loaderProject.id) || '',
      versionId: chosen ? chosen.id : '',
      versionNumber: chosen ? chosen.version_number : '',
      installable: isOptiFine ? supported && optifineAvailable : Boolean(loaderProject && chosen),
      engines: meta.engines,
      engineNames: meta.engines.map(engineName),
      supported,
      installed: optifineInstalled,
      installedVersionId: optifineInstalledId,
      url: meta.slug ? `https://modrinth.com/mod/${meta.slug}` : meta.site,
      gameVersions: isOptiFine
        ? optifineMc
          ? [optifineMc]
          : []
        : sharedVersions.length
          ? sharedVersions
          : projectGameVersions,
      description: isOptiFine
        ? '可在启动器内自动下载并注册 OptiFine 版本，无需手动双击 jar。'
        : (loaderProject && loaderProject.description) || '',
    });
  };

  for (const tag of tags) await build(tag);
  // Forge 平台补充 Oculus、Fabric / NeoForge 平台补充 Iris，避免用户下错加载器
  if (loader === 'forge' && tags.has('iris') && !tags.has('oculus')) await build('oculus');
  if (['fabric', 'neoforge', 'quilt'].includes(loader) && tags.has('oculus') && !tags.has('iris')) await build('iris');

  // 加载器优先展示，其次渲染器；同角色内保持稳定顺序
  return result.sort((a, b) => (a.role === b.role ? 0 : a.role === 'loader' ? -1 : 1));
}

/**
 * 解析一个 Modrinth 资源的前置依赖。
 * 任何网络异常都会抛出 Error，由 IPC 层转换为 { ok:false } 交给界面做友好提示。
 *
 * @param {{
 *   projectId:string, versionId?:string, contentType?:string,
 *   gameVersion?:string, loader?:string, targetVersionId?:string
 * }} payload
 */
async function resolve(payload = {}) {
  const projectId = String(payload.projectId || '').trim();
  if (!projectId) throw new Error('缺少 Modrinth 项目 ID');

  const inferred = await contextFromTarget(payload.targetVersionId);
  const gameVersion = String(payload.gameVersion || inferred.gameVersion || '');
  const loader = String(payload.loader || inferred.loader || '');

  const project = await api.getProject(projectId);
  const type = payload.contentType || project.project_type || 'mod';
  const session = createSession({ gameVersion, loader });

  // 选出版本：优先用户选中的版本，否则按 MC 版本 / 加载器挑最新兼容版本
  let chosen = payload.versionId ? await session.getVersion(payload.versionId) : null;
  if (!chosen) {
    const versions = await api
      .getVersions(projectId, {
        gameVersion,
        loader: ['mod', 'modpack'].includes(type) ? loader : '',
      })
      .catch(() => []);
    chosen = pickCompatible(versions, gameVersion, type === 'shader' ? '' : loader);
  }

  const base = {
    ok: true,
    mcVersion: gameVersion,
    loader,
    loaderName: engineName(loader || 'vanilla'),
    targetVersionId: payload.targetVersionId || '',
    project: {
      id: project.id,
      slug: project.slug,
      title: project.title,
      icon: project.icon_url,
      type: project.project_type || type,
    },
    version: chosen
      ? {
          id: chosen.id,
          versionNumber: chosen.version_number,
          gameVersions: chosen.game_versions || [],
          loaders: chosen.loaders || [],
        }
      : null,
    required: [],
    optional: [],
    incompatibleCount: 0,
    allRequiredInstalled: true,
    missingRequired: 0,
  };

  // 光影包：不解析 Mod 依赖，改为提示光影加载器
  if (type === 'shader') {
    const shaderLoaders = await resolveShaderLoaders(
      project,
      chosen,
      loader,
      session,
      gameVersion,
      payload.targetVersionId
    );
    const installed = await scanInstalled(payload.targetVersionId);
    for (const item of shaderLoaders) {
      if (item.role !== 'loader' || !item.slug) continue;
      for (const name of installed.mods) {
        if (name.includes(item.slug)) {
          item.installed = true;
          break;
        }
      }
    }
    return { ...base, kind: 'shader', shaderLoaders };
  }

  // Mod / 资源包 / 数据包：只有 Mod 存在前置依赖
  if (!chosen || type !== 'mod') {
    return { ...base, kind: 'mod', noCompatibleVersion: !chosen };
  }

  const visited = new Set([project.id]);
  const tree = await session.walk(chosen, 0, visited);
  const installed = await scanInstalled(payload.targetVersionId);

  // 标记已经装好的前置（含递归子节点），供界面弱化提示
  const markInstalled = (nodes) => {
    for (const node of nodes) {
      node.installed = isInstalled({ ...node, contentKind: 'mod' }, installed);
      if (node.children && node.children.length) markInstalled(node.children);
    }
  };
  markInstalled(tree.required);
  markInstalled(tree.optional);

  const missingRequired = tree.required.filter((n) => !n.installed).length;
  return {
    ...base,
    kind: 'mod',
    required: tree.required,
    optional: tree.optional,
    incompatibleCount: tree.incompatible,
    missingRequired,
    allRequiredInstalled: missingRequired === 0,
    installedCount: tree.required.length - missingRequired,
  };
}

module.exports = { resolve, SHADER_RENDERERS, MAX_DEPTH };
