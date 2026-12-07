'use strict';

/* 核心模块自检（不依赖 Electron）：node scripts/selftest.js */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const zlib = require('node:zlib');
const assert = require('node:assert');

const paths = require('../src/main/core/paths');
const rules = require('../src/main/core/rules');
const { listZip, readEntryData, extractZipBuffer } = require('../src/main/core/zip');
const meta = require('../src/main/mc/meta');
const modrinthApi = require('../src/main/modrinth/api');
const fabric = require('../src/main/loaders/fabric');

paths.init(path.join(os.tmpdir(), 'xuecraft-selftest'));

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c;
    }
  }
  let crc = -1;
  for (const byte of buffer) crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff];
  return (crc ^ -1) >>> 0;
}

/** 构造一个 stored（不压缩）ZIP 用于验证解析器 */
function buildStoredZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length + data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    data.copy(local, 30 + nameBuf.length);
    locals.push(local);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

async function main() {
  const results = [];
  const check = async (name, fn) => {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
      console.log(`PASS  ${name} (${Date.now() - started}ms)`);
    } catch (err) {
      results.push({ name, ok: false, error: err.message });
      console.log(`FAIL  ${name}: ${err.message}`);
    }
  };

  await check('组合安装兼容性、失败回滚和重复安装保护', async () => {
    const setup = require('../src/main/loaders/setup');
    const optifine = require('../src/main/loaders/optifine');
    const installer = require('../src/main/mc/installer');
    const augment = require('../src/main/loaders/augment');
    const originals = { list: optifine.listVersions, versions: modrinthApi.getVersions, install: installer.installVersion, loader: augment.applyLoader };
    const id = 'setup-selftest-version';
    const jsonFile = meta.versionJsonPath(id);
    const modsDir = path.join(paths.dirs.version(id), 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    const existing = path.join(modsDir, 'user.jar');
    fs.writeFileSync(existing, 'user');
    try {
      assert.deepEqual(setup.normalize('1.20.1'), { mc: '1.20.1', loader: 'vanilla', loaderVersion: '' });
      optifine.listVersions = async () => [{ type: 'HD_U', patch: 'I6', forge: '47.1.0' }, { type: 'HD_U', patch: 'I5', forge: '' }];
      const choices = await setup.setupOptions({ mc: '1.20.1', loader: 'forge', loaderVersion: '1.20.1-47.1.0' });
      assert.deepEqual(choices.shaders.map((item) => item.value), ['optifine:HD_U|I6']);
      assert.equal((await setup.setupOptions({ mc: '1.20.1', loader: 'forge', loaderVersion: '47.2.0' })).shaders.length, 0);
      modrinthApi.getVersions = async () => [{ id: 'ok', game_versions: ['1.21.1'], loaders: ['neoforge'], files: [{ filename: 'iris.jar' }] }, { id: 'bad', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{}] }];
      assert.deepEqual((await setup.setupOptions({ mc: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.1' })).shaders.map((item) => item.value), ['iris:ok']);
      installer.installVersion = async (_id, { report }) => { await paths.writeJson(jsonFile, { id }); report({ phase: 'done' }); return { failedCount: 1 }; };
      const events = [];
      await assert.rejects(setup.install(id, { report: (event) => events.push(event) }), /依赖下载失败/);
      assert.equal(fs.existsSync(jsonFile), false);
      assert.equal(events.filter((event) => event.phase === 'done').length, 1);
      installer.installVersion = async () => { await paths.writeJson(jsonFile, { id }); return { failedCount: 0 }; };
      augment.applyLoader = async () => { fs.writeFileSync(path.join(modsDir, 'iris-new.jar'), 'new'); throw new Error('loader failure'); };
      await assert.rejects(setup.install({ mc: id, loader: 'fabric', loaderVersion: '0.16.0' }), /loader failure/);
      assert.equal(fs.existsSync(path.join(modsDir, 'iris-new.jar')), false);
      assert.equal(fs.readFileSync(existing, 'utf8'), 'user');
      await setup.install(id);
      await assert.rejects(setup.install(id), /已存在/);
      await paths.writeJson(jsonFile, { id, libraries: [{ name: 'net.fabricmc:fabric-loader:0.16.0' }] });
      const getVersion = modrinthApi.getVersion;
      const getProject = modrinthApi.getProject;
      try {
        modrinthApi.getProject = async () => ({ slug: 'iris', title: 'Iris' });
        modrinthApi.getVersion = async (versionId) => {
          if (versionId === 'broken-dependency') throw new Error('dependency unavailable');
          return { id: 'iris-test', game_versions: [id], loaders: ['fabric'], files: [{ filename: 'iris-test.jar' }], dependencies: [{ dependency_type: 'required', project_id: 'dependency', version_id: 'broken-dependency' }] };
        };
        await assert.rejects(require('../src/main/modrinth/installer').installContent({ projectId: 'iris', versionId: 'iris-test', targetVersionId: id, strictDependencies: true }), /前置依赖安装失败/);
        assert.equal(fs.existsSync(path.join(modsDir, 'iris-test.jar')), false);
      } finally {
        modrinthApi.getVersion = getVersion;
        modrinthApi.getProject = getProject;
      }
      fs.writeFileSync(path.join(modsDir, 'iris-1.0.jar'), 'iris');
      assert.equal((await setup.shaderOptions(id)).shaders.length, 0);
    } finally {
      optifine.listVersions = originals.list;
      modrinthApi.getVersions = originals.versions;
      installer.installVersion = originals.install;
      augment.applyLoader = originals.loader;
      fs.rmSync(paths.dirs.version(id), { recursive: true, force: true });
    }
  });

  await check('配置初始化', async () => {
    const cfg = paths.saveConfig({ memoryMax: 6144 });
    assert.equal(cfg.memoryMax, 6144);
    assert.ok(paths.gameDir('1.20.1').includes('1.20.1'));
  });

  await check('Maven 路径解析', async () => {
    assert.equal(
      rules.mavenToPath('net.fabricmc:fabric-loader:0.16.9'),
      'net/fabricmc/fabric-loader/0.16.9/fabric-loader-0.16.9.jar'
    );
    assert.equal(
      rules.mavenToPath('org.lwjgl:lwjgl:3.3.1:natives-windows'),
      'org/lwjgl/lwjgl/3.3.1/lwjgl-3.3.1-natives-windows.jar'
    );
  });

  await check('系统规则计算', async () => {
    const sys = rules.currentOs();
    assert.equal(rules.evaluateRules([{ action: 'allow' }]), true);
    assert.equal(rules.evaluateRules([{ action: 'allow', os: { name: 'osx' } }]), false);
    assert.equal(
      rules.evaluateRules([{ action: 'disallow', os: { name: 'osx' } }, { action: 'allow' }]),
      true
    );
    assert.equal(
      rules.evaluateRules([{ action: 'allow', os: { name: 'windows' } }], {}, sys),
      sys.name === 'windows'
    );
  });

  await check('ZIP 解析与解压', async () => {
    const zip = buildStoredZip({ 'mods/demo.txt': 'hello minecraft', 'overrides/config/a.json': '{"a":1}' });
    const entries = listZip(zip);
    assert.equal(entries.length, 2);
    assert.equal(readEntryData(zip, entries[0]).toString(), 'hello minecraft');
    const dir = path.join(paths.root(), 'zip-test');
    await extractZipBuffer(zip, dir);
    assert.equal(fs.readFileSync(path.join(dir, 'mods', 'demo.txt'), 'utf8'), 'hello minecraft');
  });

  await check('账号读取失败时保留原文件', async () => {
    const auth = require('../src/main/auth/microsoft');
    const previousRoot = paths.root();
    const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xuecraft-accounts-'));
    paths.init(testRoot);
    const file = path.join(paths.loginRoot(), 'accounts.json');
    try {
      assert.deepEqual(await auth.listAccounts(), { accounts: [], activeId: '' });
      const store = { accounts: [{ uuid: 'test-id', name: 'Test' }], activeId: 'test-id' };
      const valid = JSON.stringify({ vault: Buffer.from(JSON.stringify(store)).toString('base64') });
      fs.writeFileSync(file, valid);
      assert.equal((await auth.listAccounts()).accounts[0].name, 'Test');
      await auth.removeAccount('test-id');
      assert.equal((await auth.listAccounts()).accounts.length, 0);
      for (const damaged of ['{', 'null', '{}', JSON.stringify({ vault: 'invalid' }),
        JSON.stringify({ vault: Buffer.from(JSON.stringify({ accounts: {}, activeId: '' })).toString('base64') })]) {
        fs.writeFileSync(file, damaged);
        await assert.rejects(auth.listAccounts(), /账号文件损坏或无法解密/);
        await assert.rejects(auth.removeAccount('test-id'), /账号文件损坏或无法解密/);
        assert.equal(fs.readFileSync(file, 'utf8'), damaged);
      }
      fs.writeFileSync(file, valid);
      auth.setVault({ decrypt: () => { throw new Error('模拟解密失败'); } });
      await assert.rejects(auth.removeAccount('test-id'), /账号文件损坏或无法解密/);
      assert.equal(fs.readFileSync(file, 'utf8'), valid);
    } finally {
      auth.setVault({ decrypt: (text) => Buffer.from(text, 'base64').toString('utf8') });
      paths.init(previousRoot);
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
  });

  await check('OptiFine 检测遵循游戏目录隔离设置', async () => {
    const optifine = require('../src/main/loaders/optifine');
    const previousRoot = paths.root();
    const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xuecraft-optifine-'));
    paths.init(testRoot);
    try {
      const id = 'test-forge';
      await paths.writeJson(path.join(paths.dirs.version(id), `${id}.json`), { id, inheritsFrom: '1.20.1' });
      const sharedMods = paths.ensureDirSync(path.join(paths.gameDir(), 'mods'));
      fs.writeFileSync(path.join(sharedMods, 'OptiFine_test.jar'), 'test');
      paths.saveConfig({ isolation: false });
      assert.equal((await optifine.findInstalled('1.20.1', id)).length, 1);
      paths.saveConfig({ isolation: true });
      assert.equal((await optifine.findInstalled('1.20.1', id)).length, 0);
      const isolatedMods = paths.ensureDirSync(path.join(paths.gameDir(id), 'mods'));
      fs.writeFileSync(path.join(isolatedMods, 'preview_OptiFine_test.jar'), 'test');
      assert.equal((await optifine.findInstalled('1.20.1', id)).length, 1);
    } finally {
      paths.init(previousRoot);
      fs.rmSync(testRoot, { recursive: true, force: true });
    }
  });

  let releaseCount = 0;
  await check('Mojang 版本清单', async () => {
    const versions = await meta.listVersions({ type: 'release' });
    releaseCount = versions.length;
    assert.ok(versions.length > 100, `版本数量异常: ${versions.length}`);
    assert.ok(versions.some((v) => v.id === '1.20.1'));
  });

  await check('Fabric 加载器列表', async () => {
    const list = await fabric.listFabricLoaders('1.20.1');
    assert.ok(list.length > 0);
    assert.ok(list[0].version.includes('.'));
  });

  await check('Modrinth 搜索', async () => {
    const data = await modrinthApi.search({ query: 'sodium', type: 'mod', gameVersion: '1.20.1', loader: 'fabric' });
    assert.ok(data.total > 0);
    assert.ok(data.hits[0].title);
  });

  await check('Modrinth 版本与下载信息', async () => {
    const versions = await modrinthApi.getVersions('sodium', { gameVersion: '1.20.1', loader: 'fabric' });
    assert.ok(versions.length > 0);
    const file = modrinthApi.primaryFile(versions[0]);
    assert.ok(file && file.url && file.hashes.sha1);
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n完成：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
