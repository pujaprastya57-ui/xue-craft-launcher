'use strict';

/**
 * 通用递归依赖解析器（平台无关）
 *
 * 目的：用同一套逻辑解析 Modrinth 与 CurseForge 的前置依赖。
 * 两个平台的原始返回结构不同，先由各自的 API 封装归一化成下面的统一结构，再交给本模块：
 *
 * 归一化版本 version：
 *   {
 *     id, projectId,
 *     gameVersions: ['1.20.1'],
 *     loaders: ['fabric'],
 *     versionNumber,
 *     dependencies: [
 *       {
 *         projectId: '前置项目 ID（两个平台都统一成字符串）',
 *         versionId: '作者指定的版本 ID，可为空',
 *         type: 'required | optional | embedded | tool | incompatible',
 *         fileName: '作者记录的前置文件名，可为空'
 *       }
 *     ]
 *   }
 *
 * 归一化项目 project：
 *   { id, slug, title, icon, description, projectType }
 *
 * 调用方需要提供 adapter：
 *   {
 *     getProject(id)                         -> Promise<project|null>
 *     getVersions(projectId, {gameVersion, loader}) -> Promise<version[]>
 *     getVersion(projectId, versionId)       -> Promise<version|null>
 *     pickVersion(versions, gameVersion, loader) -> version|null
 *     fileOf(version)                        -> {filename, url, hashes, size}|null
 *     pageOf(project, node)                  -> 资源页面 URL
 *     typeOf(project)                        -> 'mod'|'modpack'|'resourcepack'|'shader'|'datapack'
 *     isCompatible(version, gameVersion, loader) -> boolean（可选）
 *   }
 *
 * 规则：
 *   - required 递归展开（带环检测与最大深度），其余类型只展示一层；
 *   - embedded 视为已内置，不要求安装；
 *   - incompatible 只计数，不展示；
 *   - 依赖数据缺失（项目已下架 / 接口无权限）时生成 missing 节点并写入 warnings，不阻断下载。
 */

const MAX_DEPTH = 6;
const DEP_TYPES = new Set(['required', 'optional', 'embedded', 'tool', 'incompatible']);

function normalizeType(type) {
  const value = String(type || 'required').toLowerCase();
  if (value === 'include') return 'embedded';
  return DEP_TYPES.has(value) ? value : 'required';
}

function isVersionCompatible(version, gameVersion, loader) {
  if (!version) return false;
  if (gameVersion && !(version.gameVersions || []).includes(gameVersion)) return false;
  if (loader && !(version.loaders || []).includes(loader)) return false;
  return true;
}

/**
 * 递归解析某个版本的依赖。
 * @returns {Promise<{required:object[], optional:object[], tools:object[], embedded:object[], incompatible:number, warnings:string[]}>}
 */
async function walkDependencies(version, options = {}) {
  const adapter = options.adapter;
  if (!adapter) throw new Error('缺少依赖解析 adapter');
  const gameVersion = String(options.gameVersion || '');
  const loader = String(options.loader || '');
  const maxDepth = Math.max(0, Math.min(Number(options.maxDepth) || MAX_DEPTH, MAX_DEPTH));
  const depth = Number(options.depth) || 0;
  const visited = options.visited || new Set();

  const result = { required: [], optional: [], tools: [], embedded: [], incompatible: 0, warnings: [] };
  const deps = (version && Array.isArray(version.dependencies) && version.dependencies) || [];

  for (const dep of deps) {
    if (!dep) continue;
    const projectId = String(dep.projectId || '');
    if (!projectId) continue;

    const type = normalizeType(dep.type);
    if (type === 'incompatible') {
      result.incompatible += 1;
      continue;
    }
    // 同一个前置只解析一次，避免循环依赖
    if (visited.has(projectId)) continue;
    visited.add(projectId);

    const project = await adapter.getProject(projectId).catch(() => null);

    // 嵌入式依赖：作者已经把前置打包进本体，只需告知用户，不需要安装
    if (type === 'embedded') {
      result.embedded.push({
        projectId,
        slug: (project && project.slug) || projectId,
        title: (project && project.title) || dep.fileName || `内嵌依赖 ${projectId}`,
        icon: (project && project.icon) || '',
        description: (project && project.description) || '',
        projectType: (project && adapter.typeOf(project)) || 'mod',
        dependencyType: 'embedded',
        required: false,
        depth,
        versionId: '',
        versionNumber: '',
        gameVersions: [],
        loaders: [],
        fileName: dep.fileName || '',
        fileUrl: '',
        compatible: true,
        pinned: false,
        url: project ? adapter.pageOf(project, {}) : '',
        children: [],
        missing: false,
        downloadAvailable: false,
      });
      continue;
    }

    // 优先使用作者指定的版本；没有指定时按当前 MC 版本与加载器挑最新兼容版本
    let chosen = dep.versionId
      ? await adapter.getVersion(projectId, dep.versionId).catch(() => null)
      : null;
    const pinned = Boolean(chosen);
    if (!chosen && project) {
      const versions = await adapter
        .getVersions(projectId, { gameVersion, loader })
        .catch(() => []);
      chosen = adapter.pickVersion(versions, gameVersion, loader);
    }

    if (!project && !chosen) {
      // 依赖数据缺失：展示占位节点，提示用户自行核对，不阻断下载
      const missingNode = {
        projectId,
        slug: projectId,
        title: dep.fileName || `未知前置（ID ${projectId}）`,
        icon: '',
        description: '平台未返回该项目信息，可能已下架、被隐藏或接口权限不足。',
        projectType: 'mod',
        dependencyType: type,
        required: type === 'required',
        depth,
        versionId: '',
        versionNumber: '',
        gameVersions: [],
        loaders: [],
        fileName: dep.fileName || '',
        fileUrl: '',
        compatible: false,
        pinned: false,
        url: '',
        children: [],
        missing: true,
        downloadAvailable: false,
      };
      (type === 'required' ? result.required : type === 'tool' ? result.tools : result.optional).push(
        missingNode
      );
      result.warnings.push(`前置 ${dep.fileName || projectId} 的信息不完整，请自行到平台核对。`);
      continue;
    }

    const compatible = chosen
      ? (adapter.isCompatible || isVersionCompatible)(chosen, gameVersion, loader)
      : false;
    // 与当前版本不兼容且不是作者钉死的版本时隐藏，只计数（与 Modrinth 现有策略一致）
    if (!compatible && !pinned) {
      result.incompatible += 1;
      continue;
    }

    const file = chosen ? adapter.fileOf(chosen) : null;
    const projectType = (project && adapter.typeOf(project)) || 'mod';
    const node = {
      projectId,
      slug: (project && project.slug) || projectId,
      title: (project && project.title) || dep.fileName || projectId,
      icon: (project && project.icon) || '',
      description: (project && project.description) || '',
      projectType,
      dependencyType: type,
      required: type === 'required',
      depth,
      versionId: chosen ? chosen.id : '',
      // 兼容两种归一化命名：Modrinth 用 camelCase，CurseForge 用 snake_case
      versionNumber: chosen ? chosen.versionNumber || chosen.version_number || '' : '',
      gameVersions: chosen ? chosen.gameVersions || chosen.game_versions || [] : [],
      loaders: chosen ? chosen.loaders || [] : [],
      fileName: (file && file.filename) || dep.fileName || '',
      fileUrl: (file && file.url) || '',
      compatible,
      pinned,
      url: project ? adapter.pageOf(project, { versionId: chosen ? chosen.id : '' }) : '',
      children: [],
      missing: false,
      downloadAvailable: Boolean(file && file.url),
    };

    if (type === 'required' && chosen && depth < maxDepth) {
      const child = await walkDependencies(chosen, {
        adapter,
        gameVersion,
        loader,
        maxDepth,
        depth: depth + 1,
        visited,
      });
      node.children = [...child.required, ...child.optional, ...child.tools];
      result.incompatible += child.incompatible;
      result.warnings.push(...child.warnings);
      result.embedded.push(...child.embedded);
    }

    if (type === 'required') result.required.push(node);
    else if (type === 'tool') result.tools.push(node);
    else result.optional.push(node);
  }

  return result;
}

/** 按文件名判断前置是否已经安装在本地（供 CF / Modrinth 共用） */
function matchInstalled(node, installedFiles) {
  const fileName = String(node.fileName || '').toLowerCase();
  if (fileName && installedFiles.has(fileName)) return true;
  const slug = String(node.slug || '').toLowerCase();
  if (slug.length >= 4) {
    for (const name of installedFiles) {
      if (name.includes(slug)) return true;
    }
  }
  return false;
}

module.exports = { MAX_DEPTH, walkDependencies, isVersionCompatible, matchInstalled };
