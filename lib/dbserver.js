'use strict';

/* DBServer 账号/角色存档只读浏览:hum.db(账号 72B/条) 与 Mir.db(角色 14227B/条)。
   与经典 Mir 引擎命名相反(已用 2018 备份样本交叉验证)。零写操作:存档由运行中
   DBServer 持续读写,本模块只读,文件用共享读打开,不锁写入。 */

const fs = require('fs');
const path = require('path');
const gbk = require('./gbk');

const HEADER_SIZE = 136; // 0x00-0x87
const MAGIC = '"legend of mir database file 1999/1'; // 35B,含前导双引号,后随 NUL
const TDT_EPOCH_MS = Date.UTC(1899, 11, 30);
const MAX_RECORDS = 5000;

const SOURCES = {
  fdb: { label: '当前数据', sub: 'FDB' },
  backup: { label: '历史备份', sub: 'Backup' }
};

const FILES = {
  accounts: { file: 'hum.db', recordSize: 72, label: '账号库 hum.db',
    fields: [
      { key: 'user', label: '用户名', off: 0x00, max: 16 },
      { key: 'nick', label: '用户名副本', off: 0x10, max: 15 },
      { key: 'account', label: '登录账号', off: 0x1f, max: 15 }
    ],
    nameOff: 0x00 },
  chars: { file: 'Mir.db', recordSize: 14227, label: '角色库 Mir.db',
    fields: [
      { key: 'name', label: '角色名', off: 0x00, max: 16 },
      { key: 'mapA', label: '地图 A', off: 0x1f, max: 64 },
      { key: 'mapB', label: '地图 B', off: 0x7c, max: 64 },
      { key: 'account', label: '所属账号', off: 0x253, max: 32 }
    ],
    nameOff: 0x00 }
};

function httpError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function statSig(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch (e) {
    return 'missing';
  }
}

function readStr(buf, off, max, state) {
  if (off >= buf.length) return '';
  const len = buf[off];
  if (!len) return '';
  let n = len;
  if (n > max - 1) {
    n = max - 1;
    state.truncated = true;
  }
  if (off + 1 + n > buf.length) {
    n = Math.max(0, buf.length - off - 1);
    state.truncated = true;
  }
  if (!n) return '';
  try {
    return gbk.decode(buf.slice(off + 1, off + 1 + n));
  } catch (e) {
    state.decodeError = true;
    return '';
  }
}

function parseTDateTime(buf) {
  if (buf.length < HEADER_SIZE) return null;
  const days = buf.readDoubleLE(0x80);
  if (!Number.isFinite(days) || days < 0 || days > 200000) return null;
  const ms = TDT_EPOCH_MS + days * 86400000;
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseDb(fullPath, spec) {
  const out = {
    key: spec.key,
    file: spec.file,
    label: spec.label,
    path: fullPath,
    exists: false,
    size: 0,
    mtimeMs: null,
    header: { magicOk: false, updateTime: null },
    recordSize: spec.recordSize,
    records: [],
    recordCount: 0,
    totalRecords: 0,
    listTruncated: false,
    tailBytes: 0,
    error: ''
  };
  let st;
  try {
    st = fs.statSync(fullPath);
  } catch (e) {
    return out;
  }
  out.exists = true;
  out.size = st.size;
  out.mtimeMs = st.mtimeMs;
  if (!st.isFile()) {
    out.error = '不是文件';
    return out;
  }
  let buf;
  try {
    buf = fs.readFileSync(fullPath);
  } catch (e) {
    out.error = e.message;
    return out;
  }
  out.header.magicOk = buf.length >= MAGIC.length + 1 &&
    buf.toString('latin1', 0, MAGIC.length) === MAGIC &&
    buf[MAGIC.length] === 0;
  out.header.updateTime = parseTDateTime(buf);

  if (buf.length <= HEADER_SIZE) {
    out.error = '文件小于记录区起点';
    return out;
  }
  const dataSize = buf.length - HEADER_SIZE;
  const full = Math.floor(dataSize / spec.recordSize);
  out.tailBytes = dataSize % spec.recordSize;
  out.totalRecords = full + (out.tailBytes > 0 ? 1 : 0);
  const shown = Math.min(full, MAX_RECORDS);
  out.listTruncated = full > shown;
  const nameField = spec.fields.find((f) => f.off === spec.nameOff);
  const parseOne = (i, off, isTail) => {
    const state = { truncated: false, decodeError: false };
    const fields = {};
    for (const f of spec.fields) {
      fields[f.key] = readStr(buf, off + f.off, f.max, state);
    }
    const nameLen = off + spec.nameOff < buf.length ? buf[off + spec.nameOff] : 0;
    const aligned = !state.decodeError && nameLen >= 1 && nameLen <= nameField.max - 1;
    out.records.push({ index: i, offset: off, name: fields[nameField.key], fields, aligned, truncated: state.truncated || isTail });
  };
  for (let i = 0; i < shown; i++) {
    parseOne(i, HEADER_SIZE + i * spec.recordSize, false);
  }
  // 文件尾不足一条的记录也要解析(实测样本中当前 FDB 的记录全部处于尾部)
  if (out.tailBytes > 0 && full < MAX_RECORDS) {
    parseOne(full, HEADER_SIZE + full * spec.recordSize, true);
  }
  out.recordCount = out.records.length;
  return out;
}

function create(options) {
  const baseDir = path.resolve(options.dbserverDir);
  const caches = {};

  function filePath(sourceKey, spec) {
    return path.join(baseDir, SOURCES[sourceKey].sub, spec.file);
  }

  function signature(sourceKey) {
    return [
      'accounts|' + statSig(filePath(sourceKey, FILES.accounts)),
      'chars|' + statSig(filePath(sourceKey, FILES.chars))
    ].join(';');
  }

  function ensure(sourceKey) {
    const sig = signature(sourceKey);
    let entry = caches[sourceKey];
    if (!entry || entry.sig !== sig) {
      entry = { sig, data: build(sourceKey) };
      caches[sourceKey] = entry;
    }
    return entry.data;
  }

  function build(sourceKey) {
    const accounts = parseDb(filePath(sourceKey, FILES.accounts), { key: 'accounts', ...FILES.accounts });
    const chars = parseDb(filePath(sourceKey, FILES.chars), { key: 'chars', ...FILES.chars });
    const issues = [];
    if (!accounts.exists) issues.push('未找到账号库 hum.db(' + accounts.path + ')');
    if (!chars.exists) issues.push('未找到角色库 Mir.db(' + chars.path + ')');
    if (accounts.exists && !accounts.header.magicOk) issues.push('hum.db 文件头魔数不符,可能不是本引擎存档');
    if (chars.exists && !chars.header.magicOk) issues.push('Mir.db 文件头魔数不符,可能不是本引擎存档');
    return {
      generatedAt: Date.now(),
      baseDir,
      source: sourceKey,
      sourceLabel: SOURCES[sourceKey].label,
      accounts,
      chars,
      issues,
      summary: {
        accounts: accounts.totalRecords,
        chars: chars.totalRecords,
        incompleteAccounts: accounts.tailBytes > 0 ? 1 : 0,
        incompleteChars: chars.tailBytes > 0 ? 1 : 0
      }
    };
  }

  function list(params) {
    const raw = String((params && params.dir) || 'fdb').toLowerCase();
    const sourceKey = raw === '' ? 'fdb' : raw;
    if (!SOURCES[sourceKey]) throw httpError('未知数据源:' + raw, 400);
    const data = ensure(sourceKey);
    return {
      generatedAt: data.generatedAt,
      baseDir,
      source: data.source,
      sourceLabel: data.sourceLabel,
      sources: Object.keys(SOURCES).map((k) => ({
        key: k,
        label: SOURCES[k].label,
        dir: path.join(baseDir, SOURCES[k].sub)
      })),
      accounts: data.accounts,
      chars: data.chars,
      issues: data.issues,
      summary: data.summary
    };
  }

  function record(params) {
    const raw = String((params && params.dir) || 'fdb').toLowerCase();
    const sourceKey = raw === '' ? 'fdb' : raw;
    if (!SOURCES[sourceKey]) throw httpError('未知数据源:' + raw, 400);
    const fileKey = String((params && params.file) || '');
    const spec = FILES[fileKey];
    if (!spec) throw httpError('未知文件:' + fileKey, 400);
    const index = Number((params && params.index) || 0);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_RECORDS) throw httpError('记录序号无效', 400);
    ensure(sourceKey);
    const fullPath = filePath(sourceKey, spec);
    let buf;
    try {
      buf = fs.readFileSync(fullPath);
    } catch (e) {
      throw httpError('文件不存在:' + fullPath, 404);
    }
    const off = HEADER_SIZE + index * spec.recordSize;
    if (off >= buf.length) throw httpError('记录序号超出文件范围', 400);
    const len = Math.min(spec.recordSize, buf.length - off);
    const state = { truncated: false, decodeError: false };
    const fields = {};
    for (const f of spec.fields) {
      fields[f.key] = readStr(buf, off + f.off, f.max, state);
    }
    return {
      file: fileKey,
      label: spec.label,
      index,
      offset: off,
      length: len,
      truncated: len < spec.recordSize,
      fields,
      hex: buf.slice(off, off + len).toString('hex')
    };
  }

  function invalidate() {
    for (const k of Object.keys(caches)) delete caches[k];
  }

  return { list, record, invalidate };
}

module.exports = { create };
