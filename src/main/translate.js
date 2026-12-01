/* Modrinth 资源中文显示：
 * 不调用任何在线翻译服务，避免使用非官方接口。翻译前先用 CFPA 词典
 * （CFPATools/i18n-dict，CC BY-NC-SA 4.0）匹配标准译名：
 * 整段命中的短语直接显示中文标准译名，未收录的内容保留英文原文。
 */

const MAX_TEXT_LEN = 1000;
const MAX_BATCH = 40;
const CACHE_LIMIT = 2000;

let termMatcher = null;

/** 载入 CFPA 词典（英文原文 → 标准译名） */
function termDict() {
  if (termMatcher) return termMatcher;
  const dict = require('./cfpa-dict.json');
  const map = new Map();
  for (const [en, zh] of Object.entries(dict)) map.set(en, zh);
  termMatcher = { map };
  return termMatcher;
}

/** 整段文本就是词典词条时，直接返回标准译名 */
function directTerm(text) {
  const source = String(text || '')
    .trim()
    .replace(/^[\s"'“”‘’([【]+|[\s"'“”‘’)\]】!?.,:;]+$/g, '');
  if (!source || source.length > 60) return '';
  const dict = termDict().map;
  const hit = dict.get(source) || dict.get(source.toLowerCase());
  return hit && hit !== source ? hit : '';
}

const cache = new Map();

async function translate(text) {
  const source = String(text || '').trim();
  if (!source || source.length > MAX_TEXT_LEN) return source;
  if (cache.has(source)) return cache.get(source);
  // 只输出词典命中的标准译名，其余保留英文原文，不做任何在线翻译
  const result = directTerm(source) || source;
  if (cache.size < CACHE_LIMIT) cache.set(source, result);
  return result;
}

async function translateTexts(texts) {
  const list = Array.isArray(texts) ? texts : [];
  return Promise.all(list.slice(0, MAX_BATCH).map((text) => translate(text)));
}

module.exports = { translate, translateTexts };
