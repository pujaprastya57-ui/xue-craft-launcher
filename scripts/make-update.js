'use strict';

/**
 * 生成启动器增量更新包（只包含 app.asar，体积远小于完整安装包）。
 *
 * 用法：
 *   npm run update-pack
 *   node scripts/make-update.js [--asar dist/win-unpacked/resources/app.asar] [--out <目录>] [--notes "更新说明"]
 *
 * 默认行为：
 *   1. 优先使用 electron-builder 构建产物 dist/win-unpacked/resources/app.asar；
 *      如果还没有构建，则直接把 src + package.json 打成 app.asar。
 *   2. 输出 xueCraft-<version>-update.zip 与 latest.json 到 dist/updates/，
 *      并同步到同级“网站/updates/”（存在时）。
 *
 * 发布：
 *   - 自建站：上传 updates/ 下的 latest.json 与 zip。
 *   - GitHub：在同一 Release 上传 latest.json 与 zip，启动器会优先读取
 *     releases/latest/download/latest.json。
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const VERSION = pkg.version;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] || '' : '';
}

let CRC_TABLE = null;
function crc32(buffer) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

/** 生成仅含单个文件的 deflate ZIP */
function makeZip(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const localBuf = Buffer.concat(localParts);
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, end]);
}

/** 没有构建产物时，按 electron-builder 的 files 配置现场打包 app.asar */
async function packFromSource(dest) {
  const asar = require('@electron/asar');
  const stage = path.join(ROOT, 'dist', '.asar-stage');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.cpSync(path.join(ROOT, 'src'), path.join(stage, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(stage, 'package.json'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await asar.createPackage(stage, dest);
  fs.rmSync(stage, { recursive: true, force: true });
  return dest;
}

async function ensureAsar() {
  const argAsar = arg('asar');
  const candidate = argAsar
    ? path.resolve(argAsar)
    : path.join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar');
  if (fs.existsSync(candidate)) return candidate;
  if (argAsar) throw new Error(`指定的 app.asar 不存在：${candidate}`);
  console.log('未找到 electron-builder 产物，正在从 src 打包 app.asar…');
  return packFromSource(path.join(ROOT, 'dist', '.update-asar', 'app.asar'));
}

function outputDirs() {
  const out = arg('out');
  if (out) return [path.resolve(out)];
  const dirs = [path.join(ROOT, 'dist', 'updates')];
  const site = path.resolve(ROOT, '../../../网站/updates');
  if (fs.existsSync(path.dirname(site))) dirs.push(site);
  return dirs;
}

async function main() {
  const asarPath = await ensureAsar();
  const asarStat = fs.statSync(asarPath);
  const zipName = `xueCraft-${VERSION}-update.zip`;
  const readme = [
    `xueCraft ${VERSION} 增量更新包`,
    '',
    '适用：已安装 xueCraft 1.5.3 或更高版本的安装版，但启动器在线更新失败时手动使用。',
    '便携版解压到临时目录运行，不能手动替换 app.asar，请下载完整便携版。',
    '本包只包含启动器程序文件，不包含游戏版本、资源、存档或账号数据。',
    '',
    '手动更新步骤：',
    '1. 完全退出 xueCraft 启动器。',
    '2. 解压本压缩包。',
    '3. 打开启动器安装目录下的 resources 文件夹。',
    '4. 用本包内的 app.asar 覆盖 resources\\app.asar。',
    '5. 重新启动启动器，设置页应显示 v' + VERSION + '。',
    '',
    '如果安装目录是 C:\\Program Files 等受保护位置，请以管理员身份操作。',
    '覆盖前建议备份原 resources\\app.asar。',
    '账号、存档与游戏文件都在安装目录的 data 文件夹中，请勿删除。',
    '',
  ].join('\r\n');
  const zip = makeZip([
    { name: 'app.asar', data: fs.readFileSync(asarPath) },
    { name: '使用说明.txt', data: Buffer.from(readme, 'utf8') },
  ]);
  const sha256 = crypto.createHash('sha256').update(zip).digest('hex');
  const notes =
    arg('notes') ||
    `xue Craft launcher ${VERSION}：新增启动器在线更新，只下载更新包（约几 MB），不再拉取完整安装包。`;

  const manifest = {
    version: VERSION,
    publishedAt: new Date().toISOString(),
    notes,
    zip: zipName,
    sha256,
    size: zip.length,
  };

  console.log(`版本：${VERSION}`);
  console.log(`app.asar：${asarPath}（${(asarStat.size / 1024 / 1024).toFixed(2)} MB）`);
  console.log(`更新包：${(zip.length / 1024 / 1024).toFixed(2)} MB  sha256=${sha256}`);

  for (const dir of outputDirs()) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, zipName), zip);
    fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`已输出：${dir}`);
  }

  console.log('\n发布提示：');
  console.log('  自建站：把 latest.json 与更新包上传到 https://www.xclcore.com/updates/');
  console.log('  GitHub：在同一 Release 上传 latest.json 与更新包，启动器会优先读取 GitHub。');
}

main().catch((err) => {
  console.error(`生成更新包失败：${err.message}`);
  process.exit(1);
});
