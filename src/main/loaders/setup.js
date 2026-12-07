'use strict';

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../core/paths');
const meta = require('../mc/meta');
const installer = require('../mc/installer');
const augment = require('./augment');
const optifine = require('./optifine');
const api = require('../modrinth/api');
const content = require('../modrinth/installer');

function normalize(input) {
  const value = typeof input === 'string' ? { mc: input } : input || {};
  const plan = { mc: String(value.mc || '').trim(), loader: value.loader || 'vanilla', loaderVersion: String(value.loaderVersion || '').trim() };
  if (!plan.mc || !/^[a-zA-Z0-9._-]+$/.test(plan.mc) || ['.', '..'].includes(plan.mc)) throw new Error('无效的游戏版本');
  if (!['vanilla', 'fabric', 'forge', 'neoforge'].includes(plan.loader)) throw new Error('未知加载器');
  if (plan.loader !== 'vanilla' && !/^[a-zA-Z0-9._-]+$/.test(plan.loaderVersion)) throw new Error('请选择加载器版本');
  if (plan.loader === 'vanilla') plan.loaderVersion = '';
  return plan;
}

async function setupOptions(input) {
  const plan = normalize(input);
  let shaders = [];
  if (['vanilla', 'forge'].includes(plan.loader)) {
    const builds = await optifine.listVersions(plan.mc);
    shaders = builds.filter((build) => plan.loader === 'vanilla' || optifine.isForgeCompatible(build, plan.mc, plan.loaderVersion))
      .map((build) => ({ value: `optifine:${build.type}|${build.patch}`, label: `OptiFine ${build.selfVersion || `${build.type} ${build.patch}`}` }));
  } else {
    const builds = await api.getVersions('iris', { gameVersion: plan.mc, loader: plan.loader });
    shaders = builds.filter((build) => (build.game_versions || []).includes(plan.mc) && (build.loaders || []).includes(plan.loader) && api.primaryFile(build))
      .map((build) => ({ value: `iris:${build.id}`, label: `Iris ${build.version_number || build.name || build.id}` }));
  }
  return { shaders, ...(shaders.length ? {} : { message: '未查询到与当前游戏和加载器版本确认兼容的光影支持版本' }) };
}

async function targetPlan(targetId) {
  if (typeof targetId !== 'string' || !targetId.trim() || /[<>:"/\\|?*\x00-\x1f]/.test(targetId) || ['.', '..'].includes(targetId)) throw new Error('请指定有效的目标版本');
  const context = await content.versionContext(targetId);
  const loaderVersion = context.loader === 'forge' ? optifine.forgeVersion(context.json, context.gameVersion) : '';
  return { mc: context.gameVersion, loader: context.loader, loaderVersion, context };
}

async function shaderOptions(targetId) {
  const plan = await targetPlan(targetId);
  const modsDir = path.join(paths.dirs.version(targetId), 'mods');
  const modFiles = fs.existsSync(modsDir) ? await fs.promises.readdir(modsDir) : [];
  if (/optifine:OptiFine/i.test(JSON.stringify(plan.context.json.libraries || [])) || modFiles.some((name) => /^(iris(?:-|_|\d)|OptiFine[_-]).*\.jar$/i.test(name))) return { shaders: [], message: '此版本已安装光影支持' };
  if (!['vanilla', 'fabric', 'forge', 'neoforge'].includes(plan.loader)) return { shaders: [], message: '当前加载器不支持后补光影' };
  // 查询不到 Forge 版本时不把任何构建宣称为兼容。
  if (plan.loader === 'forge' && !plan.loaderVersion) return { shaders: [], message: '无法确认当前 Forge 版本，不能安装 OptiFine' };
  return setupOptions({ ...plan, loaderVersion: plan.loaderVersion || (plan.loader === 'vanilla' ? '' : 'installed') });
}

function innerReport(report) {
  return (event) => { if (event && event.phase !== 'done' && report) report(event); };
}

async function applyShader(targetId, shader, report) {
  const options = await shaderOptions(targetId);
  if (!options.shaders.some((item) => item.value === shader)) throw new Error('所选光影支持版本与当前版本不兼容或已不可用');
  const plan = await targetPlan(targetId);
  paths.saveConfig({ isolation: true });
  if (shader.startsWith('optifine:')) {
    const [type, patch] = shader.slice(9).split('|');
    return optifine.install(plan.mc, { type, patch, targetVersionId: targetId, report });
  }
  return content.installContent({ projectId: 'iris', versionId: shader.slice(5), targetVersionId: targetId, contentType: 'mod', loader: plan.loader, strictDependencies: true, report });
}

async function installShader({ targetVersionId, shader } = {}, { report } = {}) {
  try {
    const result = await applyShader(targetVersionId, shader, innerReport(report));
    if (report) report({ phase: 'done', message: '光影支持安装完成', completed: 1, total: 1 });
    return result;
  } catch (err) {
    if (report) report({ phase: 'done', message: `光影支持安装失败：${err.message}`, completed: 1, total: 1 });
    throw err;
  }
}

async function install(input, { report } = {}) {
  let plan;
  let owned = false;
  const descriptors = [];
  let initialMods = new Set();
  try {
    plan = normalize(input);
    if (fs.existsSync(meta.versionJsonPath(plan.mc))) throw new Error('该版本已存在；加载器只能在下载游戏时选择');
    const modsDir = path.join(paths.dirs.version(plan.mc), 'mods');
    initialMods = new Set(fs.existsSync(modsDir) ? await fs.promises.readdir(modsDir) : []);
    descriptors.push(meta.versionJsonPath(plan.mc));
    const temporaryId = plan.loader === 'forge' ? `${plan.mc}-forge-${plan.loaderVersion.replace(`${plan.mc}-`, '')}` : plan.loader === 'neoforge' ? `neoforge-${plan.loaderVersion}` : '';
    if (temporaryId && fs.existsSync(meta.versionJsonPath(temporaryId))) throw new Error(`加载器安装器的目标版本 ${temporaryId} 已存在，不能覆盖`);
    if (temporaryId) descriptors.push(meta.versionJsonPath(temporaryId));
    owned = true;
    const childReport = innerReport(report);
    const base = await installer.installVersion(plan.mc, { report: childReport });
    if (base.failedCount) throw new Error(`原版依赖下载失败：${base.failedCount} 个文件`);
    if (plan.loader !== 'vanilla') await augment.applyLoader(plan.mc, plan.loader, plan.loaderVersion, { report: childReport });
    if (report) report({ phase: 'done', message: '游戏安装完成', completed: 1, total: 1 });
    return { ok: true, id: plan.mc, versionId: plan.mc, ...plan };
  } catch (err) {
    // 撤销本次新建描述文件和新增 Mod jar，保留下载缓存及原有用户数据，使下载界面可重试。
    if (owned) {
      const modsDir = path.join(paths.dirs.version(plan.mc), 'mods');
      const mods = fs.existsSync(modsDir) ? await fs.promises.readdir(modsDir) : [];
      for (const name of mods) {
        const file = path.join(modsDir, name);
        if (!initialMods.has(name) && /\.jar$/i.test(name) && (await fs.promises.lstat(file)).isFile()) descriptors.push(file);
      }
      for (const file of descriptors) {
        try { await fs.promises.unlink(file); }
        catch (cleanupError) { if (cleanupError.code !== 'ENOENT') err.message += `；清理未完成安装失败，请移除 ${file} 后重试：${cleanupError.message}`; }
      }
    }
    if (report) report({ phase: 'done', message: `游戏安装失败：${err.message}`, completed: 1, total: 1 });
    throw err;
  }
}

module.exports = { setupOptions, shaderOptions, installShader, install, normalize };
