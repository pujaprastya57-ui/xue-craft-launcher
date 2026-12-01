'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// 版本号跟随 package.json：打包后 app.getVersion() 即 package.json 的 version；
// 在纯 Node（自检脚本）环境中 require('electron') 不是模块，回退到默认值。
const APP_VERSION = (() => {
  try {
    return require('electron').app.getVersion();
  } catch {
    return '1.0.0';
  }
})();
const USER_AGENT = `xueCraftLauncher/${APP_VERSION} (third-party Minecraft launcher)`;
const MIRROR_HOST = 'https://bmclapi2.bangbang93.com';
// 官方源 5 秒内没有响应（连不上或拿不到响应头）就自动改用镜像源
const OFFICIAL_RESPONSE_TIMEOUT = 5000;
// 本次运行中已超时的官方源域名：后续请求直接优先走镜像，避免每个文件都白等 5 秒
const mirrorPreferredHosts = new Set();

/** 将官方 Mojang 地址映射到 BMCLAPI 镜像（用于官方源不可达时回退） */
function toMirror(url) {
  try {
    const u = new URL(url);
    const mirrorHosts = new Set([
      'launchermeta.mojang.com',
      'launcher.mojang.com',
      'piston-data.mojang.com',
      'piston-meta.mojang.com',
      'resources.download.minecraft.net',
      'libraries.minecraft.net',
    ]);
    if (!mirrorHosts.has(u.hostname)) return null;
    if (u.hostname === 'resources.download.minecraft.net') return MIRROR_HOST + '/assets' + u.pathname;
    if (u.hostname === 'libraries.minecraft.net') return MIRROR_HOST + '/maven' + u.pathname;
    return MIRROR_HOST + u.pathname + u.search;
  } catch {
    return null;
  }
}

/**
 * 生成本次请求的候选地址列表。
 * 官方源超时过一次后，同一域名的后续请求会优先使用镜像源。
 */
function buildCandidates(url, useMirror) {
  const mirrored = useMirror ? toMirror(url) : null;
  if (!mirrored) return { list: [url], official: url, hasMirror: false, host: '' };
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // 非法地址由 fetch 自行报错
  }
  const preferMirror = host && mirrorPreferredHosts.has(host);
  return {
    list: preferMirror ? [mirrored, url] : [url, mirrored],
    official: url,
    hasMirror: true,
    host,
  };
}

/** 官方源候选的响应头超时：镜像可用时最多等 5 秒 */
function candidateTimeoutMs(candidate, official, hasMirror, timeout) {
  if (!hasMirror || candidate !== official) return timeout;
  return Math.min(timeout, OFFICIAL_RESPONSE_TIMEOUT);
}

/** 官方源超时后记下域名，后续请求直接优先走镜像 */
function noteOfficialTimeout(candidate, official, hasMirror, host, err) {
  if (!hasMirror || candidate !== official || !host) return;
  if (err && err.name === 'AbortError') mirrorPreferredHosts.add(host);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeout = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 请求 JSON，官方源 5 秒无响应时自动切换到镜像源，并带重试
 */
async function fetchJson(url, { retries = 2, timeout = 30000, useMirror = true, headers } = {}) {
  const { list: candidates, official, hasMirror, host } = buildCandidates(url, useMirror);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const candidate of candidates) {
      try {
        const res = await fetchWithTimeout(
          candidate,
          { headers },
          candidateTimeoutMs(candidate, official, hasMirror, timeout)
        );
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} - ${candidate}`);
        return await res.json();
      } catch (err) {
        noteOfficialTimeout(candidate, official, hasMirror, host, err);
        lastError = err;
      }
    }
    if (attempt < retries) await sleep(500 * (attempt + 1));
  }
  throw lastError;
}

/**
 * 下载文件到 dest，支持 SHA1 校验、断点续传（简单重下）、进度回调与镜像回退
 */
async function downloadFile(
  url,
  dest,
  { sha1, size, onProgress, useMirror = true, retries = 2, timeout = 60000, signal, force = false } = {}
) {
  // 已存在且校验通过时直接复用，避免重复下载
  if (!force && sha1) {
    try {
      const stat = await fsp.stat(dest);
      if (stat.isFile() && stat.size > 0) {
        const existing = await fileSha1(dest);
        if (existing.toLowerCase() === String(sha1).toLowerCase()) {
          if (onProgress) onProgress({ done: stat.size, total: stat.size, url });
          return { path: dest, sha1: existing, size: stat.size, skipped: true };
        }
      }
    } catch {
      // 文件不存在或不完整，继续下载
    }
  }

  const { list: candidates, official, hasMirror, host } = buildCandidates(url, useMirror);

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const candidate of candidates) {
      const tmp = `${dest}.part`;
      try {
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        const res = await fetchWithTimeout(
          candidate,
          { signal },
          candidateTimeoutMs(candidate, official, hasMirror, timeout)
        );
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText} - ${candidate}`);

        const total = Number(res.headers.get('content-length') || size || 0);
        let done = 0;
        const hash = crypto.createHash('sha1');
        const body = Readable.fromWeb(res.body);
        const file = fs.createWriteStream(tmp);
        body.on('data', (chunk) => {
          done += chunk.length;
          hash.update(chunk);
          if (onProgress) onProgress({ done, total, url: candidate });
        });
        await pipeline(body, file);

        const digest = hash.digest('hex');
        if (sha1 && digest.toLowerCase() !== String(sha1).toLowerCase()) {
          throw new Error(`SHA1 校验失败: ${path.basename(dest)}`);
        }
        await fsp.rename(tmp, dest);
        return { path: dest, sha1: digest, size: done };
      } catch (err) {
        noteOfficialTimeout(candidate, official, hasMirror, host, err);
        lastError = err;
        await fsp.rm(tmp, { force: true }).catch(() => {});
      }
    }
    if (attempt < retries) await sleep(800 * (attempt + 1));
  }
  throw lastError;
}

async function downloadBuffer(url, options = {}) {
  const res = await fetchWithTimeout(url, options, options.timeout || 30000);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} - ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function fileSha1(file) {
  const hash = crypto.createHash('sha1');
  await pipeline(fs.createReadStream(file), new (require('node:stream').Writable)({
    write(chunk, _enc, cb) {
      hash.update(chunk);
      cb();
    },
  }));
  return hash.digest('hex');
}

function sha1(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

module.exports = { USER_AGENT, MIRROR_HOST, toMirror, fetchJson, downloadFile, downloadBuffer, fileSha1, sha1, sleep };
