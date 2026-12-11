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
 * 线路策略：
 *   - 填写了 Key：使用官方线路 api.curseforge.com；
 *   - 未填写 Key：自动降级到社区镜像 MCIM（mod.mcimirror.top），无需 Key，
 *     接口路径 / 响应结构与官方一致，下载地址会同步改写到镜像。
 *   镜像为社区服务，可用性不受本启动器控制；填写自己的 Key 可切回官方线路。
 *
 * 说明：CurseForge 与 Modrinth 的数据完全独立，本模块不会把 CurseForge 的
 * 项目 ID / 文件 ID 映射到 Modrinth，也不会复用 Modrinth 的缓存与哈希。
 */

const paths = require('../core/paths');

const OFFICIAL_API = 'https://api.curseforge.com/v1';
// 未配置 API Key 时自动降级到社区镜像（MCIM），接口路径与响应结构与官方一致
const MIRROR_API = 'https://mod.mcimirror.top/curseforge/v1';
const MIRROR_CDN = 'https://mod.mcimirror.top';
const API = OFFICIAL_API;
const GAME_ID = 432; // Minecraft
// MCIM 建议 UA 格式为「名称/版本号」：名称固定，版本号随发布自动更新
const APP_VERSION = (() => {
  try {
    return String(require('../../../package.json').version || '1.0.0');
  } catch {
    return '1.0.0';
  }
})();
const USER_AGENT = `xueCraftLauncher/${APP_VERSION}`;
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

/** 当前线路：配置了 Key 走官方，否则自动降级到镜像（镜像无需 Key） */
function activeLine(key) {
  return key ? 'official' : 'mirror';
}

function lineLabel(line) {
  return line === 'mirror' ? 'CurseForge 镜像' : 'CurseForge';
}

/** 当前是否已配置 API Key（不发送网络请求）；line 表示首选线路 */
function status() {
  const { key, source } = resolveApiKey();
  return { configured: Boolean(key), source, line: activeLine(key) };
}

/** 镜像模式下把官方 CDN 地址改写到镜像；mediafilez 按 MCIM 要求保持原样 */
function mirrorDownloadUrl(url) {
  const value = String(url || '');
  if (!value) return value;
  try {
    const u = new URL(value);
    if (u.hostname === 'edge.forgecdn.net') {
      return MIRROR_CDN + u.pathname + u.search;
    }
  } catch {
    // 非法地址原样返回，交给下载层报错
  }
  return value;
}

/** 当前线路下实际使用的下载地址 */
function downloadUrlFor(url, line = status().line) {
  return line === 'mirror' ? mirrorDownloadUrl(url) : String(url || '');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(base, pathname, params) {
  const url = new URL(base.replace(/\/$/, '') + pathname);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function errorFromResponse(statusCode, bodyText, line = 'official') {
  const label = lineLabel(line);
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed && (parsed.error || parsed.message) ? `：${parsed.error || parsed.message}` : '';
  } catch {
    // 非 JSON 错误体忽略
  }
  if (statusCode === 401 || statusCode === 403) {
    return new CurseForgeError(
      line === 'mirror'
        ? `CurseForge 镜像拒绝请求（HTTP ${statusCode}），请稍后重试，或在设置中填写自己的 API Key 改用官方线路${detail}`
        : `CurseForge API Key 无效或没有权限（HTTP ${statusCode}），请在设置中检查 Key${detail}`,
      'unauthorized',
      { status: statusCode, line }
    );
  }
  if (statusCode === 404) {
    return new CurseForgeError(`${label}资源不存在或已下架（HTTP 404）${detail}`, 'not_found', {
      status: statusCode,
      line,
    });
  }
  if (statusCode === 429) {
    return new CurseForgeError(`${label}请求过于频繁（触发限流），请稍后再试`, 'rate_limit', {
      status: statusCode,
      line,
    });
  }
  if (statusCode >= 500) {
    return new CurseForgeError(`${label}服务暂时不可用（HTTP ${statusCode}）${detail}`, 'server', {
      status: statusCode,
      line,
    });
  }
  return new CurseForgeError(`${label}请求失败（HTTP ${statusCode}）${detail}`, 'http', {
    status: statusCode,
    line,
  });
}

/**
 * 发起一次 CurseForge 请求。
 * - 有 Key 走官方线路；未配置 Key 时自动使用社区镜像（MCIM），无需 Key；
 * - 官方 401/403 → 不携带 Key 向 MCIM 回退一次；404 → 资源不存在；429 → 限流；
 * - 429 / 5xx / 超时会自动重试（最多 retries 次），限流优先遵循 Retry-After。
 */
async function request(pathname, options = {}) {
  const { key } = resolveApiKey();
  const line = activeLine(key);
  try {
    return { data: await requestOnLine(pathname, options, line, key), line };
  } catch (err) {
    if (line !== 'official' || err.code !== 'unauthorized') throw err;
    try {
      return { data: await requestOnLine(pathname, { ...options, retries: 0 }, 'mirror', ''), line: 'mirror' };
    } catch (mirrorError) {
      mirrorError.message = `官方线路鉴权或权限失败（HTTP ${err.status}），回退 MCIM 后：${mirrorError.message}`;
      mirrorError.officialStatus = err.status;
      throw mirrorError;
    }
  }
}

async function requestOnLine(pathname, { params, method = 'GET', body, retries = 2, timeout = DEFAULT_TIMEOUT }, line, key) {
  const label = lineLabel(line);
  const url = buildUrl(line === 'official' ? OFFICIAL_API : MIRROR_API, pathname, params);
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
          ...(key ? { 'x-api-key': key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        const error = errorFromResponse(res.status, text, line);
        // 限流与服务端错误允许重试；鉴权失败 / 404 直接抛出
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
        lastError = new CurseForgeError(`${label}请求超时，请检查网络后重试`, 'timeout', { line });
      } else {
        lastError = new CurseForgeError(
          `无法连接${label}（网络错误）：${(err && err.message) || err}`,
          'network',
          { line }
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
  throw lastError || new CurseForgeError(`${label}请求失败`, 'unknown', { line });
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
function normalizeVersion(file, line = status().line) {
  const { gameVersions, loaders } = parseFileVersions(file || {});
  const sha1 = fileSha1(file || {});
  const downloadUrl = downloadUrlFor(file && file.downloadUrl, line);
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
  const { data } = await request('/mods/search', {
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
  const { data } = await request(`/mods/${encodeURIComponent(key)}`);
  return normalizeProject(data.data || {});
}

/**
 * 版本（文件）列表，可按游戏版本 / 加载器过滤。
 * CurseForge 的文件接口支持 gameVersion 与 modLoaderType 参数，服务端过滤后再本地兜底。
 */
async function getVersions(projectId, { gameVersion, loader } = {}) {
  const { data, line } = await request(`/mods/${encodeURIComponent(projectId)}/files`, {
    params: {
      gameVersion: gameVersion || undefined,
      modLoaderType: loader && MOD_LOADER[loader] ? MOD_LOADER[loader] : undefined,
      pageSize: 50,
    },
  });
  let versions = (data.data || []).map((file) => normalizeVersion(file, line));
  if (gameVersion) versions = versions.filter((v) => v.game_versions.includes(gameVersion));
  if (loader) versions = versions.filter((v) => v.loaders.includes(loader));
  return sortByDateDesc(versions);
}

/** 单个文件详情；projectId 必填，CurseForge 没有跨项目的全局文件查询接口 */
async function getVersion(projectId, fileId) {
  const { data, line } = await request(
    `/mods/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`
  );
  return normalizeVersion(data.data || {}, line);
}

/** 批量读取文件信息（整合包安装时减少请求次数），自动按 50 个一组分片 */
async function getFiles(fileIds) {
  const ids = (fileIds || []).map(Number).filter((n) => Number.isFinite(n));
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { data, line } = await request('/mods/files', { method: 'POST', body: { fileIds: chunk } });
    out.push(...(data.data || []).map((file) => normalizeVersion(file, line)));
  }
  return out;
}

/** 文件未直接给出 downloadUrl 时，向接口换取下载地址（镜像模式下自动改写 CDN 域名） */
async function resolveDownloadUrl(projectId, fileId) {
  const { data, line } = await request(
    `/mods/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download-url`
  );
  return downloadUrlFor(data.data, line);
}

/** 取主文件；downloadUrl 为空时返回 null，由安装层给出「未开放第三方下载」提示 */
function primaryFile(version) {
  return (version && version.files && version.files[0]) || null;
}

/** 连通性校验：有 Key 验证官方线路，无 Key 验证镜像线路；镜像未实现 games 接口，统一用搜索探活 */
async function test() {
  const st = status();
  try {
    const { data, line } = await request('/mods/search', {
      params: { gameId: GAME_ID, classId: CLASS_ID.mod, index: 0, pageSize: 1 },
      retries: 0,
    });
    return { ok: true, name: 'Minecraft', total: Number((data.pagination || {}).totalCount) || 0, line };
  } catch (err) {
    return { ok: false, code: err.code || 'unknown', message: err.message || String(err), line: err.line || st.line, officialStatus: err.officialStatus };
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
