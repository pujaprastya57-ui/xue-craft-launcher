'use strict';

/* 从 CFPA 词典生成启动器内置术语表。
 *
 * 数据来源：CFPATools/i18n-dict 的 Dict-Mini.json（由 CFPAOrg/Minecraft-Mod-Language-Package
 * 的 zh_cn 翻译整理而来，CC BY-NC-SA 4.0）。词典每周五更新，需要时重新下载后执行：
 *   node scripts/build-cfpa-dict.js <Dict-Mini.json 路径>
 *
 * 只保留全小写的通用词条，避免把模组名与加载器名（Fabric、Forge、Sodium 等）
 * 当成术语硬翻译；专有名词由运行时的保护词表原样保留。
 */

const fs = require('node:fs');
const path = require('node:path');

const source = process.argv[2];
if (!source || !fs.existsSync(source)) {
  console.error('用法: node scripts/build-cfpa-dict.js <Dict-Mini.json>');
  process.exit(1);
}

const dict = JSON.parse(fs.readFileSync(source, 'utf8'));

// 个别词条在资源简介语境下的标准说法
const OVERRIDES = {
  mod: '模组',
  mods: '模组',
  shader: '光影',
  shaders: '光影',
  'shader pack': '光影包',
  'shader packs': '光影包',
  'resource pack': '资源包',
  'resource packs': '资源包',
  'data pack': '数据包',
  'data packs': '数据包',
  datapack: '数据包',
  datapacks: '数据包',
  modpack: '整合包',
  modpacks: '整合包',
  'mod pack': '整合包',
  'mod packs': '整合包',
};

// CFPA 词典以全小写收录有限，这里补充常见的大写术语（仍会做整词匹配）
const EXTRA = {
  Biome: '生物群系',
  Dimension: '维度',
  Structure: '结构',
  Shader: '光影',
  Shaders: '光影',
  'Resource Pack': '资源包',
  Datapack: '数据包',
  Modpack: '整合包',
};

const out = {};
for (const [key, value] of Object.entries(dict)) {
  if (!Array.isArray(value) || !value.length) continue;
  const en = String(key).trim();
  const zh = String(value[0] || '').trim();
  if (en.length < 3 || en.length > 40) continue;
  if (/[\r\n]/.test(en)) continue;
  if (!/[\u4e00-\u9fff]/.test(zh) || zh === en) continue;
  // 仅收全小写词条：大写开头的多为模组名或专有名词，不能硬翻
  if (!/^[a-z][a-z0-9 '\-./+]*$/.test(en)) continue;
  out[en] = zh;
}

Object.assign(out, OVERRIDES, EXTRA);

const target = path.join(__dirname, '..', 'src', 'main', 'cfpa-dict.json');
fs.writeFileSync(target, JSON.stringify(out), 'utf8');
console.log('术语条目', Object.keys(out).length, '体积', Math.round(fs.statSync(target).size / 1024) + 'KB');
