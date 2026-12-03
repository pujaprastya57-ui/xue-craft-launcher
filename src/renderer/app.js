'use strict';

/* global xuecraft */

const api = window.xuecraft;
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  info: null,
  config: {},
  accounts: [],
  activeId: '',
  versions: [],
  manifest: [],
  manifestType: 'release',
  selectedVersion: '',
  downloadTab: 'vanilla',
  loadedLoaderMc: '',
  running: false,
  installing: false,
  update: { checking: false, downloading: false, info: null },
  modrinth: {
    type: 'mod',
    query: '',
    gameVersion: '',
    loader: '',
    sort: 'relevance',
    // 两个来源互相独立：各自维护分页、总数与错误；双源同时开启时 Modrinth 优先、CurseForge 去重
    sources: { modrinth: true, curseforge: false },
    pools: { modrinth: [], curseforge: [] },
    offsets: { modrinth: 0, curseforge: 0 },
    totals: { modrinth: 0, curseforge: 0 },
    errors: { modrinth: '', curseforge: '' },
    hits: [],
    total: 0,
    offset: 0,
    loading: false,
  },
  cfStatus: { configured: false, source: '', line: 'mirror' },
  modal: { source: 'modrinth', projectId: '', project: null, versions: [], selectedVersionId: '' },
};

const VIEW_META = {
  home: ['启动游戏', '选择版本，一键进入世界'],
  versions: ['版本管理', '修复、删除与打开本地版本目录'],
  download: ['下载游戏', '原版全版本与 Mod 加载器安装'],
  modrinth: ['资源中心', 'Mod、整合包、资源包、光影与数据包'],
  account: ['账户', '微软正版账号登录与切换'],
  settings: ['设置', '内存、Java、版本隔离与下载选项'],
};

/* ---------------- 工具函数 ---------------- */
// CSP 禁止内联事件处理器（onerror），图片加载失败统一在这里移除，避免留下裂图
document.addEventListener(
  'error',
  (event) => {
    const target = event.target;
    if (target && target.tagName === 'IMG') target.remove();
  },
  true
);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function friendlyError(err) {
  const msg = String((err && err.message) || err || '未知错误');
  return msg.replace(/Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

function toast(message, type = 'info', timeout = 3600) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toastRoot').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    el.style.transition = '0.2s';
    setTimeout(() => el.remove(), 220);
  }, timeout);
}

function setStatus(text, kind = '') {
  const pill = $('#statusPill');
  pill.className = `status-pill ${kind}`;
  pill.querySelector('span').textContent = text;
}

/** 下载/安装进行中禁用启动，避免与安装任务互相等待 */
function setInstalling(flag, label = '') {
  state.installing = flag;
  if (flag && label) setStatus(label, 'busy');
  syncLaunchButton();
}

function syncLaunchButton() {
  const btn = $('#btnLaunch');
  if (!btn) return;
  const hasVersion = !!selectedVersionInfo();
  btn.disabled = state.installing || !hasVersion;
  // 首页快捷文件夹按钮：没有选中版本时禁用
  for (const id of ['#btnOpenMods', '#btnOpenShaders', '#btnOpenResourcePacks']) {
    const folderBtn = $(id);
    if (folderBtn) folderBtn.disabled = state.installing || !hasVersion;
  }
}

/** 开始一个下载/安装任务；已有任务进行中时提示并返回 false */
function beginInstall(label) {
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return false;
  }
  setInstalling(true, label);
  return true;
}

function loaderName(version) {
  if (!version) return '原版';
  const map = {
    fabric: 'Fabric',
    forge: 'Forge',
    neoforge: 'NeoForge',
    quilt: 'Quilt',
    optifine: 'OptiFine',
    loader: '加载器',
  };
  return map[version.loader] || '原版';
}

function loaderBadgeClass(loader) {
  if (loader === 'fabric') return 'green';
  if (loader === 'forge') return 'blue';
  if (loader === 'neoforge') return 'purple';
  return 'orange';
}

function selectedVersionInfo() {
  return state.versions.find((v) => v.id === state.selectedVersion) || null;
}

function activeAccount() {
  return state.accounts.find((a) => a.uuid === state.activeId) || state.accounts[0] || null;
}

const AVATAR_SERVICES = [
  (id, size) => `https://mc-heads.net/avatar/${id}/${size}`,
  (id, size) => `https://crafatar.com/avatars/${id}?size=${size}&overlay`,
  (id, size) => `https://minotar.net/helm/${id}/${size}.png`,
  (id, size) => `https://visage.surgeplay.com/face/${size}/${id}`,
];

function skinHeadUrl(skin) {
  const url = String((skin && skin.url) || '');
  return url ? url.replace(/^http:\/\//i, 'https://') : '';
}

/**
 * 渲染账号头像：优先用微软档案里的皮肤贴图裁出头部，
 * 加载失败时依次回退到第三方头像服务，全部失败则显示名字首字母。
 */
function mountAvatar(el, account) {
  if (!el) return;
  el.innerHTML = '';
  el.classList.remove('skin-head');
  el.style.backgroundImage = '';
  el.style.backgroundSize = '';
  el.style.backgroundPosition = '';
  const initial = account && account.name ? String(account.name).slice(0, 1).toUpperCase() : '?';
  el.textContent = initial;
  if (!account || !account.uuid) return;

  const uuid = String(account.uuid).replace(/-/g, '');
  const size = el.clientWidth || (el.classList.contains('small') ? 32 : 36);
  const skinUrl = skinHeadUrl((account.skins || [])[0]);
  const sources = [];
  if (skinUrl) sources.push({ type: 'skin', url: skinUrl });
  for (const make of AVATAR_SERVICES) sources.push({ type: 'image', url: make(uuid, size) });

  let index = 0;
  const tryNext = () => {
    if (index >= sources.length || !el.isConnected) return;
    const source = sources[index++];
    const img = new Image();
    img.onload = () => {
      if (!el.isConnected) return;
      el.textContent = '';
      if (source.type === 'skin') {
        // 皮肤贴图按 8 倍缩放，裁剪头部与帽子层
        el.classList.add('skin-head');
        const scale = size * 8;
        el.style.backgroundImage = `url("${source.url}"), url("${source.url}")`;
        el.style.backgroundSize = `${scale}px ${scale}px`;
        el.style.backgroundPosition = `-${size}px -${size}px, -${size * 5}px -${size}px`;
      } else {
        const node = document.createElement('img');
        node.src = source.url;
        node.alt = '';
        el.appendChild(node);
      }
    };
    img.onerror = () => tryNext();
    img.src = source.url;
  };
  tryNext();
}

/* ---------------- 导航 ---------------- */
function switchView(view) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  const [title, subtitle] = VIEW_META[view] || ['', ''];
  $('#viewTitle').textContent = title;
  $('#viewSubtitle').textContent = subtitle;
  if (view === 'versions') refreshVersions();
  if (view === 'modrinth' && state.modrinth.hits.length === 0) searchModrinth(true);
  if (view === 'download') ensureLoaderMcOptions();
  if (view === 'account') renderAccounts();
}

/* ---------------- 初始化 ---------------- */
async function init() {
  bindEvents();
  subscribeEvents();
  // 首次启动必须同意服务条款与隐私政策，否则退出
  const accepted = await window.XueCraftLegal.ensureAccepted();
  if (!accepted) {
    window.close();
    return;
  }
  try {
    const info = await api.info();
    state.info = info;
    state.config = info.config || {};
    state.accounts = info.accounts || [];
    state.activeId = info.activeId || '';
    state.versions = info.versions || [];
    state.selectedVersion =
      (state.config.selectedVersion && state.versions.some((v) => v.id === state.config.selectedVersion)
        ? state.config.selectedVersion
        : state.versions[0]?.id) || '';
    $('#rootInfo').textContent = info.root;
    $('#aboutRoot').textContent = info.root;
    if ($('#aboutMinecraft')) $('#aboutMinecraft').textContent = info.minecraftDir || '-';
    if ($('#aboutLogin')) $('#aboutLogin').textContent = info.loginDir || '-';
    $('#footerVersion').textContent = `xue Craft v${info.appVersion || '1.1.0'} · 正版登录`;
    $('#aboutVersion').textContent = `xue Craft launcher ${info.appVersion || '1.1.0'}`;
    renderJavaInfo(info.java || []);
    renderSettings();
    renderAll();
    await loadManifest('release');
    loadModrinthVersionFilter();
    try {
      state.cfStatus = await api.curseforge.status();
    } catch {
      state.cfStatus = { configured: false, source: '', line: 'mirror' };
    }
    renderSourceStatus();
    searchModrinth(true);
    if (state.config.autoCheckUpdate !== false) {
      setTimeout(() => checkLauncherUpdate({ silent: true }), 1500);
    }
  } catch (err) {
    toast(`初始化失败：${friendlyError(err)}`, 'error', 6000);
  }
}

function renderAll() {
  renderAccounts();
  renderVersions();
  renderManifest();
  renderSettingsValues();
}

/* ---------------- 账户 ---------------- */
function renderAccounts() {
  const account = activeAccount();
  const name = account ? account.name : '未登录';
  const sub = account ? '微软正版账号' : '点击登录微软账号';

  const mini = $('#accountMini');
  mini.querySelector('#miniName').textContent = name;
  mini.querySelector('#miniSub').textContent = sub;
  const miniAvatar = $('#miniAvatar');
  mountAvatar(miniAvatar, account);

  $('#launchAccountName').textContent = name;
  $('#launchAccountSub').textContent = account ? '正版账号 · 已就绪' : '需要微软正版账号才能进入服务器';
  mountAvatar($('#launchAvatar'), account);
  $('#btnLoginQuick').textContent = account ? '切换账号' : '登录';

  $('#accountCount').textContent = state.accounts.length ? `${state.accounts.length} 个账号` : '';
  const list = $('#accountList');
  if (!state.accounts.length) {
    list.innerHTML = '<div class="empty">还没有登录账号，请先使用浏览器登录微软账号。</div>';
    return;
  }
  list.innerHTML = state.accounts
    .map(
      (a) => `
      <div class="account-card ${a.uuid === state.activeId ? 'active' : ''}">
        <div class="avatar" data-account-avatar="${esc(a.uuid)}"></div>
        <div class="info">
          <strong>${esc(a.name)}</strong>
          <span>${a.uuid === state.activeId ? '当前使用' : '已登录'} · ${esc(String(a.uuid).slice(0, 8))}…</span>
        </div>
        ${a.uuid === state.activeId
          ? '<span class="badge green">使用中</span>'
          : `<button class="ghost-btn slim" data-account-action="switch" data-uuid="${esc(a.uuid)}">切换</button>`}
        <button class="ghost-btn slim danger" data-account-action="logout" data-uuid="${esc(a.uuid)}">退出</button>
      </div>`
    )
    .join('');
  $$('[data-account-avatar]').forEach((el) => {
    const account = state.accounts.find((a) => a.uuid === el.dataset.accountAvatar);
    mountAvatar(el, account);
  });
}

async function startBrowserLogin() {
  const btn = $('#btnLoginBrowser');
  btn.disabled = true;
  $('#deviceCodeBox').classList.add('hidden');
  setStatus('等待登录', 'busy');
  try {
    await api.auth.loginBrowser();
    setStatus('已登录');
    renderAccounts();
  } catch (err) {
    setStatus('登录失败', 'error');
    toast(`登录失败：${friendlyError(err)}`, 'error', 7000);
  } finally {
    btn.disabled = false;
  }
}

async function startDeviceLogin() {
  const btn = $('#btnLoginDevice');
  btn.disabled = true;
  $('#deviceCodeBox').classList.remove('hidden');
  $('#deviceCode').textContent = '······';
  $('#deviceCodeStatus').textContent = '正在向微软申请设备代码…';
  try {
    const code = await api.auth.loginDevice();
    $('#deviceCode').textContent = code.userCode;
    $('#deviceCodeStatus').textContent = '请在浏览器中输入该代码完成登录，授权后将自动完成';
    $('#btnOpenLogin').dataset.url = code.verificationUri || 'https://microsoft.com/link';
    setStatus('等待登录', 'busy');
  } catch (err) {
    $('#deviceCodeStatus').textContent = friendlyError(err);
    toast(`设备代码登录不可用：${friendlyError(err)}`, 'error', 8000);
    btn.disabled = false;
  }
}

/* ---------------- 版本与首页 ---------------- */
function renderVersions() {
  const select = $('#launchVersionSelect');
  if (!state.versions.length) {
    select.innerHTML = '<option value="">尚未安装任何版本</option>';
    select.disabled = true;
  } else {
    select.disabled = false;
    select.innerHTML = state.versions
      .map((v) => `<option value="${esc(v.id)}" ${v.id === state.selectedVersion ? 'selected' : ''}>${esc(v.id)}（${loaderName(v)} · ${esc(v.gameVersion)}）</option>`)
      .join('');
  }

  const info = selectedVersionInfo();
  if (info) {
    $('#heroVersion').textContent = info.id;
    $('#heroGameVersion').textContent = info.loader
      ? `${loaderName(info)} · Minecraft ${info.gameVersion}`
      : `Minecraft ${info.gameVersion}`;
    $('#heroLoader').textContent = loaderName(info);
  } else {
    $('#heroVersion').textContent = '尚未安装版本';
    $('#heroGameVersion').textContent = '请前往「下载游戏」安装原版或 Mod 加载器';
    $('#heroLoader').textContent = '未就绪';
  }
  syncLaunchButton();

  $('#isolationInfo').textContent = state.config.isolation ? '已开启' : '已关闭';
  $('#memoryLabel').textContent = `${state.config.memoryMax || 4096} MB`;
  const range = $('#memoryRange');
  range.value = state.config.memoryMax || 4096;

  $('#versionCount').textContent = `${state.versions.length} 个版本`;
  const list = $('#versionList');
  if (!state.versions.length) {
    list.innerHTML = '<div class="empty">还没有安装版本，去「下载游戏」安装一个吧。</div>';
    return;
  }
  list.innerHTML = state.versions
    .map(
      (v) => `
      <div class="version-row">
        <span class="badge ${loaderBadgeClass(v.loader)}">${loaderName(v)}</span>
        <div class="version-main">
          <strong>${esc(v.id)}</strong>
          <div class="meta">
            <span>Minecraft ${esc(v.gameVersion)}</span>
            <span>安装于 ${formatDate(v.installedAt)}</span>
            <span>${v.hasJar ? '主文件完整' : '主文件缺失'}</span>
          </div>
        </div>
        <div class="row-actions">
          <button class="ghost-btn slim" data-action="launch" data-id="${esc(v.id)}">启动</button>
          <button class="ghost-btn slim" data-action="repair" data-id="${esc(v.id)}">修复</button>
          <button class="ghost-btn slim" data-action="open" data-id="${esc(v.id)}">打开目录</button>
          <button class="ghost-btn slim danger" data-action="delete" data-id="${esc(v.id)}">删除</button>
        </div>
      </div>`
    )
    .join('');
}

async function refreshVersions() {
  try {
    state.versions = await api.versions.local();
    if (!state.versions.some((v) => v.id === state.selectedVersion)) {
      state.selectedVersion = state.versions[0]?.id || '';
      await api.config.save({ selectedVersion: state.selectedVersion });
    }
    renderVersions();
    renderManifest();
  } catch (err) {
    toast(`读取版本失败：${friendlyError(err)}`, 'error');
  }
}

async function deleteVersionRow(id) {
  if (!window.confirm(`确定删除版本「${id}」吗？该版本隔离目录中的存档与 mods 也会被删除。`)) return;
  try {
    await api.versions.remove(id);
    toast('版本已删除', 'success');
    await refreshVersions();
  } catch (err) {
    toast(`删除失败：${friendlyError(err)}`, 'error');
  }
}

/* ---------------- 原版下载清单 ---------------- */
async function loadManifest(type = state.manifestType) {
  state.manifestType = type;
  try {
    const all = await api.manifest('all');
    state.manifest = type === 'all' ? all : all.filter((v) => v.type === type);
    if (type === 'all') state.manifest = all;
    renderManifest();
  } catch (err) {
    toast(`加载版本清单失败：${friendlyError(err)}`, 'error', 5000);
  }
}

function installedIds() {
  return new Set(state.versions.map((v) => v.id));
}

function renderManifest() {
  const list = $('#manifestList');
  if (!list) return;
  const installed = installedIds();
  const keyword = ($('#versionSearch').value || '').trim().toLowerCase();
  let items = state.manifest;
  if (keyword) items = items.filter((v) => v.id.toLowerCase().includes(keyword));
  if (!items.length) {
    list.innerHTML = '<div class="empty">没有匹配的版本</div>';
    return;
  }
  list.innerHTML = items
    .slice(0, 400)
    .map((v) => {
      const isInstalled = installed.has(v.id);
      return `
      <div class="version-item">
        <span class="id">${esc(v.id)}</span>
        <span class="type-tag">${v.type === 'release' ? '正式版' : v.type === 'snapshot' ? '快照' : '旧版'}</span>
        <span class="date">${formatDate(v.releaseTime)}</span>
        <span class="install-state ${isInstalled ? 'done' : ''}">${isInstalled ? '已安装' : ''}</span>
        <button class="ghost-btn slim" data-install="${esc(v.id)}" ${isInstalled ? 'disabled' : ''}>${isInstalled ? '已安装' : '安装'}</button>
      </div>`;
    })
    .join('');
}

async function installVanilla(id) {
  if (!beginInstall('安装中')) return;
  try {
    const result = await api.installVersion(id);
    if (result.failedCount) toast(`安装完成，${result.failedCount} 个文件失败，可稍后「修复」`, 'info', 5000);
    else toast(`${id} 安装完成`, 'success');
    await refreshVersions();
    if (!state.selectedVersion) {
      state.selectedVersion = id;
      await api.config.save({ selectedVersion: id });
      renderVersions();
    }
    setStatus('就绪');
  } catch (err) {
    setStatus('安装失败', 'error');
    toast(`安装失败：${friendlyError(err)}`, 'error', 6000);
  } finally {
    setInstalling(false);
  }
}

/* ---------------- 加载器 ---------------- */
function ensureLoaderMcOptions() {
  const select = $('#loaderMcVersion');
  if (select.options.length > 1) return;
  const releases = state.manifest.filter((v) => v.type === 'release').map((v) => v.id);
  const all = state.manifest.map((v) => v.id);
  const options = Array.from(new Set([...releases, ...all]));
  select.innerHTML = options.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
  if (state.selectedVersion) {
    const info = selectedVersionInfo();
    const base = info ? info.gameVersion : '';
    if (base) select.value = base;
  }
  loadLoaderVersions();
}

async function loadLoaderVersions() {
  const mc = $('#loaderMcVersion').value;
  const type = $('#loaderType').value;
  const select = $('#loaderVersion');
  const hint = $('#loaderHint');
  if (!mc) return;
  select.innerHTML = '<option>加载中…</option>';
  select.disabled = true;
  hint.textContent = '正在获取加载器版本列表…';
  try {
    let data;
    let recommended = '';
    if (type === 'fabric') {
      data = (await api.loaders.fabricVersions(mc)).map((v) => ({ value: v.version, label: v.version + (v.stable ? '（稳定）' : '') }));
    } else if (type === 'forge') {
      const result = await api.loaders.forgeVersions(mc);
      recommended = result.recommended || '';
      data = result.versions.map((v) => ({ value: v.artifact, label: v.loader }));
    } else if (type === 'optifine') {
      // OptiFine 由后端自动下载、注入并注册版本，这里只选择 build
      const list = await api.optifine.versions(mc);
      data = list.map((v) => ({
        value: `${v.type}|${v.patch}`,
        label: `${v.selfVersion}${v.preview ? '（预览版）' : '（正式版）'}${v.forge ? ` · Forge ${v.forge}` : ''}`,
      }));
      recommended = list[0] ? `${list[0].type}|${list[0].patch}` : '';
    } else {
      const result = await api.loaders.neoForgeVersions(mc);
      recommended = result.recommended || '';
      data = result.versions.map((v) => ({ value: v.artifact, label: v.loader }));
    }
    if (!data.length) {
      select.innerHTML = '<option value="">无可用版本</option>';
      select.disabled = true;
      hint.textContent = `${mc} 没有找到可用的 ${type} 版本`;
      return;
    }
    select.disabled = false;
    select.innerHTML = data.map((d) => `<option value="${esc(d.value)}">${esc(d.label)}</option>`).join('');
    if (recommended) {
      const match = data.find((d) => d.value.endsWith(recommended) || d.value === recommended);
      if (match) select.value = match.value;
    }
    hint.textContent =
      type === 'optifine'
        ? `已找到 ${data.length} 个 OptiFine 版本，默认选择最新正式版；安装后会自动加入版本列表。`
        : `已找到 ${data.length} 个可用版本，推荐安装最新稳定版。`;
  } catch (err) {
    select.innerHTML = '<option value="">获取失败</option>';
    hint.textContent = `获取版本失败：${friendlyError(err)}`;
  }
}

async function installLoader() {
  const mc = $('#loaderMcVersion').value;
  const type = $('#loaderType').value;
  const version = $('#loaderVersion').value;
  if (!mc || !version) return;
  if (!beginInstall('安装加载器')) return;
  $('#btnInstallLoader').disabled = true;
  try {
    let result;
    if (type === 'optifine') {
      const [ofType, ofPatch] = version.split('|');
      result = await api.optifine.install({ mc, type: ofType, patch: ofPatch });
      toast(`OptiFine ${result.selfVersion} 已注册为版本 ${result.id}`, 'success', 6000);
    } else {
      result = await api.loaders.install({ type, mc, version });
      toast(`${loaderName({ loader: type })} 安装完成`, 'success');
    }
    await refreshVersions();
    if (result && result.id) {
      state.selectedVersion = result.id;
      await api.config.save({ selectedVersion: result.id });
      renderVersions();
    }
    setStatus('就绪');
  } catch (err) {
    setStatus('安装失败', 'error');
    toast(`加载器安装失败：${friendlyError(err)}`, 'error', 8000);
  } finally {
    $('#btnInstallLoader').disabled = false;
    setInstalling(false);
  }
}

/* ---------------- Modrinth ---------------- */
/** 资源列表请求序号：新的搜索会让旧的翻译结果失效 */
let modrinthZhSeq = 0;

function loadModrinthVersionFilter() {
  const select = $('#modrinthGameVersion');
  const releases = state.manifest.filter((v) => v.type === 'release').slice(0, 80);
  select.innerHTML =
    '<option value="">所有游戏版本</option>' +
    releases.map((v) => `<option value="${esc(v.id)}">${esc(v.id)}</option>`).join('');
}

/** 当前勾选的资源来源（固定顺序，保证混排结果稳定） */
function selectedSources() {
  return ['modrinth', 'curseforge'].filter((source) => state.modrinth.sources[source]);
}

/** 资源去重键：去掉括号补充说明、类型后缀与标点，仅保留字母数字 */
function resourceIdentityKeys(hit) {
  const normalize = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/\b(mods?|shaders?|shaderpacks?|resource\s*packs?|datapacks?|plugins?)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, '');
  const keys = new Set();
  for (const value of [hit.slug, hit.title]) {
    const key = normalize(value);
    if (key.length >= 3) keys.add(key);
  }
  return keys;
}

/**
 * 合并两个来源的命中池：
 *   1. 同时勾选 Modrinth + CurseForge 时，Modrinth 结果整体优先展示；
 *   2. 同一资源在两边重复命中时，剔除 CurseForge 条目，只保留 Modrinth；
 *   3. 只勾选单一来源时直接返回该来源，不做跨平台映射。
 */
function mergeSourcePools() {
  const m = state.modrinth;
  const sources = selectedSources();
  const modrinth = sources.includes('modrinth') ? m.pools.modrinth || [] : [];
  const curseforge = sources.includes('curseforge') ? m.pools.curseforge || [] : [];
  if (!modrinth.length || !curseforge.length) return [...modrinth, ...curseforge];

  const seen = new Set();
  for (const hit of modrinth) {
    for (const key of resourceIdentityKeys(hit)) seen.add(key);
  }
  const uniqueCurseForge = curseforge.filter(
    (hit) => ![...resourceIdentityKeys(hit)].some((key) => seen.has(key))
  );
  return [...modrinth, ...uniqueCurseForge];
}

/** 资源来源区的常驻提示：根据 CurseForge Key 是否已配置给出不同说明 */
function renderSourceStatus() {
  const hint = $('#sourceHint');
  if (!hint) return;
  hint.textContent = state.cfStatus && state.cfStatus.configured
    ? '两个来源独立检索，可同时勾选并行搜索；双源时 Modrinth 结果优先、重复资源自动去重；CurseForge 使用官方线路（已配置 API Key）。'
    : '两个来源独立检索，可同时勾选并行搜索；双源时 Modrinth 结果优先、重复资源自动去重；CurseForge 未配置 Key，将自动使用社区镜像（MCIM）。';
}

function refreshSourceHint(zh) {
  const hint = $('#modrinthHint');
  if (!hint) return;
  const sources = selectedSources();
  const labels = sources.map((source) => {
    if (source !== 'curseforge') return 'Modrinth';
    return state.cfStatus && state.cfStatus.line === 'mirror' ? 'CurseForge（镜像）' : 'CurseForge';
  });
  const zhPart = zh && zh.changed ? `已将中文关键词转换为：${zh.query}。` : '';
  hint.textContent = `${zhPart}正在检索：${labels.join(' + ') || '未选择来源'}。常见资源显示社区通用中文名称与中文简介，未收录的保留作者英文原文。`;
}

async function searchModrinth(reset = false) {
  const m = state.modrinth;
  if (m.loading) return;
  const sources = selectedSources();
  if (!sources.length) {
    toast('请至少勾选一个资源来源', 'error');
    return;
  }
  if (reset) {
    m.pools = { modrinth: [], curseforge: [] };
    m.offsets = { modrinth: 0, curseforge: 0 };
    m.totals = { modrinth: 0, curseforge: 0 };
    m.errors = { modrinth: '', curseforge: '' };
    m.hits = [];
    modrinthZhSeq += 1;
  }
  const seq = modrinthZhSeq;
  m.loading = true;
  $('#btnModrinthSearch').disabled = true;
  if (!m.hits.length) {
    const text =
      sources.length === 2
        ? '正在并行搜索 Modrinth 与 CurseForge…'
        : sources[0] === 'curseforge'
          ? '正在搜索 CurseForge…'
          : '正在搜索 Modrinth…';
    $('#modrinthResults').innerHTML = `<div class="empty">${text}</div>`;
  }
  const zh = window.XueCraftZh.translateQuery(m.query);
  refreshSourceHint(zh);

  // 两个来源并行检索，任一来源失败不影响另一来源展示
  const tasks = sources.map(async (source) => {
    try {
      if (source === 'modrinth') {
        const data = await api.modrinth.search({
          query: zh.query,
          type: m.type,
          gameVersion: m.gameVersion,
          loader: m.loader,
          offset: m.offsets.modrinth,
          limit: 20,
          sort: m.sort,
        });
        return {
          source,
          hits: (data.hits || []).map((hit) => ({ ...hit, source })),
          total: data.total || 0,
        };
      }
      const data = await api.curseforge.search({
        query: zh.query,
        type: m.type,
        gameVersion: m.gameVersion,
        // 只有 Mod / 整合包按加载器过滤；光影、资源包、数据包没有 Forge / Fabric 标签
        loader: ['mod', 'modpack'].includes(m.type) ? m.loader : '',
        offset: m.offsets.curseforge,
        limit: 20,
        sort: m.sort,
      });
      return {
        source,
        hits: (data.hits || []).map((hit) => ({ ...hit, source })),
        total: data.total || 0,
      };
    } catch (err) {
      return { source, error: friendlyError(err) };
    }
  });

  const results = await Promise.all(tasks);
  for (const result of results) {
    if (result.error) {
      m.errors[result.source] = result.error;
      continue;
    }
    m.errors[result.source] = '';
    m.pools[result.source] = (m.pools[result.source] || []).concat(result.hits);
    m.offsets[result.source] += result.hits.length;
    m.totals[result.source] = result.total;
  }
  m.hits = mergeSourcePools();
  m.total = sources.reduce((sum, source) => sum + (m.totals[source] || 0), 0);
  m.offset = m.hits.length;
  renderModrinth();
  const newHits = results.flatMap((result) => result.hits || []).filter((hit) => !hit.zh);
  translateModrinthHits(newHits, seq).catch(() => {});
  m.loading = false;
  $('#btnModrinthSearch').disabled = false;
}

/** 把未收录资源的标题与简介自动翻译成中文；失败时保留英文原文 */
async function translateModrinthHits(hits, seq) {
  // 标题是模组名等专有名词，保留英文；只把简介翻译成中文
  const targets = (hits || []).filter(
    (hit) =>
      String(hit.description || '').trim() &&
      !window.XueCraftZh.knownFor(hit.slug, hit.title, hit.type)
  );
  if (!targets.length) return;
  // 稍等片刻，避免用户连续切换类型时为已经作废的列表发起翻译
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (seq !== modrinthZhSeq) return;
  const payload = targets.map((hit) => String(hit.description).trim());
  let translated;
  try {
    translated = await api.translate.texts(payload);
  } catch {
    return;
  }
  if (seq !== modrinthZhSeq) return;
  let changed = false;
  targets.forEach((hit, index) => {
    const text = String((translated && translated[index]) || '').trim();
    if (!text || text === payload[index] || !/[\u4e00-\u9fff]/.test(text)) return;
    hit.zh = { zh: hit.title, desc: text };
    changed = true;
  });
  if (changed) renderModrinth();
}

/** 资源详情弹窗：只翻译简介，标题保留英文 */
async function translateProjectModal(project) {
  const descText = String(project.description || '').trim();
  if (!descText) return;
  let translated;
  try {
    translated = await api.translate.texts([descText]);
  } catch {
    return;
  }
  const text = String((translated && translated[0]) || '').trim();
  if (!text || text === descText || !/[\u4e00-\u9fff]/.test(text)) return;
  if (!state.modal || state.modal.projectId !== project.id) return;
  const descEl = $('#mdDesc');
  if (descEl) descEl.textContent = text;
}

function renderModrinth() {
  const m = state.modrinth;
  const list = $('#modrinthResults');
  const errorBox = $('#modrinthSourceErrors');
  if (errorBox) {
    const rows = ['modrinth', 'curseforge']
      .filter((source) => m.sources[source] && m.errors[source])
      .map((source) => {
        // Key 未配置/无效，或镜像线路异常时，给出去设置页切回官方线路的入口
        const needsKey =
          source === 'curseforge' && /API Key|镜像.*(超时|网络|不可用|限流|拒绝)/.test(String(m.errors[source] || ''));
        return `
        <div class="source-error">
          <span class="tag">${source === 'curseforge' ? 'CurseForge' : 'Modrinth'}</span>
          <span>${esc(m.errors[source])}</span>
          ${needsKey ? '<button class="ghost-btn slim" data-open-cf-settings>去设置</button>' : ''}
          <button class="ghost-btn slim" data-retry-source="${source}">重试</button>
        </div>`;
      });
    errorBox.innerHTML = rows.join('');
  }
  if (!m.hits.length) {
    const chineseQuery = /[\u4e00-\u9fff]/.test(m.query);
    const failed = Object.values(m.errors).some(Boolean);
    list.innerHTML = failed
      ? '<div class="empty">当前来源检索失败，可检查网络、筛选条件，或在设置中更换 CurseForge 线路后重试。</div>'
      : chineseQuery
        ? '<div class="empty">没有找到匹配资源。可尝试常见中文关键词，如「优化」「机械动力」「光影」「暮色森林」。</div>'
        : '<div class="empty">没有找到资源，试试更换筛选条件。</div>';
    $('#btnLoadMore').style.display = 'none';
    return;
  }
  list.innerHTML = m.hits
    .map((hit) => {
      const source = hit.source === 'curseforge' ? 'curseforge' : 'modrinth';
      const zh = hit.zh || window.XueCraftZh.knownFor(hit.slug, hit.title, hit.type);
      const title = zh ? zh.zh : hit.title;
      const desc = (zh && zh.desc) || hit.description || '';
      const enTitle = zh && zh.zh !== hit.title ? `<span class="resource-en">${esc(hit.title)}</span>` : '';
      const sourceTag = `<span class="source-tag ${source}">${source === 'curseforge' ? 'CurseForge' : 'Modrinth'}</span>`;
      // CurseForge 详情接口按数字 ID 查询，Modrinth 继续沿用 slug / ID
      const projectKey = source === 'curseforge' ? hit.id : hit.slug || hit.id;
      return `
      <div class="resource-card" data-project="${esc(projectKey)}" data-source="${source}">
        <div class="resource-icon">${hit.icon ? `<img src="${esc(hit.icon)}" alt="" loading="lazy" />` : '✦'}</div>
        <div class="resource-body">
          <div class="resource-title-line"><strong>${esc(title)}</strong>${enTitle}${sourceTag}</div>
          <p>${esc(desc)}</p>
          <div class="resource-stats">
            <span>↓ ${Number(hit.downloads || 0).toLocaleString('en-US')}</span>
            <span>♥ ${Number(hit.follows || 0).toLocaleString('en-US')}</span>
            <span>${esc(hit.author || '')}</span>
          </div>
        </div>
      </div>`;
    })
    .join('');
  const canLoadMore = selectedSources().some(
    (source) => (m.pools[source] || []).length < (m.totals[source] || 0)
  );
  $('#btnLoadMore').style.display = canLoadMore ? '' : 'none';
}

async function openProjectModal(projectId, source = 'modrinth') {
  const isCf = source === 'curseforge';
  try {
    const type = state.modrinth.type;
    const project = isCf ? await api.curseforge.project(projectId) : await api.modrinth.project(projectId);
    const info = selectedVersionInfo();
    const gameVersion = info ? info.gameVersion : '';
    const loader = info && info.loader && info.loader !== 'loader' ? info.loader : '';
    let versions = [];
    try {
      const query = {
        projectId: project.id,
        gameVersion: type === 'modpack' ? '' : gameVersion,
        loader: ['mod', 'modpack'].includes(type) ? loader : '',
      };
      versions = isCf ? await api.curseforge.versions(query) : await api.modrinth.versions(query);
      if (!versions.length) {
        versions = isCf
          ? await api.curseforge.versions({ projectId: project.id })
          : await api.modrinth.versions({ projectId: project.id });
      }
    } catch {
      versions = [];
    }
    state.modal = {
      source: isCf ? 'curseforge' : 'modrinth',
      projectId: project.id,
      project,
      versions,
      selectedVersionId: versions[0]?.id || '',
    };

    const needTarget = type !== 'modpack';
    const targetOptions = state.versions
      .map((v) => `<option value="${esc(v.id)}" ${v.id === state.selectedVersion ? 'selected' : ''}>${esc(v.id)}（${esc(v.gameVersion)}）</option>`)
      .join('');

    const zh = window.XueCraftZh.knownFor(project.slug, project.title, project.project_type || type);
    const projectTitle = zh ? zh.zh : project.title;
    const projectDesc = (zh && zh.desc) || project.description || '';
    const enTitle = zh && zh.zh !== project.title ? `<span class="resource-en">${esc(project.title)}</span>` : '';
    const sourceTag = isCf
      ? '<span class="source-tag curseforge">CurseForge</span>'
      : '<span class="source-tag modrinth">Modrinth</span>';

    const html = `
      <div class="modal">
        <div class="modal-head">
          <div class="resource-icon">${project.icon_url ? `<img src="${esc(project.icon_url)}" alt="" loading="lazy" />` : '✦'}</div>
          <div style="flex:1">
            <h3 id="mdTitle">${esc(projectTitle)}</h3>${enTitle}
            <p id="mdDesc">${esc(projectDesc)}</p>
            <div class="chip-row" style="margin-top:8px">
              <span class="chip">${esc(type === 'mod' ? 'Mod' : type === 'modpack' ? '整合包' : type === 'resourcepack' ? '资源包' : type === 'shader' ? '光影' : '数据包')}</span>
              ${sourceTag}
              <span class="chip">↓ ${Number(project.downloads || 0).toLocaleString('en-US')}</span>
              ${(project.loaders || []).slice(0, 4).map((l) => `<span class="chip">${esc(window.XueCraftZh.loaderName(l))}</span>`).join('')}
              ${(project.categories || []).slice(0, 4).map((c) => `<span class="chip">${esc(window.XueCraftZh.categoryName(c))}</span>`).join('')}
            </div>
          </div>
          <button class="icon-btn" data-close-modal>×</button>
        </div>

        ${needTarget && state.versions.length
          ? `<div class="modal-section">
              <h4>安装到版本</h4>
              <select id="mdTarget">${targetOptions || '<option value="">暂无本地版本</option>'}</select>
            </div>`
          : ''}
        ${needTarget && !state.versions.length ? '<div class="modal-section"><h4>安装到版本</h4><div class="hint">请先安装至少一个游戏版本。</div></div>' : ''}
        <div class="modal-section" id="mdWorldWrap" style="display:none">
          <h4>选择存档（数据包）</h4>
          <select id="mdWorld"></select>
        </div>

        <div class="modal-section">
          <h4>选择资源版本${versions.length ? '' : '（暂无可用版本）'}</h4>
          <div id="mdVersions">
            ${versions
              .slice(0, 30)
              .map(
                (v) => `
                <label class="version-option ${v.id === versions[0]?.id ? 'selected' : ''}" data-version-option="${esc(v.id)}">
                  <div class="v-main">
                    <strong>${esc(v.version_number)}</strong>
                    <span>${esc((v.game_versions || []).slice(0, 4).join(', '))} · ${esc((v.loaders || []).map((l) => window.XueCraftZh.loaderName(l)).join(', '))}</span>
                  </div>
                  <span class="badge">${esc(window.XueCraftZh.versionTypeName(v.version_type))}</span>
                </label>`
              )
              .join('')}
          </div>
        </div>

        <div class="hint" style="margin-bottom:12px">资源版权归原作者所有，安装或使用前请确认其许可协议；本启动器与 ${
          isCf ? 'CurseForge' : 'Modrinth'
        } 无隶属关系。${
          isCf ? '若文件未开放第三方下载，安装时会提示前往 CurseForge 页面手动下载。' : ''
        }</div>

        <div class="modal-actions">
          <button class="ghost-btn" data-close-modal>取消</button>
          <button class="primary-btn" id="mdInstall" ${versions.length ? '' : 'disabled'}>${type === 'modpack' ? '安装整合包' : '安装'}</button>
        </div>
      </div>`;
    openModal(html);
    if (!zh) translateProjectModal(project).catch(() => {});

    if (type === 'datapack' && state.selectedVersion) {
      await loadWorldOptions($('#mdTarget')?.value || state.selectedVersion);
    }
  } catch (err) {
    toast(`加载 ${isCf ? 'CurseForge' : 'Modrinth'} 项目失败：${friendlyError(err)}`, 'error', 5000);
  }
}

/** 读取指定版本存档列表，用于数据包安装 */
async function loadWorldOptions(versionId) {
  const wrap = $('#mdWorldWrap');
  const select = $('#mdWorld');
  if (!wrap || !select) return;
  wrap.style.display = '';
  try {
    const saves = await api.versions.saves(versionId);
    select.innerHTML = saves.length
      ? saves.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')
      : '<option value="">该版本暂无存档</option>';
  } catch {
    select.innerHTML = '<option value="">读取存档失败</option>';
  }
}

/* ---------------- 前置依赖 / 光影加载器引导 ---------------- */

/** 当前安装目标版本的 MC 版本与加载器 */
function depTargetContext(targetVersionId) {
  const info = state.versions.find((v) => v.id === targetVersionId);
  return {
    gameVersion: info ? info.gameVersion || '' : '',
    loader: info && ['fabric', 'forge', 'neoforge', 'quilt'].includes(info.loader) ? info.loader : '',
  };
}

function depLoaderText(loaders) {
  return (loaders || []).map((l) => window.XueCraftZh.loaderName(l)).join(' / ') || '未标注';
}

/** 递归渲染前置节点：必需标红、可选灰色、已安装绿色 */
function renderDepNodes(nodes, level = 0) {
  return nodes
    .map((node) => {
      const classes = ['dep-item', node.required ? 'required' : 'optional', node.installed ? 'installed' : ''];
      const badge = node.installed
        ? '<span class="dep-badge ok">已安装</span>'
        : node.required
          ? '<span class="dep-badge danger">必需</span>'
          : '<span class="dep-badge muted-badge">可选</span>';
      const children = node.children && node.children.length ? renderDepNodes(node.children, level + 1) : '';
      const zh = window.XueCraftZh.knownFor(node.slug, node.title, node.projectType || 'mod');
      const title = zh ? zh.zh : node.title;
      const enTitle = zh && zh.zh !== node.title ? `<span class="resource-en">${esc(node.title)}</span>` : '';
      const action = node.installed
        ? ''
        : node.versionId
          ? `<button class="ghost-btn slim" data-dep-project="${esc(node.projectId)}" data-dep-version="${esc(node.versionId)}">在启动器安装</button>`
          : '<span class="dep-meta">无兼容版本</span>';
      return `
      <div class="${classes.filter(Boolean).join(' ')}" style="margin-left:${Math.min(level, 5) * 18}px">
        <div class="dep-icon">${node.icon ? `<img src="${esc(node.icon)}" alt="" loading="lazy" />` : '✦'}</div>
        <div class="dep-main">
          <div class="dep-title"><strong>${esc(title)}</strong>${enTitle}${badge}</div>
          <span class="dep-meta">${esc(node.versionNumber || '未找到兼容版本')} · ${esc(depLoaderText(node.loaders))}</span>
        </div>
        ${action}
      </div>${children}`;
    })
    .join('');
}

/** 前置依赖弹窗内直接安装，不跳转浏览器 */
function bindDependencyInstalls(query, refresh) {
  $$('#modalRoot [data-dep-project]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '安装中…';
      try {
        await api.modrinth.install({
          projectId: btn.dataset.depProject,
          versionId: btn.dataset.depVersion,
          contentType: 'mod',
          targetVersionId: query.targetVersionId,
          loader: query.loader || '',
          installDependencies: true,
        });
        toast('前置 Mod 已安装', 'success', 2400);
        await refresh();
      } catch (err) {
        toast(`前置安装失败：${friendlyError(err)}`, 'error', 6000);
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });
  });
}

/** 依赖接口不可用时的降级弹窗：提示自行注意前置，不阻塞安装 */
function showDependencyFailure(message, sourceName = 'Modrinth') {
  return new Promise((resolve) => {
    openModal(`
      <div class="modal">
        <div class="modal-head">
          <div style="flex:1"><h3>无法读取依赖信息</h3><p>${esc(message || `${sourceName} 接口暂时不可用`)}</p></div>
        </div>
        <div class="dep-warning">请自行注意前置 Mod：缺少前置可能导致游戏崩溃或无法启动。现在仍可继续安装目标资源。</div>
        <div class="modal-actions">
          <button class="ghost-btn" id="depCancel">取消</button>
          <button class="primary-btn" id="depContinue">仍然安装</button>
        </div>
      </div>`);
    $('#depCancel').addEventListener('click', () => {
      closeModal();
      resolve({ proceed: false, installDependencies: true });
    });
    $('#depContinue').addEventListener('click', () => {
      closeModal();
      resolve({ proceed: true, installDependencies: true });
    });
  });
}

/** Mod 前置依赖弹窗：必需 / 可选分组、递归展示、已安装标记、跳转下载页 */
function showModDependencyGate(payload, data, query) {
  return new Promise((resolve) => {
    let latest = data;
    const finish = (result) => {
      closeModal();
      resolve(result);
    };

    /** 跳过前置前的二次风险确认 */
    const confirmSkip = () => {
      openModal(`
        <div class="modal">
          <div class="modal-head"><div style="flex:1"><h3>确定跳过前置？</h3></div></div>
          <div class="dep-warning">缺少必需前置时，游戏可能直接崩溃、无法进入世界或出现方块 / 物品丢失。确认只安装目标 Mod 吗？</div>
          <div class="modal-actions">
            <button class="ghost-btn" id="skipBack">返回</button>
            <button class="ghost-btn danger" id="skipConfirm">仍然跳过</button>
          </div>
        </div>`);
      $('#skipBack').addEventListener('click', () => render());
      $('#skipConfirm').addEventListener('click', () =>
        finish({ proceed: true, installDependencies: false })
      );
    };

    const render = () => {
      const d = latest;
      const required = d.required || [];
      const optional = d.optional || [];
      const missing = d.missingRequired || 0;
      const noDeps = !required.length && !optional.length;
      const zh = window.XueCraftZh.knownFor(d.project.slug, d.project.title, d.project.type || 'mod');
      const projectTitle = zh ? zh.zh : d.project.title;
      const banner = noDeps
        ? '<div class="dep-ok">未发现前置依赖，可以直接安装。</div>'
        : missing > 0
          ? `<div class="dep-warning">缺少 ${missing} 个必需前置，不安装会导致游戏崩溃或无法启动。可直接在下方点击「在启动器安装」，或继续安装时自动补齐。</div>`
          : required.length
            ? '<div class="dep-ok">必需前置已全部安装，可以继续。</div>'
            : '<div class="dep-ok">没有必需前置，以下为可选前置，可按需安装。</div>';

      openModal(`
        <div class="modal">
          <div class="modal-head">
            <div class="resource-icon">${d.project.icon ? `<img src="${esc(d.project.icon)}" alt="" loading="lazy" />` : '✦'}</div>
            <div style="flex:1">
              <h3>${esc(projectTitle)} · 前置依赖</h3>
              <p>安装目标：Minecraft ${esc(d.mcVersion || '未指定')} · ${esc(d.loaderName || '原版')}</p>
            </div>
            <button class="icon-btn" id="depClose">×</button>
          </div>
          ${banner}
          ${
            required.length
              ? `<div class="modal-section">
                   <h4>必需前置（${required.length}）<button class="ghost-btn slim dep-refresh" id="depRefresh">重新检测已安装</button></h4>
                   <div class="dep-list">${renderDepNodes(required)}</div>
                 </div>`
              : ''
          }
          ${
            optional.length
              ? `<div class="modal-section">
                   <h4>可选前置（${optional.length}，不装也能运行）</h4>
                   <div class="dep-list">${renderDepNodes(optional)}</div>
                 </div>`
              : ''
          }
          ${d.incompatibleCount ? `<div class="hint">另有 ${d.incompatibleCount} 个前置与当前游戏版本 / 加载器不兼容，已隐藏。</div>` : ''}
          <div class="hint" style="margin-top:10px">安装完前置后会自动重新检测；全部就绪后再继续安装目标 Mod。</div>
          <div class="modal-actions">
            <button class="ghost-btn" id="depCancel">取消</button>
            <button class="ghost-btn danger" id="depSkip">跳过前置，仅安装目标 Mod</button>
            <button class="primary-btn" id="depContinue">${
              missing > 0 ? `继续安装（自动补齐 ${missing} 个必需前置）` : '继续安装目标 Mod'
            }</button>
          </div>
        </div>`);

      const reload = async () => {
        const fresh = await api.modrinth.dependencies(query).catch(() => null);
        if (fresh && fresh.ok) {
          latest = fresh;
          render();
        } else {
          toast('无法重新读取依赖信息，请自行确认前置是否已安装', 'error', 5000);
        }
      };
      bindDependencyInstalls(query, reload);
      $('#depClose').addEventListener('click', () => finish({ proceed: false }));
      $('#depCancel').addEventListener('click', () => finish({ proceed: false }));
      $('#depContinue').addEventListener('click', () => finish({ proceed: true, installDependencies: true }));
      $('#depSkip').addEventListener('click', confirmSkip);

      const refresh = $('#depRefresh');
      if (refresh) {
        refresh.addEventListener('click', async () => {
          refresh.disabled = true;
          refresh.textContent = '检测中…';
          await reload();
          refresh.disabled = false;
          refresh.textContent = '重新检测已安装';
        });
      }
    };

    render();
  });
}

/** 光影加载器弹窗：识别 Iris / Oculus / OptiFine 等，可直接在启动器内安装 */
function showShaderGate(data, query, bridge = {}) {
  // 默认走 Modrinth；CurseForge 传入自己的依赖刷新与安装函数，保持两套来源完全独立
  const fetchDeps = bridge.reload || (() => api.modrinth.dependencies(query));
  const runInstall = bridge.install || ((payload) => api.modrinth.install(payload));
  return new Promise((resolve) => {
    let latest = data;
    // OptiFine 安装后会注册成独立版本，光影必须装进该版本的 shaderpacks
    let installedOptiFineId = '';

    const render = () => {
      const all = latest.shaderLoaders || [];
      const loaders = all.filter((item) => item.role === 'loader');
      const renderers = all.filter((item) => item.role !== 'loader');
      const known = loaders.length > 0;
      const supported = loaders.filter((item) => item.supported);
      const primary =
        supported.find((item) => !item.installed && item.installable) ||
        supported.find((item) => !item.installed) ||
        supported[0] ||
        loaders[0] ||
        null;
      const mismatch = known && !supported.length;
      const manualOnly =
        known && supported.length > 0 && !supported.some((item) => item.installable || item.installed);
      const zh = latest.project ? window.XueCraftZh.knownFor(latest.project.slug, latest.project.title, 'shader') : null;
      const projectTitle = zh ? zh.zh : latest.project.title;

      const itemHtml = (item) => {
        const compat = item.supported
          ? '<span class="dep-badge ok">兼容当前版本</span>'
          : '<span class="dep-badge danger">与当前版本不匹配</span>';
        const installed = item.installed
          ? '<span class="dep-badge ok">已安装</span>'
          : '<span class="dep-badge muted-badge">未安装</span>';
        const versions = (item.gameVersions || []).slice(0, 8).join(', ');
        const action = item.installed
          ? ''
          : item.installable
            ? `<button class="ghost-btn slim" data-shader-install="${esc(item.key)}">在启动器安装</button>`
            : `<span class="dep-meta">${item.error ? esc(item.error) : item.supported ? '需手动安装' : '当前版本不匹配'}</span>`;
        return `
        <div class="dep-item ${item.supported ? '' : 'required'}">
          <div class="dep-icon">${item.icon ? `<img src="${esc(item.icon)}" alt="" loading="lazy" />` : '✦'}</div>
          <div class="dep-main">
            <div class="dep-title"><strong>${esc(item.name)}</strong>${compat}${installed}</div>
            <span class="dep-meta">渲染引擎：${esc(item.engineNames.join(' / ') || '未知')}${
              versions ? ` · 兼容版本：${esc(versions)}` : ''
            }</span>
          </div>
          ${action}
        </div>`;
      };

      openModal(`
      <div class="modal">
        <div class="modal-head">
          <div class="resource-icon">${latest.project.icon ? `<img src="${esc(latest.project.icon)}" alt="" loading="lazy" />` : '✦'}</div>
          <div style="flex:1">
            <h3>${esc(projectTitle)} · 光影加载器</h3>
            <p>该光影需要先安装对应光影加载器，否则游戏中无法启用光影。</p>
          </div>
          <button class="icon-btn" id="shClose">×</button>
        </div>
        ${
          mismatch
            ? `<div class="dep-warning">当前版本使用 ${esc(latest.loaderName)}，与该光影要求的加载器不匹配。请改用上表标注「兼容当前版本」的加载器，或切换到对应渲染引擎的游戏版本后再安装。</div>`
            : ''
        }
        ${
          manualOnly
            ? `<div class="dep-warning">当前版本（${esc(latest.mcVersion || '')}）没有可在启动器内自动安装的光影加载器，请先手动安装上表标注「兼容当前版本」的加载器，再继续安装光影。</div>`
            : ''
        }
        ${
          known
            ? `<div class="modal-section"><h4>所需光影加载器</h4><div class="dep-list">${loaders
                .map(itemHtml)
                .join('')}</div></div>`
            : '<div class="dep-warning">未能识别该光影要求的加载器。请自行确认已安装 Iris Shaders（Fabric / NeoForge）或 Oculus（Forge / NeoForge）。</div>'
        }
        ${
          renderers.length
            ? `<div class="modal-section"><h4>配套渲染优化（可选）</h4><div class="dep-list">${renderers
                .map(itemHtml)
                .join('')}</div></div>`
            : ''
        }
        <div class="hint">可直接在启动器内安装兼容的光影加载器，无需打开浏览器；光影文件会放入当前版本的 shaderpacks 文件夹。</div>
        <div class="modal-actions">
          <button class="ghost-btn" id="shCancel">取消</button>
          ${
            primary && !primary.installed && primary.installable
              ? `<button class="ghost-btn" id="shInstall">在启动器安装 ${esc(primary.name)}</button>`
              : ''
          }
          <button class="primary-btn" id="shContinue">${
            supported.some((item) => item.installed) ? '继续安装光影' : '我已安装，继续安装光影'
          }</button>
        </div>
      </div>`);

      const finish = (result) => {
        closeModal();
        resolve(result);
      };

      const reload = async () => {
        const fresh = await fetchDeps().catch(() => null);
        if (fresh && fresh.ok && fresh.kind === 'shader') {
          latest = fresh;
          const optifine = (latest.shaderLoaders || []).find(
            (item) => item.key === 'optifine' && item.installedVersionId
          );
          if (optifine) installedOptiFineId = optifine.installedVersionId;
          render();
        } else {
          toast('无法重新读取光影加载器信息，请稍后重试', 'error', 5000);
        }
      };

      const installLoader = async (item, button) => {
        if (!item || !item.installable || (button && button.disabled)) return;
        const oldText = button ? button.textContent : '';
        if (button) {
          button.disabled = true;
          button.textContent = '安装中…';
        }
        try {
          if (item.key === 'optifine') {
            const mcVersion = latest.mcVersion || query.gameVersion;
            const result = await api.optifine.install({ mc: mcVersion });
            installedOptiFineId = result.id;
            toast(`OptiFine ${result.selfVersion} 已安装并注册为版本 ${result.id}`, 'success', 6000);
          } else {
            await runInstall({
              projectId: item.projectId,
              versionId: item.versionId,
              contentType: 'mod',
              targetVersionId: query.targetVersionId,
              loader: query.loader || '',
              installDependencies: true,
            });
            toast(`${item.name} 已安装`, 'success', 2600);
          }
          await reload();
        } catch (err) {
          toast(`光影加载器安装失败：${friendlyError(err)}`, 'error', 6000);
          if (button) {
            button.disabled = false;
            button.textContent = oldText;
          }
        }
      };

      $$('#modalRoot [data-shader-install]').forEach((button) => {
        button.addEventListener('click', () => {
          const item = all.find((entry) => entry.key === button.dataset.shaderInstall);
          installLoader(item, button);
        });
      });
      $('#shClose').addEventListener('click', () => finish({ proceed: false }));
      $('#shCancel').addEventListener('click', () => finish({ proceed: false }));
      $('#shContinue').addEventListener('click', () => {
        // 如果本次弹窗内刚安装 OptiFine，后续光影安装目标切换到新注册的版本
        const target =
          installedOptiFineId ||
          (supported.find((item) => item.key === 'optifine' && item.installedVersionId) || {}).installedVersionId ||
          '';
        finish({ proceed: true, installDependencies: true, targetVersionId: target || undefined });
      });
      const installBtn = $('#shInstall');
      if (installBtn && primary) {
        installBtn.addEventListener('click', () => installLoader(primary, installBtn));
      }
    };

    render();
  });
}

/**
 * CurseForge 前置依赖弹窗（独立于 Modrinth）
 *
 * 与原有自动补齐不同：CurseForge 前置只提供「打开 CurseForge 页面」引导，
 * 不在后台静默批量下载；用户可勾选「我已经安装前置，跳过依赖检查」，勾选后继续会再次确认风险。
 */
function showCurseForgeDependencyGate(payload, data, query) {
  return new Promise((resolve) => {
    let latest = data;
    const finish = (result) => {
      closeModal();
      resolve(result);
    };

    const nodeHtml = (node, depth = 0) => {
      const zh = window.XueCraftZh.knownFor(node.slug, node.title, node.projectType || 'mod');
      const title = zh ? zh.zh : node.title;
      const badge = node.installed
        ? '<span class="dep-badge ok">已安装</span>'
        : node.lookupError
          ? '<span class="dep-badge danger">查询失败</span>'
          : node.missing
            ? '<span class="dep-badge danger">信息缺失</span>'
            : '<span class="dep-badge muted-badge">未安装</span>';
      const meta = node.lookupError
        ? `依赖信息查询失败：${node.lookupError}，可稍后重试或手动核对`
        : node.missing
          ? 'CurseForge 未返回该项目信息，可能已下架或接口受限，请自行核对'
          : `${node.fileName || node.versionNumber || '未找到兼容文件'}${
              node.downloadAvailable === false ? ' · 文件未开放第三方下载' : ''
            }`;
      // 信息缺失 / 查询失败的前置也给出 CurseForge 搜索页，方便用户自行核对，但不自动下载
      const openUrl =
        node.url ||
        (node.missing || node.lookupError
          ? `https://www.curseforge.com/minecraft/search?search=${encodeURIComponent(
              node.fileName || node.title || node.projectId
            )}`
          : '');
      const open = openUrl
        ? `<button class="ghost-btn slim" data-cf-open="${esc(openUrl)}">打开 CurseForge</button>`
        : '';
      const children = (node.children || []).map((child) => nodeHtml(child, depth + 1)).join('');
      return `
        <div class="dep-item ${node.required && !node.installed ? 'required' : ''}" style="${depth ? 'margin-left:18px' : ''}">
          <div class="dep-icon">${node.icon ? `<img src="${esc(node.icon)}" alt="" loading="lazy" />` : '✦'}</div>
          <div class="dep-main">
            <div class="dep-title"><strong>${esc(title)}</strong>${badge}</div>
            <span class="dep-meta">${esc(meta)}</span>
            ${children ? `<div class="dep-children">${children}</div>` : ''}
          </div>
          ${open}
        </div>`;
    };

    const render = () => {
      const d = latest;
      const required = d.required || [];
      const optional = d.optional || [];
      const tools = d.tools || [];
      const embedded = d.embedded || [];
      const failed = required.filter((node) => node.lookupError && !node.installed);
      const missing = required.filter((node) => node.missing && !node.installed);
      const notInstalled = required.filter(
        (node) => !node.installed && !node.missing && !node.lookupError
      );
      const noDeps = !required.length && !optional.length && !tools.length && !embedded.length;
      const zh = window.XueCraftZh.knownFor(d.project.slug, d.project.title, d.project.type || 'mod');
      const projectTitle = zh ? zh.zh : d.project.title;

      const banner = noDeps
        ? '<div class="dep-ok">未发现前置依赖，可以直接安装。</div>'
        : failed.length
          ? `<div class="dep-warning">有 ${failed.length} 个必需前置查询失败（网络或镜像线路异常），暂时无法确认是否需要安装，例如：${esc(
              failed[0].lookupError
            )}。可稍后重试或手动核对，不阻断下载。${
              missing.length ? `另有 ${missing.length} 个前置信息缺失。` : ''
            }</div>`
          : missing.length
            ? `<div class="dep-warning">有 ${missing.length} 个必需前置无法从 CurseForge 读取到信息（可能已下架或被隐藏）。这不会阻止下载，但请自行确认前置是否齐全，缺少必需前置会导致游戏崩溃。</div>`
            : notInstalled.length
              ? `<div class="dep-warning">缺少 ${notInstalled.length} 个必需前置（Required）。缺少必需前置会导致游戏崩溃或无法进入世界，请先到 CurseForge 页面安装。</div>`
              : required.length
                ? '<div class="dep-ok">必需前置均已安装，可以继续。</div>'
                : '<div class="dep-ok">没有必需前置，以下为可选 / 工具依赖。</div>';

      openModal(`
        <div class="modal">
          <div class="modal-head">
            <div class="resource-icon">${d.project.icon ? `<img src="${esc(d.project.icon)}" alt="" loading="lazy" />` : '✦'}</div>
            <div style="flex:1">
              <h3>${esc(projectTitle)} · 前置依赖</h3>
              <p>CurseForge · Minecraft ${esc(d.mcVersion || '未指定')} · ${esc(d.loaderName || '原版')}</p>
            </div>
            <button class="icon-btn" id="cfDepClose">×</button>
          </div>
          ${banner}
          ${
            required.length
              ? `<div class="modal-section">
                   <h4>必需前置（Required，${required.length}）<button class="ghost-btn slim dep-refresh" id="cfDepRefresh">重新检测已安装</button></h4>
                   <div class="dep-list">${required.map((node) => nodeHtml(node)).join('')}</div>
                 </div>`
              : ''
          }
          ${
            optional.length
              ? `<div class="modal-section"><h4>可选前置（Optional，${optional.length}）</h4><div class="dep-list">${optional
                  .map((node) => nodeHtml(node))
                  .join('')}</div></div>`
              : ''
          }
          ${
            tools.length
              ? `<div class="modal-section"><h4>工具依赖（Tool，${tools.length}）</h4><div class="dep-list">${tools
                  .map((node) => nodeHtml(node))
                  .join('')}</div></div>`
              : ''
          }
          ${
            embedded.length
              ? `<div class="modal-section"><h4>嵌入式依赖（Embedded，已随本体内置）</h4><div class="hint">${esc(
                  embedded.map((node) => node.title).join('、')
                )}</div></div>`
              : ''
          }
          ${d.incompatibleCount ? `<div class="hint">另有 ${d.incompatibleCount} 个前置与当前游戏版本 / 加载器不兼容，已隐藏。</div>` : ''}
          ${
            (d.warnings || []).length
              ? `<div class="hint">${esc([...new Set(d.warnings)].join('；'))}</div>`
              : ''
          }
          <div class="dep-warning">CurseForge 的前置只跳转 CurseForge 资源页面，不会自动映射到 Modrinth，也不会在后台静默批量下载。</div>
          <label class="cf-skip"><input type="checkbox" id="cfSkipDeps" /> 我已经安装前置，跳过依赖检查</label>
          <div id="cfSkipRisk" class="dep-warning" style="display:none">跳过依赖检查后，启动器不再提示缺失的必需前置；若前置不全，游戏可能崩溃或存档异常，风险由你自行承担。</div>
          <div class="modal-actions">
            <button class="ghost-btn" id="cfDepCancel">取消</button>
            <button class="primary-btn" id="cfDepContinue">继续安装目标 Mod</button>
          </div>
        </div>`);

      const skipBox = $('#cfSkipDeps');
      if (skipBox) {
        skipBox.addEventListener('change', () => {
          const risk = $('#cfSkipRisk');
          if (risk) risk.style.display = skipBox.checked ? '' : 'none';
        });
      }

      $$('#modalRoot [data-cf-open]').forEach((button) => {
        button.addEventListener('click', () => api.openExternal(button.dataset.cfOpen).catch(() => {}));
      });
      $('#cfDepClose').addEventListener('click', () => finish({ proceed: false }));
      $('#cfDepCancel').addEventListener('click', () => finish({ proceed: false }));

      const confirmSkip = () => {
        openModal(`
          <div class="modal">
            <div class="modal-head"><div style="flex:1"><h3>确定跳过前置检查？</h3></div></div>
            <div class="dep-warning">缺少必需前置时，游戏可能直接崩溃、无法进入世界或出现方块 / 物品丢失。确认继续安装目标 Mod 吗？</div>
            <div class="modal-actions">
              <button class="ghost-btn" id="cfSkipBack">返回</button>
              <button class="ghost-btn danger" id="cfSkipConfirm">仍然继续</button>
            </div>
          </div>`);
        $('#cfSkipBack').addEventListener('click', render);
        $('#cfSkipConfirm').addEventListener('click', () =>
          finish({ proceed: true, installDependencies: false })
        );
      };

      $('#cfDepContinue').addEventListener('click', () => {
        const checked = $('#cfSkipDeps') && $('#cfSkipDeps').checked;
        if (checked) confirmSkip();
        else finish({ proceed: true, installDependencies: false });
      });

      const refresh = $('#cfDepRefresh');
      if (refresh) {
        refresh.addEventListener('click', async () => {
          refresh.disabled = true;
          refresh.textContent = '检测中…';
          const fresh = await api.curseforge.dependencies(query).catch(() => null);
          refresh.disabled = false;
          refresh.textContent = '重新检测已安装';
          if (fresh && fresh.ok) {
            latest = fresh;
            render();
          } else {
            toast('无法重新读取依赖信息，请自行确认前置是否已安装', 'error', 5000);
          }
        });
      }
    };

    render();
  });
}

/**
 * 返回 { proceed, installDependencies }：
 *   proceed=false 表示用户取消安装；
 *   installDependencies=false 表示用户明确选择跳过前置。
 */
async function runDependencyGate(payload, type, source = 'modrinth') {
  if (!['mod', 'shader'].includes(type)) return { proceed: true, installDependencies: true };
  const isCf = source === 'curseforge';
  const sourceName = isCf ? 'CurseForge' : 'Modrinth';

  const target = payload.targetVersionId || '';
  const ctx = depTargetContext(target);
  const query = {
    projectId: payload.projectId,
    versionId: payload.versionId,
    contentType: type,
    targetVersionId: target,
    gameVersion: ctx.gameVersion,
    loader: payload.loader || ctx.loader,
  };

  openModal(`
    <div class="modal">
      <div class="modal-head"><div style="flex:1"><h3>正在检查${
        type === 'shader' ? '光影加载器' : '前置依赖'
      }…</h3><p>正在读取 ${sourceName} 依赖信息</p></div></div>
      <div class="hint">多层依赖会逐层解析，可能需要几秒钟，请稍候。</div>
    </div>`);

  let data;
  try {
    data = isCf ? await api.curseforge.dependencies(query) : await api.modrinth.dependencies(query);
  } catch (err) {
    data = { ok: false, message: friendlyError(err) };
  }

  if (!data || data.ok === false) return showDependencyFailure(data && data.message, sourceName);

  // 本地已装齐必需前置 / 已装好光影加载器时不再重复弹窗
  if (type === 'mod' && data.kind === 'mod') {
    const required = data.required || [];
    if (!required.length && !(data.optional || []).length) return { proceed: true, installDependencies: true };
    if (required.length && data.allRequiredInstalled) {
      toast(`必需前置已全部安装（${required.length} 个），继续安装`, 'info');
      return { proceed: true, installDependencies: true };
    }
  }
  if (type === 'shader' && data.kind === 'shader') {
    const supported = (data.shaderLoaders || []).filter((l) => l.role === 'loader' && l.supported);
    const installedLoader = supported.find((l) => l.installed);
    if (installedLoader) {
      toast('光影加载器已安装，继续安装光影', 'info');
      // OptiFine 是独立版本：光影需要装进 OptiFine 版本自己的 shaderpacks
      return {
        proceed: true,
        installDependencies: true,
        targetVersionId: installedLoader.installedVersionId || undefined,
      };
    }
  }

  if (type === 'shader') {
    return showShaderGate(
      data,
      query,
      isCf ? { reload: () => api.curseforge.dependencies(query), install: (p) => api.curseforge.install(p) } : {}
    );
  }
  return isCf ? showCurseForgeDependencyGate(payload, data, query) : showModDependencyGate(payload, data, query);
}

async function installFromModal() {
  const { project, versions, selectedVersionId } = state.modal;
  if (!project) return;
  const source = state.modal.source === 'curseforge' ? 'curseforge' : 'modrinth';
  const version = versions.find((v) => v.id === selectedVersionId) || versions[0];
  if (!version) return;
  const type = state.modrinth.type;
  const payload = { projectId: project.id, versionId: version.id, contentType: type };
  if (type !== 'modpack') {
    const target = $('#mdTarget')?.value || state.selectedVersion;
    if (!target) {
      toast('请先安装游戏版本', 'error');
      return;
    }
    payload.targetVersionId = target;
    if (type === 'mod' || type === 'shader') {
      const info = state.versions.find((v) => v.id === target);
      if (type === 'mod' && (!info || info.loader === 'vanilla' || !info.loader)) {
        toast('该版本为原版，安装 Mod 前请先安装 Fabric/Forge/NeoForge', 'error', 5000);
        return;
      }
      // 光影允许在原版上继续：后续会引导安装 OptiFine 等光影加载器
      payload.loader = (info && info.loader) || '';
    }
    if (type === 'datapack') {
      payload.world = $('#mdWorld')?.value || '';
      if (!payload.world) {
        toast('请先选择存档', 'error');
        return;
      }
    }
  }
  // 前置依赖 / 光影加载器引导：先引导装齐前置，再回来安装目标资源
  if (type === 'mod' || type === 'shader') {
    const gate = await runDependencyGate(payload, type, source);
    if (!gate.proceed) {
      // CurseForge 详情按数字 ID 查询；Modrinth 保持原有 slug 跳转
      openProjectModal(source === 'curseforge' ? project.id : project.slug || project.id, source).catch(() => {});
      return;
    }
    // OptiFine 自动安装后会把光影目标切换到新注册的 OptiFine 版本
    if (type === 'shader' && gate.targetVersionId) {
      payload.targetVersionId = gate.targetVersionId;
      payload.loader = 'optifine';
      state.selectedVersion = gate.targetVersionId;
      await api.config.save({ selectedVersion: gate.targetVersionId });
      const targetSelect = $('#mdTarget');
      if (targetSelect) {
        if (![...targetSelect.options].some((option) => option.value === gate.targetVersionId)) {
          targetSelect.add(new Option(gate.targetVersionId, gate.targetVersionId));
        }
        targetSelect.value = gate.targetVersionId;
      }
      toast(`光影将安装到 OptiFine 版本 ${gate.targetVersionId}`, 'info', 4200);
    }
    payload.installDependencies = source === 'curseforge' ? false : gate.installDependencies !== false;
  }

  const installButton = $('#mdInstall');
  if (installButton) installButton.disabled = true;
  if (!beginInstall(type === 'modpack' ? '安装整合包' : '安装资源')) {
    if (installButton) installButton.disabled = false;
    return;
  }
  try {
    const result =
      source === 'curseforge' ? await api.curseforge.install(payload) : await api.modrinth.install(payload);
    // CurseForge 未提供 SHA-1 时明确提示用户自行核对，不假装校验通过
    const hashNote =
      source === 'curseforge' && result && result.hashVerified === false
        ? '（CurseForge 未提供文件哈希，请自行核对文件安全）'
        : '';
    toast(
      `${type === 'modpack' ? '整合包安装完成' : '资源安装完成'}（${source === 'curseforge' ? 'CurseForge' : 'Modrinth'}）${hashNote}`,
      hashNote ? 'info' : 'success'
    );
    if (result && result.isolationEnabled) {
      state.config.isolation = true;
      const isolationInfo = $('#isolationInfo');
      if (isolationInfo) isolationInfo.textContent = '已开启';
      toast('已自动开启版本隔离，资源安装到当前版本目录', 'info', 4200);
    }
    closeModal();
    await refreshVersions();
    if (type === 'modpack' && result && result.versionId) {
      state.selectedVersion = result.versionId;
      await api.config.save({ selectedVersion: result.versionId });
      renderVersions();
    }
  } catch (err) {
    toast(`安装失败：${friendlyError(err)}`, 'error', 7000);
  } finally {
    const btn = $('#mdInstall');
    if (btn) btn.disabled = false;
    setInstalling(false);
    // 改动点：无论成功失败都收起进度卡，避免停在 100%
    hideProgressLater();
  }
}

/* ---------------- 整合包导入 / 更新 ---------------- */
function packFileName(filePath) {
  return String(filePath).split(/[\\/]/).pop() || '整合包.mrpack';
}

function confirmPackImport(filePath) {
  if (!/\.mrpack$/i.test(filePath)) {
    toast('仅支持 Modrinth 整合包文件（.mrpack）', 'error', 5000);
    return;
  }
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return;
  }
  openModal(`
    <div class="modal">
      <div class="modal-head">
        <div style="flex:1"><h3>导入 / 更新整合包</h3><p>${esc(packFileName(filePath))}</p></div>
        <button class="icon-btn" data-close-modal>×</button>
      </div>
      <div class="modal-section">
        <p class="muted" style="font-size:12.5px;line-height:1.8">
          启动器会读取整合包内的 modrinth.index.json，并自动安装所需的 Minecraft 版本、加载器与依赖。<br>
          若已存在同名整合包版本，将原地覆盖更新并清理旧版本文件，<b>无需先删除旧版本</b>；<br>
          存档（saves）、日志与崩溃报告不会被删除。
        </p>
      </div>
      <div class="modal-actions">
        <button class="ghost-btn" data-close-modal>取消</button>
        <button class="primary-btn" id="btnConfirmPack">开始导入</button>
      </div>
    </div>`);
  $('#btnConfirmPack').addEventListener('click', () => installPackFromPath(filePath));
}

async function installPackFromPath(filePath) {
  if (!beginInstall('导入整合包')) return;
  closeModal();
  showProgress({ scope: 'modrinth', title: '整合包', message: '正在读取整合包…', completed: 0, total: 1 });
  try {
    const result = await api.modrinth.installPackFile(filePath);
    toast(result && result.updated ? `整合包已更新：${result.title}` : `整合包已安装：${packFileName(filePath)}`, 'success', 5200);
    await refreshVersions();
    if (result && result.versionId) {
      state.selectedVersion = result.versionId;
      await api.config.save({ selectedVersion: result.versionId });
      renderVersions();
    }
    setStatus('就绪');
  } catch (err) {
    setStatus('导入失败', 'error');
    toast(`整合包导入失败：${friendlyError(err)}`, 'error', 8000);
  } finally {
    setInstalling(false);
    hideProgressLater();
  }
}

async function pickPackFile() {
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return;
  }
  try {
    const filePath = await api.modrinth.pickPackFile();
    if (filePath) confirmPackImport(filePath);
  } catch (err) {
    toast(`选择文件失败：${friendlyError(err)}`, 'error');
  }
}

async function importUpdaterFile() {
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return;
  }
  try {
    const filePath = await api.updater.pickInstaller();
    if (filePath) await applyUpdater(filePath);
  } catch (err) {
    toast(`导入更新包失败：${friendlyError(err)}`, 'error', 7000);
  }
}

async function importUpdatePackage() {
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return;
  }
  try {
    const result = await api.updater.pickUpdatePackage();
    if (!result || !result.ready) return;
    setUpdateStatus(`已导入更新包 v${result.version}，重启后生效。`);
    toast(`更新包 v${result.version} 已导入`, 'success', 4200);
    showInstallUpdateDialog(result);
  } catch (err) {
    toast(`导入更新包失败：${friendlyError(err)}`, 'error', 8000);
  }
}

async function applyUpdater(filePath) {
  try {
    toast('正在校验更新包版本…', 'info', 2500);
    const result = await api.updater.applyInstaller(filePath);
    if (result && result.applying) {
      toast('已开始更新，启动器即将关闭并自动安装新版本', 'success', 7000);
    }
  } catch (err) {
    toast(`更新失败：${friendlyError(err)}`, 'error', 8000);
  }
}

/* ---------------- 启动器在线更新（只下载更新包） ---------------- */
function setUpdateStatus(text) {
  const el = $('#updateStatusText');
  if (el) el.textContent = text;
}

function showUpdateDialog(info) {
  const canDownload = info.packaged && !info.portable;
  const reason = !info.packaged
    ? '开发模式下不会执行在线更新，请在已安装的正式版本中使用。'
    : info.portable
      ? '当前为便携版，无法原地覆盖程序文件，请下载最新便携版。'
      : '';
  openModal(`
    <div class="modal">
      <div class="modal-head">
        <div style="flex:1"><h3>发现新版本 v${esc(info.latest)}</h3><p>当前 v${esc(info.current)} · 更新来源 ${esc(info.sourceName || '更新服务器')}</p></div>
        <button class="icon-btn" data-close-modal>×</button>
      </div>
      <div class="modal-section">
        <p class="muted" style="font-size:12.5px;line-height:1.8">
          更新包约 ${formatBytes(info.size)}，只替换启动器程序文件，不会下载或改动游戏版本、资源与存档。<br>
          账号在 login 文件夹、游戏数据在 minecraft 文件夹，两者全程保留，重启后自动重新加载（位置见「设置 → 数据目录」）。<br>
          更新包优先从 GitHub 下载，超过 5 秒无响应会自动切换到官方网站。
        </p>
        ${info.notes ? `<p class="muted" style="font-size:12px;line-height:1.7;white-space:pre-wrap">${esc(info.notes)}</p>` : ''}
        ${reason ? `<p class="hint">${esc(reason)}</p>` : ''}
      </div>
      <div class="modal-actions">
        <button class="ghost-btn" data-close-modal>稍后</button>
        ${
          canDownload
            ? '<button class="primary-btn" id="btnDownloadUpdate">下载更新包</button>'
            : '<button class="primary-btn" id="btnOpenUpdateSite">打开官网下载</button>'
        }
      </div>
    </div>`);
}

async function checkLauncherUpdate({ silent = false } = {}) {
  if (state.update.checking || state.installing) return null;
  state.update.checking = true;
  setUpdateStatus('正在检测更新…');
  setStatus('检查更新', 'busy');
  try {
    const result = await api.updater.check();
    state.update.info = result;
    if (!result.updateAvailable) {
      const text = `已是最新版本 v${result.current}。`;
      setUpdateStatus(text);
      setStatus('已是最新');
      if (!silent) toast(text, 'success', 3000);
      return result;
    }
    setUpdateStatus(
      `发现新版本 v${result.latest}（当前 v${result.current}），更新包约 ${formatBytes(result.size)}。`
    );
    setStatus('发现新版本');
    showUpdateDialog(result);
    return result;
  } catch (err) {
    const text = `检测更新失败：${friendlyError(err)}`;
    setUpdateStatus(text);
    setStatus(silent ? '就绪' : '检测失败', silent ? '' : 'error');
    if (!silent) toast(text, 'error', 7000);
    return null;
  } finally {
    state.update.checking = false;
  }
}

function showInstallUpdateDialog(info) {
  openModal(`
    <div class="modal">
      <div class="modal-head">
        <div style="flex:1"><h3>更新包已就绪</h3><p>v${esc(info.version)}</p></div>
        <button class="icon-btn" data-close-modal>×</button>
      </div>
      <div class="modal-section">
        <p class="muted" style="font-size:12.5px;line-height:1.8">
          点击「立即重启并更新」后，启动器会关闭，自动替换程序文件并重新打开。<br>
          账号（login 文件夹）与游戏数据（minecraft 文件夹）全程保留，重启后自动重新加载，更新或重装都不会丢失。数据目录位置见「设置 → 数据目录」。
        </p>
      </div>
      <div class="modal-actions">
        <button class="ghost-btn" data-close-modal>稍后重启</button>
        <button class="primary-btn" id="btnInstallUpdate">立即重启并更新</button>
      </div>
    </div>`);
}

async function downloadLauncherUpdate() {
  closeModal();
  if (state.installing) {
    toast('正在下载或安装，请等待当前任务完成', 'error');
    return;
  }
  if (!beginInstall('更新启动器')) return;
  state.update.downloading = true;
  setUpdateStatus('正在连接更新服务器…');
  showProgress({
    scope: 'updater',
    title: '启动器更新',
    phase: 'download',
    message: '正在连接更新服务器…',
    bytesDone: 0,
    bytesTotal: 0,
  });
  try {
    const result = await api.updater.download();
    hideProgressLater(400);
    setUpdateStatus(`更新包 v${result.version} 已下载完成，重启后生效。`);
    setInstalling(false);
    setStatus('就绪');
    showInstallUpdateDialog(result);
  } catch (err) {
    hideProgressLater(400);
    setUpdateStatus(`更新失败：${friendlyError(err)}`);
    toast(`更新失败：${friendlyError(err)}`, 'error', 8000);
    setInstalling(false);
    setStatus('就绪');
  } finally {
    state.update.downloading = false;
  }
}

async function installLauncherUpdate() {
  try {
    await api.updater.install();
    toast('正在重启并安装更新…', 'success', 4000);
  } catch (err) {
    toast(`安装更新失败：${friendlyError(err)}`, 'error', 8000);
  }
}

/* ---------------- 启动 ---------------- */
function appendConsole(line) {
  const box = $('#console1');
  if (box.textContent === '等待启动…') box.textContent = '';
  box.textContent += `${line}\n`;
  const lines = box.textContent.split('\n');
  if (lines.length > 600) box.textContent = lines.slice(-600).join('\n');
  box.scrollTop = box.scrollHeight;
}

async function launchSelected() {
  const id = state.selectedVersion;
  if (!id) {
    toast('请先选择版本', 'error');
    switchView('download');
    return;
  }
  if (state.installing) {
    toast('正在下载或安装，请等待完成后再启动游戏', 'error', 5000);
    return;
  }
  if (!activeAccount()) {
    toast('请先登录微软正版账号', 'error');
    switchView('account');
    return;
  }
  $('#btnLaunch').disabled = true;
  setStatus('准备启动', 'busy');
  $('#console1').textContent = '';
  appendConsole(`[xueCraft] ${new Date().toLocaleTimeString()} 正在准备启动 ${id}…`);
  try {
    const result = await api.game.launch(id);
    state.running = true;
    setStatus('游戏运行中', 'busy');
    appendConsole(`[xueCraft] 已启动，PID ${result.pid}，日志：${result.logFile}`);
    toast('游戏已启动', 'success');
  } catch (err) {
    setStatus('启动失败', 'error');
    appendConsole(`[错误] ${friendlyError(err)}`);
    toast(`启动失败：${friendlyError(err)}`, 'error', 7000);
  } finally {
    $('#btnLaunch').disabled = false;
  }
}

/* ---------------- 设置 ---------------- */
function renderJavaInfo(javaList) {
  if (!javaList || !javaList.length) {
    $('#javaInfo').textContent = '未检测到（将自动下载）';
  } else {
    $('#javaInfo').textContent = `Java ${javaList[0].major}`;
  }
  renderJavaSelect(javaList || []);
}

function renderJavaSelect(javaList) {
  const select = $('#setJavaPath');
  if (!select) return;
  const configured = state.config.javaPath || '';
  const options = ['<option value="">自动检测 / 自动下载</option>'];
  const seen = new Set();
  for (const j of javaList || []) {
    if (seen.has(j.path)) continue;
    seen.add(j.path);
    options.push(`<option value="${esc(j.path)}">Java ${j.major} · ${esc(j.path)}</option>`);
  }
  if (configured && !seen.has(configured)) {
    options.push(`<option value="${esc(configured)}">${esc(configured)}</option>`);
  }
  select.innerHTML = options.join('');
  select.value = configured;
  $('#javaHint').textContent = javaList && javaList.length
    ? `已检测到 ${javaList.length} 个 Java 运行时，启动时会自动选择匹配版本。`
    : '未检测到 Java，启动时将自动下载 Temurin 运行时。';
}

function renderSettingsValues() {
  const c = state.config;
  $('#setGameDir').value = c.gameDir || '';
  $('#setMemoryMin').value = c.memoryMin || 1024;
  $('#setMemoryMax').value = c.memoryMax || 4096;
  $('#setJvmArgs').value = c.jvmArgs || '';
  $('#setGameArgs').value = c.gameArgs || '';
  $('#setConcurrency').value = c.downloadConcurrency || 16;
  $('#setMsClientId').value = c.msClientId || '';
  // CurseForge Key 保存在本地 config.json，输入框用密码样式回填，便于修改或清空
  if ($('#setCfApiKey')) $('#setCfApiKey').value = c.curseforgeApiKey || '';
  $('#setMirror').checked = c.useMirror !== false;
  $('#setIsolation').checked = c.isolation !== false;
  $('#setAutoUpdate').checked = c.autoCheckUpdate !== false;
  $('#aboutRoot').textContent = state.info ? state.info.root : '-';
  $('#rootInfo').textContent = state.info ? state.info.root : '-';
}

function renderSettings() {
  renderSettingsValues();
  if (state.info) renderJavaSelect(state.info.java || []);
}

async function saveSettings() {
  const patch = {
    gameDir: $('#setGameDir').value,
    memoryMin: Number($('#setMemoryMin').value) || 1024,
    memoryMax: Number($('#setMemoryMax').value) || 4096,
    jvmArgs: $('#setJvmArgs').value.trim(),
    gameArgs: $('#setGameArgs').value.trim(),
    downloadConcurrency: Math.min(64, Math.max(1, Number($('#setConcurrency').value) || 16)),
    useMirror: $('#setMirror').checked,
    isolation: $('#setIsolation').checked,
    javaPath: $('#setJavaPath').value,
    msClientId: $('#setMsClientId').value.trim(),
    autoCheckUpdate: $('#setAutoUpdate').checked,
    curseforgeApiKey: $('#setCfApiKey').value.trim(),
  };
  if (patch.memoryMax < patch.memoryMin) {
    toast('最大内存不能小于最小内存', 'error');
    return;
  }
  try {
    state.config = await api.config.save(patch);
    try {
      state.cfStatus = await api.curseforge.status();
    } catch {
      state.cfStatus = {
        configured: Boolean(patch.curseforgeApiKey),
        source: '',
        line: patch.curseforgeApiKey ? 'official' : 'mirror',
      };
    }
    renderSourceStatus();
    renderSettingsValues();
    renderVersions();
    toast('设置已保存', 'success');
  } catch (err) {
    toast(`保存失败：${friendlyError(err)}`, 'error');
  }
}

/** 测试 CurseForge 连接：填了 Key 验证官方线路，留空则验证镜像线路 */
async function testCfApiKey() {
  const btn = $('#btnTestCfKey');
  const statusEl = $('#cfKeyStatus');
  const key = $('#setCfApiKey').value.trim();
  const previousKey = (state.config && state.config.curseforgeApiKey) || '';
  btn.disabled = true;
  statusEl.textContent = '正在测试 CurseForge 连接…';
  try {
    if (key) state.config = await api.config.save({ curseforgeApiKey: key });
    const result = await api.curseforge.test();
    // 仅当明确判定 Key 无效时还原，网络波动导致的测试失败不动用户填写的 Key
    if (key && previousKey !== key && result && result.code === 'unauthorized') {
      state.config = await api.config.save({ curseforgeApiKey: previousKey });
      $('#setCfApiKey').value = previousKey;
    }
    state.cfStatus = await api.curseforge.status().catch(() => state.cfStatus);
    renderSourceStatus();
    if (result && result.ok) {
      const lineName = result.line === 'mirror' ? '社区镜像（MCIM）' : '官方线路';
      statusEl.textContent = `连接成功：${lineName}`;
      toast(`CurseForge ${lineName}可用`, 'success');
    } else {
      statusEl.textContent = (result && result.message) || '测试失败';
      toast(`CurseForge 测试失败：${(result && result.message) || '未知错误'}`, 'error', 6500);
    }
  } catch (err) {
    statusEl.textContent = friendlyError(err);
    toast(`CurseForge 测试失败：${friendlyError(err)}`, 'error', 6500);
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- 样式辅助：弹窗与进度 ---------------- */
function openModal(html) {
  const root = $('#modalRoot');
  root.innerHTML = html;
  root.classList.add('open');
}

function closeModal() {
  const root = $('#modalRoot');
  root.classList.remove('open');
  root.innerHTML = '';
}

function showProgress(p) {
  const card = $('#progressCard');
  card.classList.remove('hidden');
  $('#progressTitle').textContent = p.title || p.scope || '任务';
  $('#progressMsg').textContent = p.message || p.phase || '处理中…';
  const total = Number(p.total || 0);
  const done = Number(p.completed || 0);
  let percent = 0;
  if (total > 0) percent = Math.min(100, Math.round((done / total) * 100));
  else if (p.bytesTotal) percent = Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100));
  $('#progressFill').style.width = `${percent}%`;
  $('#progressPercent').textContent = `${percent}%`;
  $('#progressCount').textContent = total ? `${done} / ${total}` : p.bytesTotal ? `${formatBytes(p.bytesDone || 0)} / ${formatBytes(p.bytesTotal)}` : '';
}

function hideProgressLater(delay = 900) {
  setTimeout(() => $('#progressCard').classList.add('hidden'), delay);
}

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  $$('[data-legal]').forEach((btn) => {
    btn.addEventListener('click', () => window.XueCraftLegal.open(btn.dataset.legal));
  });
  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));

  $('#launchVersionSelect').addEventListener('change', async (e) => {
    state.selectedVersion = e.target.value;
    renderVersions();
    try {
      await api.config.save({ selectedVersion: state.selectedVersion });
    } catch {
      // 保存失败不影响本次使用
    }
  });

  $('#btnLaunch').addEventListener('click', launchSelected);
  $('#btnOpenGameDir').addEventListener('click', () => {
    if (state.selectedVersion) api.game.openFolder(state.selectedVersion);
  });
  // 首页快捷打开当前版本的 Mod / 光影 / 资源包文件夹
  const openContentFolder = (kind) => {
    if (!state.selectedVersion) {
      toast('请先安装并选择一个版本', 'error');
      return;
    }
    api.game.openContentFolder(state.selectedVersion, kind).catch((err) => {
      toast(`打开文件夹失败：${friendlyError(err)}`, 'error');
    });
  };
  $('#btnOpenMods').addEventListener('click', () => openContentFolder('mods'));
  $('#btnOpenShaders').addEventListener('click', () => openContentFolder('shaderpacks'));
  $('#btnOpenResourcePacks').addEventListener('click', () => openContentFolder('resourcepacks'));
  $('#btnVersionOptions').addEventListener('click', () => switchView('versions'));
  $('#btnLoginQuick').addEventListener('click', () => switchView('account'));
  $('#accountMini').addEventListener('click', () => switchView('account'));

  $('#memoryRange').addEventListener('input', (e) => {
    $('#memoryLabel').textContent = `${e.target.value} MB`;
  });
  $('#memoryRange').addEventListener('change', async (e) => {
    try {
      state.config = await api.config.save({ memoryMax: Number(e.target.value) });
    } catch (err) {
      toast(`保存内存设置失败：${friendlyError(err)}`, 'error');
    }
  });

  $('#btnLogs').addEventListener('click', openLatestLog);
  $('#btnOpenLogsInline').addEventListener('click', openLatestLog);
  $('#btnClearConsole').addEventListener('click', () => {
    $('#console1').textContent = '等待启动…';
  });
  $('#btnRefreshAll').addEventListener('click', async () => {
    await refreshVersions();
    await loadManifest(state.manifestType);
    toast('已刷新', 'success', 1600);
  });

  $('#btnRefreshVersions').addEventListener('click', refreshVersions);
  $('#btnImportPack').addEventListener('click', pickPackFile);
  $('#btnImportUpdater').addEventListener('click', importUpdaterFile);
  $('#btnImportUpdatePackage').addEventListener('click', importUpdatePackage);
  $('#btnCheckUpdate').addEventListener('click', () => checkLauncherUpdate());
  $('#btnCheckUpdatePanel').addEventListener('click', () => checkLauncherUpdate());

  // 拖入 .mrpack：直接安装，或原地更新同名整合包；拖入 xueCraft 安装包：覆盖升级
  let dragDepth = 0;
  const hasFileDrag = (event) =>
    Boolean(event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files'));
  window.addEventListener('dragenter', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    $('#dropOverlay').classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#dropOverlay').classList.add('hidden');
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('#dropOverlay').classList.add('hidden');
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    if (files.length > 1) {
      toast('一次只能导入一个整合包', 'error');
      return;
    }
    const file = files[0];
    const filePath = api.getPathForFile(file) || file.path || '';
    if (!filePath) {
      toast('无法读取拖入文件的路径，请改用界面上的导入按钮', 'error', 6000);
      return;
    }
    if (/\.zip$/i.test(file.name) && /xue\s*-?\s*craft/i.test(file.name)) {
      try {
        const result = await api.updater.preparePackage(filePath);
        setUpdateStatus(`已导入更新包 v${result.version}，重启后生效。`);
        toast(`更新包 v${result.version} 已导入`, 'success', 4200);
        showInstallUpdateDialog(result);
      } catch (err) {
        toast(`导入更新包失败：${friendlyError(err)}`, 'error', 8000);
      }
      return;
    }
    if (/\.exe$/i.test(file.name) && /xue\s*-?\s*craft|traecraft/i.test(file.name)) {
      await applyUpdater(filePath);
      return;
    }
    if (!/\.mrpack$/i.test(file.name)) {
      toast('仅支持 Modrinth 整合包（.mrpack）、增量更新包（.zip）或 xue Craft launcher 安装包（.exe）', 'error', 6000);
      return;
    }
    confirmPackImport(filePath);
  });

  $('#versionList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'launch') {
      state.selectedVersion = id;
      await api.config.save({ selectedVersion: id });
      renderVersions();
      switchView('home');
      launchSelected();
    } else if (action === 'repair') {
      if (!beginInstall('校验修复中')) return;
      btn.disabled = true;
      try {
        await api.repairVersion(id);
        toast('修复完成', 'success');
        setStatus('就绪');
      } catch (err) {
        setStatus('修复失败', 'error');
        toast(`修复失败：${friendlyError(err)}`, 'error', 6000);
      } finally {
        btn.disabled = false;
        setInstalling(false);
      }
    } else if (action === 'open') {
      api.versions.openDir(id);
    } else if (action === 'delete') {
      deleteVersionRow(id);
    }
  });

  $('#downloadTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    $$('#downloadTabs button').forEach((b) => b.classList.toggle('active', b === btn));
    state.downloadTab = btn.dataset.tab;
    $$('#view-download .tab-panel').forEach((p) =>
      p.classList.toggle('active', p.id === `tab-${state.downloadTab}`)
    );
    if (state.downloadTab === 'loader') ensureLoaderMcOptions();
  });

  $('#releaseFilter').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-type]');
    if (!btn) return;
    $$('#releaseFilter button').forEach((b) => b.classList.toggle('active', b === btn));
    loadManifest(btn.dataset.type);
  });

  let searchTimer = null;
  $('#versionSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderManifest, 160);
  });
  $('#btnRefreshManifest').addEventListener('click', async () => {
    await loadManifest(state.manifestType);
    toast('版本清单已刷新', 'success', 1600);
  });

  $('#manifestList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-install]');
    if (!btn || btn.disabled) return;
    const id = btn.dataset.install;
    btn.disabled = true;
    btn.textContent = '安装中';
    installVanilla(id);
  });

  $('#loaderMcVersion').addEventListener('change', loadLoaderVersions);
  $('#loaderType').addEventListener('change', loadLoaderVersions);
  $('#btnInstallLoader').addEventListener('click', installLoader);
  $('#loaderMcVersion').addEventListener('focus', ensureLoaderMcOptions, { once: true });

  $('#modrinthTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-type]');
    if (!btn) return;
    $$('#modrinthTabs button').forEach((b) => b.classList.toggle('active', b === btn));
    state.modrinth.type = btn.dataset.type;
    const loaderSelect = $('#modrinthLoader');
    loaderSelect.disabled = !['mod', 'modpack'].includes(state.modrinth.type);
    searchModrinth(true);
  });

  // 资源来源复选框：Modrinth / CurseForge 相互独立，可单选也可同时勾选并行搜索
  const bindSourceCheck = (selector, source) => {
    const box = $(selector);
    if (!box) return;
    box.addEventListener('change', () => {
      state.modrinth.sources[source] = box.checked;
      if (!selectedSources().length) {
        // 至少保留一个来源，避免出现「无来源可搜」的空状态
        box.checked = true;
        state.modrinth.sources[source] = true;
        toast('请至少保留一个资源来源', 'error');
        return;
      }
      if (source === 'curseforge' && box.checked && !state.cfStatus.configured) {
        toast('未配置 CurseForge API Key，将自动使用社区镜像检索；可在「设置」填写 Key 切换官方线路', 'info', 5200);
      }
      searchModrinth(true);
    });
  };
  bindSourceCheck('#sourceModrinth', 'modrinth');
  bindSourceCheck('#sourceCurseforge', 'curseforge');

  $('#btnModrinthSearch').addEventListener('click', () => {
    state.modrinth.query = $('#modrinthSearch').value.trim();
    state.modrinth.gameVersion = $('#modrinthGameVersion').value;
    state.modrinth.loader = $('#modrinthLoader').value;
    state.modrinth.sort = $('#modrinthSort').value;
    searchModrinth(true);
  });
  $('#modrinthSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#btnModrinthSearch').click();
  });
  $('#modrinthGameVersion').addEventListener('change', () => $('#btnModrinthSearch').click());
  $('#modrinthLoader').addEventListener('change', () => $('#btnModrinthSearch').click());
  $('#modrinthSort').addEventListener('change', () => $('#btnModrinthSearch').click());
  $('#btnLoadMore').addEventListener('click', () => searchModrinth(false));

  $('#modrinthResults').addEventListener('click', (e) => {
    const card = e.target.closest('[data-project]');
    if (card) openProjectModal(card.dataset.project, card.dataset.source || 'modrinth');
  });

  // 单个来源失败时只重试失败来源，不影响另一来源已经展示的结果
  $('#modrinthSourceErrors').addEventListener('click', (e) => {
    if (e.target.closest('[data-open-cf-settings]')) {
      switchView('settings');
      const input = $('#setCfApiKey');
      if (input) {
        input.scrollIntoView({ block: 'center', behavior: 'smooth' });
        input.focus();
      }
      return;
    }
    const btn = e.target.closest('[data-retry-source]');
    if (!btn) return;
    const source = btn.dataset.retrySource;
    state.modrinth.offsets[source] = 0;
    state.modrinth.pools[source] = [];
    state.modrinth.errors[source] = '';
    searchModrinth(true);
  });

  $('#modalRoot').addEventListener('click', (e) => {
    if (e.target === $('#modalRoot')) closeModal();
    if (e.target.closest('[data-close-modal]')) closeModal();
    const option = e.target.closest('[data-version-option]');
    if (option) {
      $$('#mdVersions .version-option').forEach((o) => o.classList.remove('selected'));
      option.classList.add('selected');
      state.modal.selectedVersionId = option.dataset.versionOption;
    }
    if (e.target.id === 'mdTarget' && state.modrinth.type === 'datapack') {
      loadWorldOptions(e.target.value);
    }
    if (e.target.id === 'mdInstall') installFromModal();
    if (e.target.id === 'btnDownloadUpdate') downloadLauncherUpdate();
    if (e.target.id === 'btnInstallUpdate') installLauncherUpdate();
    if (e.target.id === 'btnOpenUpdateSite') api.updater.openSite();
  });

  $('#btnLoginBrowser').addEventListener('click', startBrowserLogin);
  $('#btnLoginDevice').addEventListener('click', startDeviceLogin);
  $('#btnCopyCode').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#deviceCode').textContent);
      toast('代码已复制', 'success', 1600);
    } catch {
      toast('复制失败，请手动选择复制', 'error');
    }
  });
  $('#btnOpenLogin').addEventListener('click', () => {
    const url = $('#btnOpenLogin').dataset.url || 'https://microsoft.com/link';
    api.openExternal(url);
  });
  $('#accountList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-account-action]');
    if (!btn) return;
    const { accountAction, uuid } = btn.dataset;
    try {
      const result = accountAction === 'switch' ? await api.auth.setActive(uuid) : await api.auth.logout(uuid);
      state.accounts = result.accounts;
      state.activeId = result.activeId;
      renderAccounts();
      toast(accountAction === 'switch' ? '已切换账号' : '已退出账号', 'success', 1800);
    } catch (err) {
      toast(`操作失败：${friendlyError(err)}`, 'error');
    }
  });

  $('#btnSaveSettings').addEventListener('click', saveSettings);
  $('#btnTestCfKey').addEventListener('click', testCfApiKey);
  $('#btnPickGameDir').addEventListener('click', async () => {
    const dir = await api.config.pickDir();
    if (dir) $('#setGameDir').value = dir;
  });
  $('#btnPickJava').addEventListener('click', async () => {
    const file = await api.config.pickJava();
    if (file) {
      const select = $('#setJavaPath');
      const option = document.createElement('option');
      option.value = file;
      option.textContent = file;
      select.appendChild(option);
      select.value = file;
    }
  });
  $('#btnRescanJava').addEventListener('click', async () => {
    try {
      const list = await api.java.detect();
      renderJavaInfo(list);
      toast(`检测到 ${list.length} 个 Java`, 'success', 1800);
    } catch (err) {
      toast(`检测失败：${friendlyError(err)}`, 'error');
    }
  });

  $('#btnHideProgress').addEventListener('click', () => $('#progressCard').classList.add('hidden'));
}

async function openLatestLog() {
  const id = state.selectedVersion;
  if (id) {
    try {
      const log = await api.logs.latest(id);
      if (log.content) {
        openModal(`
          <div class="modal">
            <div class="modal-head">
              <div style="flex:1"><h3>最近一次启动日志</h3><p>${esc(log.name)}</p></div>
              <button class="icon-btn" data-close-modal>×</button>
            </div>
            <pre class="console" style="height:52vh">${esc(log.content)}</pre>
            <div class="modal-actions"><button class="ghost-btn" data-close-modal>关闭</button></div>
          </div>`);
        return;
      }
    } catch {
      // 日志读取失败时直接打开日志目录
    }
  }
  api.logs.openDir();
}

/* ---------------- 主进程事件 ---------------- */
function subscribeEvents() {
  api.on('progress', (p) => {
    // 更新检测阶段的文案直接显示在设置页，不弹出进度卡
    if (p.scope === 'updater' && p.phase === 'check') {
      if (p.message) {
        setUpdateStatus(p.message);
        setStatus(p.message.replace(/…$/, ''), 'busy');
      }
      return;
    }
    showProgress(p);
    if (p.phase === 'done') {
      hideProgressLater(1100);
      if (p.scope === 'install' || p.scope === 'repair' || p.scope === 'loader' || p.scope === 'modrinth') {
        refreshVersions();
      }
      if (p.scope === 'launch') setStatus('就绪');
    }
  });

  api.on('game:log', (data) => {
    if (data.versionId === state.selectedVersion) appendConsole(data.line);
  });

  api.on('game:exit', (data) => {
    state.running = false;
    setStatus('游戏已退出');
    appendConsole(`[xueCraft] 游戏进程已退出（code=${data.code}），日志：${data.logFile}`);
  });

  api.on('auth:state', (payload) => {
    state.accounts = payload.accounts || [];
    state.activeId = payload.activeId || '';
    renderAccounts();
    $('#btnLoginDevice').disabled = false;
    $('#btnLoginBrowser').disabled = false;
    $('#deviceCodeBox').classList.add('hidden');
    setStatus('已登录');
    const account = activeAccount();
    toast(account ? `欢迎，${account.name}` : '登录成功', 'success');
  });

  api.on('auth:error', (payload) => {
    $('#btnLoginDevice').disabled = false;
    $('#deviceCodeStatus').textContent = payload.message;
    setStatus('登录失败', 'error');
    toast(payload.message, 'error', 6000);
  });

  api.on('auth:status', (payload) => {
    if (payload.message) $('#deviceCodeStatus').textContent = payload.message;
  });
}

window.addEventListener('DOMContentLoaded', init);
