'use strict';

/**
 * CurseForge v1 API 封装
 *
 * API Key 配置位置（任选其一，优先级从高到低）：
 *   1. 启动器设置页「CurseForge API Key」→ 保存到数据目录 config.json 的 curseforgeApiKey 字段；
 *   2. 环境变量 CURSEFORGE_API_KEY（适合开发调试）。
 *
 * Key 的申请地址：https://console.curseforge.com/ → API Keys。
 * Key 只在主进程读取并发起请求；渲染进程只负责在设置页回填 / 修改该字段。
 *
 * 说明：CurseForge 与 Modrinth 的数据完全独立，本模块不会把 CurseForge 的
 * 项目 ID / 文件 ID 映射到 Modrinth，也不会复用 Modrinth 的缓存与哈希。
 */

const paths = require('../core/paths');

const API = 'https://api.curseforge.com/v1';
const GAME_ID = 432; // Minecraft
const USER_AGENT = 'xueCraftLauncher/1.0.0 (Minecraft Launcher)';
const DEFAULT_TIMEOUT = 20000;

/** 资源类型 → CurseForge classId */
const CLASS_ID = {
  mod: 6,
  modpack: 4471,
  resourcepack: 12,
  shader: 6552,
  datapack: 6945, // 官方分类 ID 可能随站点调整，搜索为空时请以 CurseForge 控制台为准
};

/** 加载器 → CurseForge modLoaderType */
const MOD_LOADER = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };
const MOD_LOADER_NAME = { 0: '', 1: 'forge', 4: 'fabric', 5: 'quilt', 6: 'neoforge' };

/** 依赖关系 → 统一依赖类型 */
const RELATION_TYPE = {
  1: 'embedded',
  2: 'optional',
  3: 'required',
  4: 'tool',
  5: 'incompatible',
  6: 'embedded',
};

/** 发布类型 → 统一版本类型 */
const RELEASE_TYPE = { 1: 'release', 2: 'beta', 3: 'alpha' };

/** 排序字段（CurseForge ModsSearchSortField）：2 热度、3 最近更新、6 总下载、11 发布日期 */
const SORT_FIELD = { relevance: 2, downloads: 6, newest: 11, updated: 3 };

const LOADER_WORDS = ['forge', 'fabric', 'quilt', 'neoforge', 'rift', 'cauldron', 'liteloader'];

/** CurseForge 专用错误：携带 code，便于界面区分限流、Key 无效、404、网络错误 */
class CurseForgeError extends Error {
  constructor(message, code = 'unknown', extra = {}) {
    super(message);
    this.name = 'CurseForgeError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function resolveApiKey() {
  try {
    const key = String(paths.loadConfig().curseforgeApiKey || '').trim();
    if (key) return { key, source: 'config' };
  } catch {
    // 配置尚未初始化时继续尝试环境变量
  }
  const env = String(process.env.CURSEFORGE_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  return { key: '', source: '' };
}

/** 当前是否已配置 API Key（不发送网络请求） */
function status() {
  const { key, source } = resolveApiKey();
  return { configured: Boolean(key), source };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(pathname, params) {
  const url = new URL(API + pathname);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function errorFromResponse(statusCode, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed && (parsed.error || parsed.message) ? `：${parsed.error || parsed.message}` : '';
  } catch {
    // 非 JSON 错误体忽略
  }
  if (statusCode === 401 || statusCode === 403) {
    return new CurseForgeError(
      `CurseForge API Key 无效或没有权限（HTTP ${statusCode}），请在设置中检查 Key${detail}`,
      'unauthorized',
      { status: statusCode }
    );
  }
  if (statusCode === 404) {
    return new CurseForgeError(`CurseForge 资源不存在或已下架（HTTP 404）${detail}`, 'not_found', {
      status: statusCode,
    });
  }
  if (statusCode === 429) {
    return new CurseForgeError('CurseForge 请求过于频繁（触发限流），请稍后再试', 'rate_limit', {
      status: statusCode,
    });
  }
  if (statusCode >= 500) {
    return new CurseForgeError(`CurseForge 服务暂时不可用（HTTP ${statusCode}）${detail}`, 'server', {
      status: statusCode,
    });
  }
  return new CurseForgeError(`CurseForge 请求失败（HTTP ${statusCode}）${detail}`, 'http', {
    status: statusCode,
  });
}

/**
 * 发起一次 CurseForge 请求。
 * - 401/403 → API Key 无效；404 → 资源不存在；429 → 限流；
 * - 429 / 5xx / 超时会自动重试（最多 retries 次），限流优先遵循 Retry-After。
 */
async function request(pathname, { params, method = 'GET', body, retries = 2, timeout = DEFAULT_TIMEOUT } = {}) {
  const { key } = resolveApiKey();
  if (!key) {
    throw new CurseForgeError(
      '未配置 CurseForge API Key。请在「设置 → CurseForge API Key」填写（申请地址 console.curseforge.com），或设置环境变量 CURSEFORGE_API_KEY。',
      'missing_key'
    );
  }

  const url = buildUrl(pathname, params);
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'x-api-key': key,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        const error = errorFromResponse(res.status, text);
        // 限流与服务端错误允许重试；Key 无效 / 404 直接抛出
        if (error.code !== 'rate_limit' && error.code !== 'server') throw error;
        lastError = error;
        if (attempt < retries) {
          const retryAfter = Number(res.headers.get('retry-after') || 0);
          await sleep(Math.min(retryAfter > 0 ? retryAfter * 1000 : 1200 * (attempt + 1), 6000));
          continue;
        }
        throw error;
      }
      return text ? JSON.parse(text) : {};
    } catch (err) {
      if (err instanceof CurseForgeError) throw err;
      if (err && err.name === 'AbortError') {
        lastError = new CurseForgeError('CurseForge 请求超时，请检查网络后重试', 'timeout');
      } else {
        lastError = new CurseForgeError(
          `无法连接 CurseForge（网络错误）：${(err && err.message) || err}`,
          'network'
        );
      }
      if (attempt < retries) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new CurseForgeError('CurseForge 请求失败', 'unknown');
}

/* ---------------- 数据归一化 ---------------- */

function logoUrl(mod) {
  return (mod && mod.logo && (mod.logo.thumbnailUrl || mod.logo.url)) || '';
}

/** 从 file.gameVersions / sortableGameVersions 中拆出 MC 版本与加载器 */
function parseFileVersions(file) {
  const mc = new Set();
  const loaders = new Set();
  for (const item of file.sortableGameVersions || []) {
    // 75125 = Minecraft 游戏版本类型
    if (item.gameVersionTypeId === 75125 && item.gameVersionName) mc.add(String(item.gameVersionName));
  }
  for (const raw of file.gameVersions || []) {
    const value = String(raw || '').trim();
    if (!value) continue;
    const lower = value.toLowerCase();
    if (LOADER_WORDS.includes(lower)) {
      loaders.add(lower);
    } else if (/^\d+\.\d+(\.\d+)?$/.test(value)) {
      mc.add(value);
    } else if (lower === 'neo forge') {
      loaders.add('neoforge');
    }
  }
  const loaderFromField = MOD_LOADER_NAME[file.modLoader];
  if (loaderFromField) loaders.add(loaderFromField);
  return { gameVersions: [...mc], loaders: [...loaders] };
}

function fileSha1(file) {
  const hash = (file.hashes || []).find((h) => Number(h.algo) === 1);
  return (hash && hash.value) || '';
}

/** 把 CurseForge 的 File 归一化成与 Modrinth 版本相同的字段，便于复用弹窗与安装逻辑 */
function normalizeVersion(file) {
  const { gameVersions, loaders } = parseFileVersions(file || {});
  const sha1 = fileSha1(file || {});
  const downloadUrl = (file && file.downloadUrl) || '';
  return {
    id: String(file.id),
    projectId: String(file.modId),
    version_number: file.displayName || file.fileName || String(file.id),
    display_name: file.displayName || '',
    game_versions: gameVersions,
    loaders,
    version_type: RELEASE_TYPE[file.releaseType] || 'release',
    date_published: file.fileDate || '',
    download_count: file.downloadCount || 0,
    file_name: file.fileName || '',
    download_url: downloadUrl,
    files: downloadUrl
      ? [
          {
            url: downloadUrl,
            filename: file.fileName,
            size: file.fileLength || 0,
            hashes: sha1 ? { sha1 } : {},
            hashesAvailable: Boolean(sha1),
            primary: true,
          },
        ]
      : [],
    dependencies: (file.dependencies || []).map((dep) => ({
      projectId: String(dep.modId || ''),
      versionId: '',
      type: RELATION_TYPE[dep.relationType] || 'required',
      fileName: '',
    })),
    source: 'curseforge',
  };
}

function normalizeProject(mod) {
  const classId = Number(mod.classId);
  const type =
    classId === CLASS_ID.modpack
      ? 'modpack'
      : classId === CLASS_ID.resourcepack
        ? 'resourcepack'
        : classId === CLASS_ID.shader
          ? 'shader'
          : classId === CLASS_ID.datapack
            ? 'datapack'
            : 'mod';
  const loaders = new Set();
  for (const item of mod.latestFilesIndexes || []) {
    const name = MOD_LOADER_NAME[item.modLoader];
    if (name) loaders.add(name);
  }
  return {
    id: String(mod.id),
    slug: mod.slug || String(mod.id),
    title: mod.name || `CurseForge 项目 ${mod.id}`,
    description: mod.summary || '',
    icon_url: logoUrl(mod),
    icon: logoUrl(mod),
    type,
    downloads: mod.downloadCount || 0,
    follows: mod.thumbsUpCount || 0,
    categories: (mod.categories || []).map((c) => c.name).filter(Boolean),
    loaders: [...loaders],
    project_type: type,
    date_modified: mod.dateModified || '',
    date_created: mod.dateCreated || '',
    links: mod.links || {},
    source: 'curseforge',
  };
}

function normalizeHit(mod) {
  const project = normalizeProject(mod);
  return {
    id: project.id,
    slug: project.slug,
    title: project.title,
    description: project.description,
    type: project.project_type,
    icon: project.icon_url,
    downloads: project.downloads,
    follows: project.follows,
    categories: project.categories,
    versions: [],
    author: (mod.authors && mod.authors[0] && mod.authors[0].name) || '',
    dateModified: project.date_modified,
    source: 'curseforge',
  };
}

function sortByDateDesc(versions) {
  return [...versions].sort((a, b) => new Date(b.date_published || 0) - new Date(a.date_published || 0));
}

/* ---------------- 对外接口 ---------------- */

/**
 * 搜索 CurseForge 资源
 * @param {{query?:string,type?:string,gameVersion?:string,loader?:string,offset?:number,limit?:number,sort?:string}} options
 */
async function search({ query = '', type = 'mod', gameVersion = '', loader = '', offset = 0, limit = 20, sort = 'relevance' } = {}) {
  const classId = CLASS_ID[type] || CLASS_ID.mod;
  const data = await request('/mods/search', {
    params: {
      gameId: GAME_ID,
      classId,
      searchFilter: query || undefined,
      gameVersion: gameVersion || undefined,
      modLoaderType: loader && MOD_LOADER[loader] ? MOD_LOADER[loader] : undefined,
      index: Math.max(0, Number(offset) || 0),
      pageSize: Math.min(50, Math.max(1, Number(limit) || 20)),
      sortField: SORT_FIELD[sort] !== undefined ? SORT_FIELD[sort] : SORT_FIELD.relevance,
      sortOrder: 'desc',
    },
  });
  const pagination = data.pagination || {};
  return {
    total: Number(pagination.totalCount) || 0,
    hits: (data.data || []).map(normalizeHit),
  };
}

/** 项目详情 */
async function getProject(idOrSlug) {
  const key = String(idOrSlug || '').trim();
  if (!key) throw new CurseForgeError('缺少 CurseForge 项目 ID', 'bad_request');
  const data = await request(`/mods/${encodeURIComponent(key)}`);
  return normalizeProject(data.data || {});
}

/**
 * 版本（文件）列表，可按游戏版本 / 加载器过滤。
 * CurseForge 的文件接口支持 gameVersion 与 modLoaderType 参数，服务端过滤后再本地兜底。
 */
async function getVersions(projectId, { gameVersion, loader } = {}) {
  const data = await request(`/mods/${encodeURIComponent(projectId)}/files`, {
    params: {
      gameVersion: gameVersion || undefined,
      modLoaderType: loader && MOD_LOADER[loader] ? MOD_LOADER[loader] : undefined,
      pageSize: 50,
    },
  });
  let versions = (data.data || []).map(normalizeVersion);
  if (gameVersion) versions = versions.filter((v) => v.game_versions.includes(gameVersion));
  if (loader) versions = versions.filter((v) => v.loaders.includes(loader));
  return sortByDateDesc(versions);
}

/** 单个文件详情；projectId 必填，CurseForge 没有跨项目的全局文件查询接口 */
async function getVersion(projectId, fileId) {
  const data = await request(
    `/mods/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`
  );
  return normalizeVersion(data.data || {});
}

/** 批量读取文件信息（整合包安装时减少请求次数），自动按 50 个一组分片 */
async function getFiles(fileIds) {
  const ids = (fileIds || []).map(Number).filter((n) => Number.isFinite(n));
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const data = await request('/mods/files', { method: 'POST', body: { fileIds: chunk } });
    out.push(...(data.data || []).map(normalizeVersion));
  }
  return out;
}

/** 文件未直接给出 downloadUrl 时，向官方接口换取下载地址 */
async function resolveDownloadUrl(projectId, fileId) {
  const data = await request(
    `/mods/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download-url`
  );
  return String(data.data || '');
}

/** 取主文件；downloadUrl 为空时返回 null，由安装层给出「未开放第三方下载」提示 */
function primaryFile(version) {
  return (version && version.files && version.files[0]) || null;
}

/** 连通性与 Key 校验：失败时抛出带 code 的 CurseForgeError */
async function test() {
  const st = status();
  if (!st.configured) {
    return { ok: false, code: 'missing_key', message: '未配置 CurseForge API Key' };
  }
  try {
    const data = await request(`/games/${GAME_ID}`, { retries: 0 });
    return { ok: true, name: (data.data && data.data.name) || 'Minecraft' };
  } catch (err) {
    return { ok: false, code: err.code || 'unknown', message: err.message || String(err) };
  }
}

module.exports = {
  API,
  CLASS_ID,
  MOD_LOADER,
  CurseForgeError,
  status,
  test,
  search,
  getProject,
  getVersions,
  getVersion,
  getFiles,
  resolveDownloadUrl,
  primaryFile,
  normalizeVersion,
  normalizeProject,
  parseFileVersions,
};
