// Local ZIP extraction helper for extension installation (community/online market removed).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const COMMUNITY_BASE_URL = '';
export const MARKET_MAX_ZIP_BYTES = 8 * 1024 * 1024;
export const MARKET_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MARKET_MAX_FILES = 100;
export const MARKET_MAX_UNPACKED_BYTES = 32 * 1024 * 1024;

const EXECUTABLE = /\.(exe|dll|bat|cmd|ps1|vbs|sh)$/i;
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;

function zipError(message) {
  const error = new Error(message);
  error.status = 502;
  error.expose = true;
  return error;
}

function safeZipName(name) {
  const normalized = String(name ?? '').replaceAll('\\', '/');
  const parts = normalized.replace(/\/$/, '').split('/');
  if (!normalized || normalized.startsWith('/') || /[\x00-\x1f\x7f:]/.test(normalized) || parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw zipError('安装包含不安全路径');
  return normalized;
}

function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw zipError('安装包不是有效 ZIP');
  const endStart = Math.max(0, buffer.length - 0xffff - 22);
  let end = -1;
  for (let i = buffer.length - 22; i >= endStart; i--) if (buffer.readUInt32LE(i) === ZIP_END) { end = i; break; }
  if (end < 0) throw zipError('安装包缺少 ZIP 目录');
  const entries = buffer.readUInt16LE(end + 10);
  const centralOffset = buffer.readUInt32LE(end + 16);
  if (entries > MARKET_MAX_FILES) throw zipError(`文件数量过多（>${MARKET_MAX_FILES}）`);
  let offset = centralOffset;
  const result = [];
  let total = 0;
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== ZIP_CENTRAL) throw zipError('安装包 ZIP 目录损坏');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const external = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (flags & 1) throw zipError('安装包包含加密文件');
    if (![0, 8].includes(method)) throw zipError('安装包包含不支持的压缩方式');
    const nameEnd = offset + 46 + nameLength;
    if (nameEnd > buffer.length) throw zipError('安装包 ZIP 文件名损坏');
    const name = safeZipName(buffer.toString('utf8', offset + 46, nameEnd));
    const unixType = (external >>> 16) & 0o170000;
    if (unixType === 0o120000) throw zipError(`安装包包含符号链接：${name}`);
    if (EXECUTABLE.test(name)) throw zipError(`安装包包含可执行文件：${name}`);
    if (size > MARKET_MAX_FILE_BYTES) throw zipError(`安装包单文件超过 ${MARKET_MAX_FILE_BYTES / 1024 / 1024}MB 上限`);
    if (size > MARKET_MAX_UNPACKED_BYTES) throw zipError(`安装包单文件超过 ${MARKET_MAX_UNPACKED_BYTES / 1024 / 1024}MB 上限`);
    total += size;
    if (total > MARKET_MAX_UNPACKED_BYTES) throw zipError(`安装包解压后超过 ${MARKET_MAX_UNPACKED_BYTES / 1024 / 1024}MB 上限`);
    if (compressedSize > MARKET_MAX_ZIP_BYTES || size > MARKET_MAX_FILE_BYTES) throw zipError(`安装包文件大小声明无效：${name}`);
    result.push({ name, flags, method, crc, compressedSize, size, localOffset, directory: name.endsWith('/') });
    offset = nameEnd + extraLength + commentLength;
  }
  return result;
}

function archiveContent(buffer, entry) {
  const at = entry.localOffset;
  if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== ZIP_LOCAL) throw zipError(`ZIP 本地头损坏：${entry.name}`);
  const localFlags = buffer.readUInt16LE(at + 6);
  const localMethod = buffer.readUInt16LE(at + 8);
  const localCompressedSize = buffer.readUInt32LE(at + 18);
  const localSize = buffer.readUInt32LE(at + 22);
  const nameLength = buffer.readUInt16LE(at + 26);
  const extraLength = buffer.readUInt16LE(at + 28);
  const localName = buffer.toString('utf8', at + 30, at + 30 + nameLength);
  if (localName !== entry.name || localMethod !== entry.method || Boolean(localFlags & 1) !== Boolean(entry.flags & 1)) throw zipError(`ZIP 本地头与目录不一致：${entry.name}`);
  if (!(localFlags & 8) && (localCompressedSize !== entry.compressedSize || localSize !== entry.size)) throw zipError(`ZIP 文件大小声明不一致：${entry.name}`);
  const start = at + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (start > buffer.length || end > buffer.length) throw zipError(`ZIP 数据越界：${entry.name}`);
  const compressed = buffer.subarray(start, end);
  let data;
  try {
    data = entry.method === 0
      ? compressed
      : zlib.inflateRawSync(compressed, { maxOutputLength: entry.size });
  } catch { throw zipError(`ZIP 解压失败或超过单文件上限：${entry.name}`); }
  if (data.length !== entry.size) throw zipError(`ZIP 文件大小不匹配：${entry.name}`);
  if (crc32(data) !== entry.crc) throw zipError(`ZIP 文件校验失败：${entry.name}`);
  return data;
}

function stripCommonRoot(entries) {
  const files = entries.filter((entry) => !entry.directory);
  if (!files.length) throw zipError('安装包不包含文件');
  const paths = files.map((entry) => entry.name.split('/'));
  const prefix = [];
  // Old exports can wrap an extension twice. Strip only directory segments
  // shared by every file; mixed packages never select an arbitrary manifest.
  while (paths.every(parts => parts.length > prefix.length + 1 && parts[prefix.length] === paths[0][prefix.length])) prefix.push(paths[0][prefix.length]);
  return prefix.length ? prefix.join('/') : null;
}

export function extractZipSafely(buffer, destinationRoot, { fsImpl = fs } = {}) {
  const entries = readZipEntries(buffer);
  const root = stripCommonRoot(entries);
  const temp = path.join(destinationRoot, `.market-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  fsImpl.mkdirSync(temp, { recursive: false });
  try {
    for (const entry of entries) {
      let relative = entry.name;
      if (root && relative.startsWith(`${root}/`)) relative = relative.slice(root.length + 1);
      if (!relative || entry.directory) continue;
      const destination = path.resolve(temp, ...relative.split('/'));
      const rel = path.relative(temp, destination);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw zipError(`安装包路径越界：${entry.name}`);
      fsImpl.mkdirSync(path.dirname(destination), { recursive: true });
      fsImpl.writeFileSync(destination, archiveContent(buffer, entry), { flag: 'wx' });
    }
    return temp;
  } catch (err) {
    fsImpl.rmSync(temp, { recursive: true, force: true });
    throw err;
  }
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function disabledCommunityError() {
  return Object.assign(new Error('社区与在线市场功能已移除'), { status: 503, expose: true });
}

export function createCommunityMarketAdapters() {
  const fail = async () => { throw disabledCommunityError(); };
  return {
    listAccounts: () => ({ accounts: [] }),
    verifiedAccounts: async () => [],
    listCatalog: async () => ({ items: [], disabled: true }),
    listCommunityCatalog: async () => ({ items: [], disabled: true }),
    readPersona: fail,
    readProfile: fail,
    publishPersona: fail,
    removeWork: fail,
    login: fail,
    logout: fail,
    publish: fail,
    downloadPackage: fail,
    install: fail,
    getBlocklist: async () => ({ ok: false, unavailable: true, error: '社区云黑已关闭', ids: [] }),
    updateBlocklist: fail,
  };
}
