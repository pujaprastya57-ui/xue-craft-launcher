'use strict';

/* Modrinth 资源中文翻译：
 * Modrinth 只提供英文的标题与简介，这里通过 Bing 翻译的网页接口补充中文，
 * 并做本地缓存与失败降级：翻译不可用时直接返回英文原文，不影响资源列表。
 *
 * 翻译前先用 CFPA 词典（CFPATools/i18n-dict）对齐标准译名：命中的术语转为
 * 占位符，翻译后还原为词典中的固定译名，不再交给翻译接口二次翻译；
 * 加载器、平台与常见模组名属于专有名词，整词出现时原样保留英文。
 */

const fs = require('node:fs');
const path = require('node:path');

// Bing 只接受浏览器来源的请求，这里固定使用常见浏览器 UA
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 国内优先 cn.bing.com（单次最多 5000 字符），失败再尝试国际站
const HOSTS = ['https://cn.bing.com', 'https://www.bing.com'];
const MAX_TEXT_LEN = 1000;
const MAX_BATCH = 40;
const CONCURRENCY = 8;
const REQUEST_TIMEOUT = 9000;
const CACHE_LIMIT = 2000;
const TOKEN_SAFETY = 60 * 1000;
const FAILURE_COOLDOWN = 60 * 1000;
const LIMIT_COOLDOWN = 10 * 60 * 1000;

// 专有名词：整段命中时保留英文，不参与翻译
const PROTECT_WORDS = new Set([
  'minecraft',
  'mojang',
  'fabric',
  'forge',
  'neoforge',
  'quilt',
  'modrinth',
  'curseforge',
  'optifine',
  'sodium',
  'iris',
  'lithium',
  'create',
  'jade',
  'quark',
  'jei',
  'rei',
  'emi',
  'ae2',
  'mod menu',
  'cloth config',
  'architectury',
  'geckolib',
  'kotlin',
  'patchouli',
  'wthit',
  'ferritecore',
  'plus',
]);

let termMatcher = null;

let auth = null;
let authPromise = null;
let cooldownUntil = 0;
let consecutiveFailures = 0;

/** 译文缓存：英文原文 → 中文译文 */
const cache = new Map();
const inflight = new Map();
let cacheLoaded = false;
let cacheFile = '';
let saveTimer = null;

function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    const { app } = require('electron');
    cacheFile = path.join(app.getPath('userData'), 'cache', 'translate-zh.json');
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === 'string' && value) cache.set(key, value);
      }
    }
  } catch {
    // 首次运行或缓存损坏时忽略
  }
}

function scheduleSave() {
  if (!cacheFile || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const data = {};
    for (const [key, value] of cache) data[key] = value;
    fs.promises
      .mkdir(path.dirname(cacheFile), { recursive: true })
      .then(() => fs.promises.writeFile(cacheFile, JSON.stringify(data), 'utf8'))
      .catch(() => {});
  }, 1500);
  saveTimer.unref?.();
}

function remember(source, translated) {
  cache.set(source, translated);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  scheduleSave();
}

/** 载入 CFPA 词典（英文原文 → 标准译名） */
function termDict() {
  if (termMatcher) return termMatcher;
  const dict = require('./cfpa-dict.json');
  const map = new Map();
  for (const [en, zh] of Object.entries(dict)) map.set(en, zh);
  termMatcher = { map };
  return termMatcher;
}

/** 整段文本就是词典词条时，直接返回标准译名，不再交给翻译接口 */
function directTerm(text) {
  const source = String(text || '')
    .trim()
    .replace(/^[\s"'“”‘’([【]+|[\s"'“”‘’)\]】!?.,:;]+$/g, '');
  if (!source || source.length > 60) return '';
  const lower = source.toLowerCase();
  // 专有名词原样保留，避免词典里的普通词义（forge=锻造）误伤
  if (PROTECT_WORDS.has(lower)) return source;
  const dict = termDict().map;
  const hit = dict.get(source) || dict.get(lower);
  return hit && hit !== source ? hit : '';
}

/** 统一术语：Bing 常把 modpack / shader 直译成“模组包”“着色器” */
function normalizeZh(text) {
  return String(text || '')
    .replace(/模组包/g, '整合包')
    .replace(/着色器包/g, '光影包')
    .replace(/着色器/g, '光影')
    .replace(/生物群落/g, '生物群系')
    .trim();
}

function abortSignal() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  timer.unref?.();
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/** 从 Bing 翻译页面解析 IG / IID / 调用凭据 */
async function fetchAuth(host) {
  const { signal, done } = abortSignal();
  try {
    const res = await fetch(`${host}/translator`, {
      headers: { 'user-agent': BROWSER_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const ig = (html.match(/IG:"([^"]+)"/) || [])[1] || '';
    const iid = (html.match(/data-iid="([^"]+)"/) || [])[1] || '';
    const raw = (html.match(/params_AbusePreventionHelper\s?=\s?([^\]]+\])/) || [])[1];
    const [key, token, ttl] = raw ? JSON.parse(raw) : [];
    if (!ig || !iid || !key || !token) throw new Error('翻译凭据解析失败');
    return {
      host,
      ig,
      iid,
      key,
      token,
      expiresAt: Number(key) + Number(ttl || 3600000) - TOKEN_SAFETY,
    };
  } finally {
    done();
  }
}

async function getAuth(force = false) {
  if (!force && auth && Date.now() < auth.expiresAt) return auth;
  if (authPromise) return authPromise;
  authPromise = (async () => {
    let lastError;
    for (const host of HOSTS) {
      try {
        auth = await fetchAuth(host);
        return auth;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('翻译服务不可用');
  })();
  try {
    return await authPromise;
  } finally {
    authPromise = null;
  }
}

async function requestTranslation(text) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const a = await getAuth(attempt > 0);
    const { signal, done } = abortSignal();
    let res;
    try {
      res = await fetch(
        `${a.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(a.ig)}&IID=${encodeURIComponent(a.iid)}`,
        {
          method: 'POST',
          headers: {
            'user-agent': BROWSER_UA,
            'content-type': 'application/x-www-form-urlencoded',
            referer: `${a.host}/translator`,
            'accept-language': 'zh-CN,zh;q=0.9',
          },
          body: new URLSearchParams({
            fromLang: 'en',
            to: 'zh-Hans',
            text,
            token: a.token,
            key: String(a.key),
            tryFetchingGenderDebiasedTranslations: 'true',
          }),
          signal,
        }
      );
    } finally {
      done();
    }

    if (res.status === 401 || res.status === 403 || res.status === 429) {
      cooldownUntil = Date.now() + LIMIT_COOLDOWN;
      throw new Error('翻译服务已限流');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json().catch(() => null);
    const translated = data && data[0] && data[0].translations && data[0].translations[0];
    if (translated && translated.text) return translated.text;

    // 205 表示凭据过期，重新抓取页面凭据后重试一次
    if (data && data.statusCode === 205 && attempt === 0) {
      auth = null;
      continue;
    }
    throw new Error(data && data.statusCode ? `翻译状态 ${data.statusCode}` : '翻译结果为空');
  }
  throw new Error('翻译失败');
}

async function doTranslate(source) {
  try {
    const translated = normalizeZh(await requestTranslation(source));
    consecutiveFailures = 0;
    if (translated && translated !== source) {
      remember(source, translated);
      return translated;
    }
  } catch {
    consecutiveFailures += 1;
    if (consecutiveFailures >= 5) cooldownUntil = Date.now() + FAILURE_COOLDOWN;
  }
  return source;
}

/** 全局队列：所有批次共享并发上限，避免多批请求同时打到翻译服务 */
const queue = [];
let activeCount = 0;

function pump() {
  while (activeCount < CONCURRENCY && queue.length) {
    const job = queue.shift();
    activeCount += 1;
    translate(job.text)
      .then(job.resolve, () => job.resolve(job.text))
      .finally(() => {
        activeCount -= 1;
        pump();
      });
  }
}

function enqueue(text) {
  return new Promise((resolve) => {
    queue.push({ text, resolve });
    pump();
  });
}

/** 翻译单段文本；无需翻译或失败时返回原文 */
function translate(text) {
  const source = String(text || '');
  if (!source.trim()) return Promise.resolve(source);
  if (!/[A-Za-z]{2}/.test(source)) return Promise.resolve(source);
  if (source.length > MAX_TEXT_LEN) return Promise.resolve(source);
  loadCache();
  const cached = cache.get(source);
  if (cached) return Promise.resolve(cached);
  // 词典里有精确词条时直接输出标准译名，不调用翻译接口
  const direct = directTerm(source);
  if (direct) {
    remember(source, direct);
    return Promise.resolve(direct);
  }
  if (Date.now() < cooldownUntil) return Promise.resolve(source);
  if (inflight.has(source)) return inflight.get(source);
  const task = doTranslate(source).finally(() => inflight.delete(source));
  inflight.set(source, task);
  return task;
}

/**
 * 批量翻译，返回与输入等长的数组；失败项保留英文原文
 * @param {string[]} texts
 * @returns {Promise<string[]>}
 */
async function translateTexts(texts) {
  const list = Array.isArray(texts) ? texts.slice(0, MAX_BATCH).map((item) => String(item ?? '')) : [];
  return Promise.all(list.map((text) => enqueue(text)));
}

module.exports = { translate, translateTexts };
