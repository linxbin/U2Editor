'use strict';

/* DBServer 账号/角色存档:hum.db(账号 72B/条) 与 Mir.db(角色 14227B/条)。
   与经典 Mir 引擎命名相反(已用 2018 备份样本交叉验证)。头部 136B:0x68 uint32LE
   为记录数(含尾部残条),0x80 为 TDateTime。写入仅限已解析字段槽与整条增删,
   未解析 blob 逐字节保留;所有写操作先检测 WooolDBServer 进程并自动备份。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const gbk = require('./gbk');
const { backupFile } = require('./dbe');

const HEADER_SIZE = 136; // 0x00-0x87
const MAGIC = '"legend of mir database file 1999/1'; // 35B,含前导双引号,后随 NUL
const TDT_EPOCH_MS = Date.UTC(1899, 11, 30);
const MAX_RECORDS = 5000;
const COUNT_OFF = 0x68; // uint32LE 记录数(含尾部残条)
const SERVER_PROCESS = 'WooolDBServer.exe';

/* Mir.db 记录 blob 内已逆向确认的只读字段(2018 备份 26 条记录交叉验证):
   0x30/0x32 uint16LE 下线坐标(mapA 槽内)、0x38 uint32LE 金币、0x3C 等级、
   0x48/0x4A/0x4C/0x4E HP/MP/MaxHP/MaxMP、0x37D 起 93B/槽的物品数组
   (0-12 装备、13-53 背包,+0 MakeIndex +4 wIndex +6 Dura +8 DuraMax;
   wIndex 是引擎运行时物品序号 = stditems.db Idx 字段 + 1,查名须减 1——
   用全部存档 DuraMax 与装备槽物品类型比对验证,直接按 wIndex 查会整体偏移一格)、
   0x378B TDateTime 最后保存时间。等级/金币如与游戏内不符请反馈。 */
const BLOB_XY_OFF = 0x30;
const BLOB_GOLD_OFF = 0x38;
const BLOB_LEVEL_OFF = 0x3c;
const BLOB_HP_OFF = 0x48;
const BLOB_ITEM_BASE = 0x37d;
const BLOB_ITEM_STRIDE = 93;
const BLOB_ITEM_SLOTS = 143; // 143*93 恰好铺满到 0x378B,尾部 27B 恒零
const BLOB_SAVED_AT_OFF = 0x378b;
const BLOB_EQUIP_SLOTS = 13; // 0-12 装备位,13-53 背包,54+ 仓库/扩展(样本全空)

// 固定数据源;其余含 hum.db/Mir.db 的直接子目录由 create 内动态发现。
const FIXED_SOURCES = [
  { key: 'fdb', label: '当前数据', sub: 'FDB' },
  { key: 'backup', label: '历史备份', sub: 'Backup' }
];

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

function fieldOf(fileKey, key) {
  return FILES[fileKey].fields.find((f) => f.key === key);
}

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

function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

// 写入前检测 DBServer 是否在运行:运行中它会整体回写内存数据,外部改动会被覆盖甚至损坏。
function gateServerRunning() {
  if (process.platform !== 'win32') {
    return { running: false, note: '当前平台无法检测 ' + SERVER_PROCESS + ',请自行确认已停止' };
  }
  let r;
  try {
    r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + SERVER_PROCESS, '/FO', 'CSV', '/NH'],
      { timeout: 5000, windowsHide: true });
  } catch (e) {
    return { running: false, note: '进程检测失败(' + e.message + '),请自行确认 ' + SERVER_PROCESS + ' 已停止' };
  }
  if (r.error || r.status !== 0 || !r.stdout) {
    return { running: false, note: '进程检测不可用,请自行确认 ' + SERVER_PROCESS + ' 已停止' };
  }
  const running = r.stdout.toString('latin1').toLowerCase().indexOf(SERVER_PROCESS.toLowerCase()) >= 0;
  return { running };
}

// 临时文件 + rename 原子替换,失败清理临时文件(npccreator.writeNewScript 同款)。
function writeFileAtomic(file, buf) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, buf, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* 临时文件可能未创建 */ }
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      throw httpError('写入失败,目标文件可能被占用(请确认 ' + SERVER_PROCESS + ' 已停止):' + path.basename(file), 500);
    }
    throw e;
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

// Mir.db 角色记录 blob → 只读结构化数据;仅对完整记录调用。
function parseMirBlob(buf, off, itemNameOf) {
  if (buf.length < off + BLOB_SAVED_AT_OFF + 8) return null;
  const u16 = (o) => buf[off + o] | (buf[off + o + 1] << 8);
  const u32 = (o) => (buf[off + o] | (buf[off + o + 1] << 8) | (buf[off + o + 2] << 16) | (buf[off + o + 3] << 24)) >>> 0;
  let savedAt = null;
  try {
    const days = buf.readDoubleLE(off + BLOB_SAVED_AT_OFF);
    if (Number.isFinite(days) && days > 0 && days < 200000) {
      const d = new Date(TDT_EPOCH_MS + days * 86400000);
      if (!Number.isNaN(d.getTime())) savedAt = d.toISOString();
    }
  } catch (e) { /* 保留 null */ }
  const items = [];
  for (let slot = 0; slot < BLOB_ITEM_SLOTS; slot++) {
    const base = off + BLOB_ITEM_BASE + slot * BLOB_ITEM_STRIDE;
    if (base + 10 > buf.length) break;
    const wIndex = buf[base + 4] | (buf[base + 5] << 8);
    if (!wIndex) continue;
    items.push({
      slot,
      area: slot < BLOB_EQUIP_SLOTS ? 'equip' : slot < 54 ? 'bag' : 'extra',
      makeIndex: (buf[base] | (buf[base + 1] << 8) | (buf[base + 2] << 16) | (buf[base + 3] << 24)) >>> 0,
      wIndex,
      dura: buf[base + 6] | (buf[base + 7] << 8),
      duraMax: buf[base + 8] | (buf[base + 9] << 8),
      // wIndex 是运行时序号,比 stditems.db 的 Idx 字段大 1(见顶部注释)
      name: itemNameOf ? (itemNameOf(wIndex - 1) || null) : null
    });
  }
  return {
    level: buf[off + BLOB_LEVEL_OFF],
    gold: u32(BLOB_GOLD_OFF),
    hp: u16(BLOB_HP_OFF),
    mp: u16(BLOB_HP_OFF + 2),
    maxHp: u16(BLOB_HP_OFF + 4),
    maxMp: u16(BLOB_HP_OFF + 6),
    x: u16(BLOB_XY_OFF),
    y: u16(BLOB_XY_OFF + 2),
    savedAt,
    items
  };
}

function isAsciiPrintable(b) { return b >= 0x20 && b <= 0x7e; }
function isGbkLead(b) { return b >= 0x81 && b <= 0xfe; }
function isGbkTrail(b) { return (b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfe); }

// 在记录字节里扫描可读文本(GBK 双字节串 / 可打印 ASCII 串),用于人工辨认未知字段。
function scanStrings(buf, off, len) {
  const out = [];
  const MAX = 200;
  let i = 0;
  while (i < len && out.length < MAX) {
    const b = buf[off + i];
    if (isAsciiPrintable(b)) {
      const start = i;
      while (i < len && isAsciiPrintable(buf[off + i])) i++;
      if (i - start >= 4) {
        const text = buf.toString('latin1', off + start, off + i).trim();
        if (text.length >= 4) out.push({ offset: start, text });
      }
    } else if (isGbkLead(b) && i + 1 < len && isGbkTrail(buf[off + i + 1])) {
      const start = i;
      let pairs = 0;
      while (i + 1 < len && isGbkLead(buf[off + i]) && isGbkTrail(buf[off + i + 1])) { i += 2; pairs++; }
      if (pairs >= 2) {
        try {
          const text = gbk.decode(buf.slice(off + start, off + i)).trim();
          if (text.length >= 2) out.push({ offset: start, text });
        } catch (e) { /* 解码失败当作噪声跳过 */ }
      }
    } else {
      i++;
    }
  }
  return out;
}

// 与 readStr 对称的写入:1 字节长度前缀 + GBK + NUL 填充,槽宽 max 含前缀。
function writeField(buf, off, max, value) {
  const bytes = value ? gbk.encode(value) : Buffer.alloc(0);
  if (bytes.length > max - 1) throw httpError('字段超长', 400);
  buf[off] = bytes.length;
  buf.fill(0, off + 1, off + max);
  bytes.copy(buf, off + 1);
}

// 文本字段通用校验:空白/控制字符/GBK 可编码/槽宽,通过则返回原值。
function validateText(value, label, capBytes, allowEmpty) {
  const text = String(value == null ? '' : value);
  if (!text.trim()) {
    if (allowEmpty) return '';
    throw httpError(label + '不能为空', 400);
  }
  if (text.trim() !== text) throw httpError(label + '不能以空白开头或结尾', 400);
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) throw httpError(label + '包含控制字符', 400);
  }
  let bytes;
  try {
    bytes = gbk.encode(text);
  } catch (e) {
    throw httpError(label + '无法用 GBK 编码:' + e.message, 400);
  }
  if (bytes.length > capBytes) throw httpError(label + '过长(GBK 编码 ' + bytes.length + ' 字节,上限 ' + capBytes + ')', 400);
  return text;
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
    header: { magicOk: false, updateTime: null, count: null },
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
  if (buf.length >= COUNT_OFF + 4) out.header.count = buf.readUInt32LE(COUNT_OFF);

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
    out.records.push({ index: i, offset: off, name: fields[nameField.key], fields, aligned, decodeError: state.decodeError, truncated: state.truncated || isTail });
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

// 排错检查:结构(文件/头部)→ 两库对齐 → 内容。结果即 list().issues,也是 health() 的数据源。
function checkIssues(accounts, chars) {
  const issues = [];
  const add = (severity, code, message, extra) => {
    if (issues.length < 200) issues.push(Object.assign({ severity, code, message }, extra || {}));
  };
  const files = [
    ['accounts', accounts, 'hum.db'],
    ['chars', chars, 'Mir.db']
  ];
  for (const [fileKey, t, label] of files) {
    if (!t.exists) { add('error', 'missing', '未找到' + label + '(' + t.path + ')', { file: fileKey }); continue; }
    if (t.error) add('error', 'file', label + ': ' + t.error, { file: fileKey });
    if (!t.header.magicOk) add('error', 'magic', label + ' 文件头魔数不符,可能不是本引擎存档', { file: fileKey });
    if (t.header.count != null && t.header.count !== t.totalRecords) {
      add('error', 'countMismatch',
        label + ' 头部记录数(' + t.header.count + ')与数据区(' + t.totalRecords + ' 条)不符,可能保存中断或损坏', { file: fileKey });
    }
    if (t.tailBytes > 0) {
      const maxNeed = Math.max.apply(null, FILES[fileKey].fields.map((f) => f.off + f.max));
      add('info', 'tail', label + ' 存在未写完的尾部记录(' + t.tailBytes + ' 字节),删除/克隆不可用;建议用 DBServer 正常启动并停止一次完成保存', { file: fileKey });
      if (t.tailBytes < maxNeed) {
        add('warn', 'tailFields', label + ' 尾部记录不完整,其部分字段不可编辑', { file: fileKey });
      }
    }
  }
  if (accounts.exists && chars.exists && accounts.header.magicOk && chars.header.magicOk &&
      !accounts.error && !chars.error) {
    if (accounts.totalRecords !== chars.totalRecords) {
      add('error', 'pairCount', '两库记录数不一致:hum ' + accounts.totalRecords + ' 条 / Mir ' + chars.totalRecords + ' 条');
    } else {
      const n = Math.min(accounts.totalRecords, chars.totalRecords, MAX_RECORDS, accounts.records.length, chars.records.length);
      const dup = new Map();
      let unbound = 0;
      for (let i = 0; i < n; i++) {
        const a = accounts.records[i];
        const c = chars.records[i];
        const aName = a.fields.user;
        const cName = c.fields.name;
        if (c.decodeError) {
          add('error', 'decode', '#' + i + ' 角色名 GBK 解码失败,记录可能损坏', { index: i });
        } else if (!cName) {
          add('error', 'emptyName', '#' + i + ' 角色名为空', { index: i });
        } else if (c.aligned) {
          const key = cName.toLowerCase();
          if (!dup.has(key)) dup.set(key, []);
          dup.get(key).push({ index: i, name: cName });
          if (/[\u0000-\u001f\u007f]/.test(cName) || cName !== cName.trim()) {
            add('warn', 'nameChars', '#' + i + ' 角色名「' + cName + '」含控制字符或首尾空白', { index: i });
          }
        }
        if (a.aligned && c.aligned) {
          if (aName && cName) {
            if (aName.toLowerCase() !== cName.toLowerCase()) {
              add('error', 'nameMismatch', '#' + i + ' hum 用户名「' + aName + '」与 Mir 角色名「' + cName + '」不一致,可在角色详情内编辑 hum 记录修复', { index: i });
            } else if (aName !== cName) {
              add('warn', 'nameCase', '#' + i + ' hum 用户名与 Mir 角色名大小写不同:' + aName + ' / ' + cName, { index: i });
            }
          } else if (!aName && cName) {
            add('error', 'emptyUser', '#' + i + ' hum 用户名为空(Mir 角色名「' + cName + '」)', { index: i });
          }
        }
        if (a.aligned && c.aligned && aName && aName !== a.fields.nick) {
          add('warn', 'nickMismatch', '#' + i + '「' + cName + '」hum 用户名与副本不一致:' + aName + ' / ' + a.fields.nick, { index: i });
        }
        const aAcc = a.fields.account;
        const cAcc = c.fields.account;
        if (!aAcc && !cAcc) unbound++;
        else if (aAcc && cAcc && aAcc !== cAcc) {
          if (aAcc.toLowerCase() === cAcc.toLowerCase()) {
            add('warn', 'accCase', '#' + i + '「' + cName + '」两库登录账号大小写不同:' + aAcc + ' / ' + cAcc, { index: i });
          } else {
            add('error', 'accMismatch', '#' + i + '「' + cName + '」两库登录账号不一致:hum「' + aAcc + '」/ Mir「' + cAcc + '」', { index: i });
          }
        } else if (!aAcc || !cAcc) {
          add('warn', 'accMissing', '#' + i + '「' + cName + '」仅一库有登录账号(hum「' + (aAcc || '空') + '」/ Mir「' + (cAcc || '空') + '」)', { index: i });
        }
      }
      for (const list of dup.values()) {
        if (list.length > 1) {
          add('error', 'dupName', '角色名「' + list[0].name + '」重复 ' + list.length + ' 条(' +
            list.map((x) => '#' + x.index).join('、') + ')', { index: list[0].index });
        }
      }
      if (unbound > 0) add('info', 'unbound', unbound + ' 条角色未绑定登录账号');
    }
  }
  if (issues.length >= 200) add('info', 'truncated', '问题过多,仅显示前 200 条');
  return issues;
}

function create(options) {
  const baseDir = path.resolve(options.dbserverDir);
  const itemNameOf = options.itemNameOf || null;
  const caches = {};
  let sourcesCache = null;

  // 动态发现数据源:只扫 baseDir 直接子目录(一层,不递归),含 hum.db 或 Mir.db 之一即算;
  // FDB/Backup 恒排前两名沿用固定标签;工具自身的「备份/」目录与其他固定源变体排除。
  function scanSources() {
    const sources = FIXED_SOURCES.map((f) => ({
      key: f.key, label: f.label, sub: f.sub, dir: path.join(baseDir, f.sub)
    }));
    let entries = [];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch (e) {
      entries = [];
    }
    const rest = entries
      .filter((name) => {
        const lower = name.toLowerCase();
        if (lower === 'fdb' || lower === 'backup' || name === '备份') return false;
        try {
          return fs.existsSync(path.join(baseDir, name, 'hum.db')) ||
            fs.existsSync(path.join(baseDir, name, 'Mir.db'));
        } catch (e) {
          return false;
        }
      })
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ key: name, label: name, sub: name, dir: path.join(baseDir, name) }));
    return sources.concat(rest);
  }

  // refresh=1 的请求经 invalidate() 清缓存后触发重扫;其余读缓存。
  function currentSources() {
    if (!sourcesCache) sourcesCache = scanSources();
    return sourcesCache;
  }

  function sourceByKey(sourceKey) {
    const lower = String(sourceKey).toLowerCase();
    return currentSources().find((s) => s.key.toLowerCase() === lower) || null;
  }

  function filePath(sourceKey, spec) {
    const src = sourceByKey(sourceKey);
    if (!src) throw httpError('未知数据源:' + sourceKey, 400);
    return path.join(baseDir, src.sub, spec.file);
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
    const src = sourceByKey(sourceKey);
    const accounts = parseDb(filePath(sourceKey, FILES.accounts), { key: 'accounts', ...FILES.accounts });
    const chars = parseDb(filePath(sourceKey, FILES.chars), { key: 'chars', ...FILES.chars });
    return {
      generatedAt: Date.now(),
      baseDir,
      source: sourceKey,
      sourceLabel: src ? src.label : sourceKey,
      accounts,
      chars,
      issues: checkIssues(accounts, chars),
      summary: {
        accounts: accounts.totalRecords,
        chars: chars.totalRecords,
        incompleteAccounts: accounts.tailBytes > 0 ? 1 : 0,
        incompleteChars: chars.tailBytes > 0 ? 1 : 0
      }
    };
  }

  // dir 参数只认扫描出的白名单(大小写不敏感),返回规范 key。
  function sourceOf(params) {
    const raw = String((params && params.dir) || 'fdb').trim();
    const sourceKey = raw || 'fdb';
    const src = sourceByKey(sourceKey);
    if (!src) throw httpError('未知数据源:' + sourceKey + '(可用:' +
      currentSources().map((x) => x.key).join(', ') + ')', 400);
    return src.key;
  }

  // 读取待写文件并做基础校验(存在/魔数/大小),返回 buf 与算术信息。
  function loadForWrite(sourceKey, fileKey) {
    const spec = FILES[fileKey];
    const fullPath = filePath(sourceKey, spec);
    let buf;
    try {
      buf = fs.readFileSync(fullPath);
    } catch (e) {
      throw httpError('文件不存在:' + fullPath, 404);
    }
    if (buf.length < HEADER_SIZE) throw httpError('文件过小,不是有效存档:' + fullPath, 400);
    if (buf.toString('latin1', 0, MAGIC.length) !== MAGIC || buf[MAGIC.length] !== 0) {
      throw httpError('文件头魔数不符,可能不是本引擎存档:' + fullPath, 400);
    }
    const dataSize = buf.length - HEADER_SIZE;
    const full = Math.floor(dataSize / spec.recordSize);
    const tailBytes = dataSize % spec.recordSize;
    return { spec, fullPath, buf, full, tailBytes, headerCount: buf.readUInt32LE(COUNT_OFF) };
  }

  // 删除/克隆会改文件长度,要求文件处于完整保存后的稳定状态(无残条、头部记录数与算术一致)。
  function requireStable(lw) {
    if (lw.tailBytes > 0 || lw.headerCount !== lw.full) {
      throw httpError(lw.spec.file + ' 存在未写完的记录(尾部残条或头部记录数不符),不能删除/克隆;' +
        '请先用 DBServer 正常启动并停止一次完成保存,或在「配置体检」中修剪尾部残条', 400);
    }
  }

  function verifyToken(token, sourceKey) {
    const expect = String(token || '').toLowerCase();
    if (!expect || expect !== sha1(signature(sourceKey))) {
      throw httpError('存档已被外部修改(或 DBServer 刚保存过),请刷新页面后重试', 409);
    }
  }

  function verifyExpected(current, expected) {
    if (!expected || typeof expected !== 'object') {
      throw httpError('缺少一致性校验数据(expected),请刷新页面后重试', 409);
    }
    for (const k of Object.keys(expected)) {
      const want = String(expected[k] == null ? '' : expected[k]);
      const have = String(current[k] == null ? '' : current[k]);
      if (want !== have) {
        throw httpError('记录内容与页面不一致(字段「' + k + '」),请刷新后重试', 409);
      }
    }
  }

  function readRecordFields(buf, spec, off) {
    const state = { truncated: false, decodeError: false };
    const fields = {};
    for (const f of spec.fields) {
      fields[f.key] = readStr(buf, off + f.off, f.max, state);
    }
    return fields;
  }

  // 编辑记录的字段槽是否完整落在文件内(尾部残条只允许编辑已写入的部分)。
  function assertSlotFits(lw, off) {
    if (off + lw.spec.recordSize <= lw.buf.length) return;
    for (const f of lw.spec.fields) {
      if (off + f.off + f.max > lw.buf.length) {
        throw httpError(lw.spec.file + ' 第 ' + Math.floor((off - HEADER_SIZE) / lw.spec.recordSize) +
          ' 条为尾部残条,字段「' + f.label + '」不完整,不可编辑', 400);
      }
    }
  }

  function list(params) {
    const sourceKey = sourceOf(params);
    const data = ensure(sourceKey);
    return {
      generatedAt: data.generatedAt,
      baseDir,
      source: data.source,
      sourceLabel: data.sourceLabel,
      sources: currentSources().map((src) => ({
        key: src.key, label: src.label, dir: src.dir
      })),
      token: sha1(signature(sourceKey)),
      accounts: data.accounts,
      chars: data.chars,
      issues: data.issues,
      summary: data.summary
    };
  }

  function record(params) {
    const sourceKey = sourceOf(params);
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
      blob: fileKey === 'chars' && len === spec.recordSize ? parseMirBlob(buf, off, itemNameOf) : null,
      strings: scanStrings(buf, off, len),
      hex: buf.slice(off, off + len).toString('hex'),
      token: sha1(signature(sourceKey))
    };
  }

  function warningsFor(sourceKey, gate) {
    const warnings = [];
    if (gate && gate.note) warnings.push(gate.note);
    if (sourceKey !== 'fdb') {
      const src = sourceByKey(sourceKey);
      warnings.push('当前修改的是「' + ((src && src.label) || sourceKey) +
        '」目录,游戏只读取 FDB 当前数据;如需生效请自行将文件复制回 FDB');
    }
    return warnings;
  }

  // 编辑已解析字段。file=accounts 仅直接编辑 hum(user/nick/account,用于修两库不一致);
  // 默认以 chars 记录为中心两库联动:name 变 → Mir.name + hum.user/nick;account 变 → 两库 account;地图只动 Mir。
  function saveRecord(params) {
    if (params && params.file === 'accounts') return saveAccountRecord(params);
    const sourceKey = sourceOf(params);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, sourceKey);
    const index = Number(params.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_RECORDS) throw httpError('记录序号无效', 400);

    const mir = loadForWrite(sourceKey, 'chars');
    const hum = loadForWrite(sourceKey, 'accounts');
    const cOff = HEADER_SIZE + index * mir.spec.recordSize;
    const aOff = HEADER_SIZE + index * hum.spec.recordSize;
    if (cOff >= mir.buf.length) throw httpError('记录序号超出 Mir.db 范围', 400);
    if (aOff >= hum.buf.length) throw httpError('hum.db 中不存在第 ' + index + ' 条对应记录', 400);
    assertSlotFits(mir, cOff);
    assertSlotFits(hum, aOff);

    const curMir = readRecordFields(mir.buf, mir.spec, cOff);
    const curHum = readRecordFields(hum.buf, hum.spec, aOff);
    verifyExpected({
      name: curMir.name, mapA: curMir.mapA, mapB: curMir.mapB, account: curMir.account,
      user: curHum.user, nick: curHum.nick
    }, params.expected);

    const changes = params.changes || {};
    const cName = fieldOf('chars', 'name');
    const cMapA = fieldOf('chars', 'mapA');
    const cMapB = fieldOf('chars', 'mapB');
    const cAcc = fieldOf('chars', 'account');
    const aUser = fieldOf('accounts', 'user');
    const aNick = fieldOf('accounts', 'nick');
    const aAcc = fieldOf('accounts', 'account');
    const nameCap = Math.min(cName.max, aNick.max) - 1;
    const accCap = Math.min(cAcc.max, aAcc.max) - 1;
    const name = changes.name !== undefined && changes.name !== curMir.name
      ? validateText(changes.name, '角色名', nameCap, false) : null;
    if (name !== null) {
      const dup = findDuplicateName(mir, cName.off, cName.max, name, index);
      if (dup >= 0) throw httpError('角色名「' + name + '」已存在(#' + dup + ')', 400);
    }
    const mapA = changes.mapA !== undefined && changes.mapA !== curMir.mapA
      ? validateText(changes.mapA, '地图 A', cMapA.max - 1, true) : null;
    const mapB = changes.mapB !== undefined && changes.mapB !== curMir.mapB
      ? validateText(changes.mapB, '地图 B', cMapB.max - 1, true) : null;
    const account = changes.account !== undefined && changes.account !== curMir.account
      ? validateText(changes.account, '登录账号', accCap, true) : null;

    const newMir = Buffer.from(mir.buf);
    const newHum = Buffer.from(hum.buf);
    let mirDirty = false;
    let humDirty = false;
    if (name !== null) {
      writeField(newMir, cOff + cName.off, cName.max, name);
      writeField(newHum, aOff + aUser.off, aUser.max, name);
      writeField(newHum, aOff + aNick.off, aNick.max, name);
      mirDirty = humDirty = true;
    }
    if (mapA !== null) { writeField(newMir, cOff + cMapA.off, cMapA.max, mapA); mirDirty = true; }
    if (mapB !== null) { writeField(newMir, cOff + cMapB.off, cMapB.max, mapB); mirDirty = true; }
    if (account !== null) {
      writeField(newMir, cOff + cAcc.off, cAcc.max, account);
      writeField(newHum, aOff + aAcc.off, aAcc.max, account);
      mirDirty = humDirty = true;
    }
    if (!mirDirty && !humDirty) return { ok: true, backups: [], warnings: warningsFor(sourceKey, gate), changed: {} };

    const backups = [];
    if (humDirty) backups.push(backupFile(hum.fullPath));
    if (mirDirty) backups.push(backupFile(mir.fullPath));
    writeBoth(hum, newHum, mir, newMir, humDirty, mirDirty, backups);
    invalidate();
    return {
      ok: true,
      backups,
      warnings: warningsFor(sourceKey, gate),
      changed: {
        name: name !== null ? name : undefined,
        mapA: mapA !== null ? mapA : undefined,
        mapB: mapB !== null ? mapB : undefined,
        account: account !== null ? account : undefined
      }
    };
  }

  // 直接编辑 hum.db 索引记录(user/nick/account),不触碰 Mir.db;用于修两库不一致或孤儿索引。
  function saveAccountRecord(params) {
    const sourceKey = sourceOf(params);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, sourceKey);
    const index = Number(params.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_RECORDS) throw httpError('记录序号无效', 400);

    const hum = loadForWrite(sourceKey, 'accounts');
    const aOff = HEADER_SIZE + index * hum.spec.recordSize;
    if (aOff >= hum.buf.length) throw httpError('hum.db 中不存在第 ' + index + ' 条记录', 400);
    assertSlotFits(hum, aOff);

    const cur = readRecordFields(hum.buf, hum.spec, aOff);
    verifyExpected({ user: cur.user, nick: cur.nick, account: cur.account }, params.expected);

    const aUser = fieldOf('accounts', 'user');
    const aNick = fieldOf('accounts', 'nick');
    const aAcc = fieldOf('accounts', 'account');
    const changes = params.changes || {};
    const user = changes.user !== undefined && changes.user !== cur.user
      ? validateText(changes.user, '用户名', aUser.max - 1, false) : null;
    if (user !== null) {
      const dup = findDuplicateName(hum, aUser.off, aUser.max, user, index);
      if (dup >= 0) throw httpError('用户名「' + user + '」已存在(#' + dup + ')', 400);
    }
    const nick = changes.nick !== undefined && changes.nick !== cur.nick
      ? validateText(changes.nick, '用户名副本', aNick.max - 1, true) : null;
    const account = changes.account !== undefined && changes.account !== cur.account
      ? validateText(changes.account, '登录账号', aAcc.max - 1, true) : null;

    if (user === null && nick === null && account === null) {
      return { ok: true, backups: [], warnings: warningsFor(sourceKey, gate), changed: {} };
    }
    const backups = [backupFile(hum.fullPath)];
    const newHum = Buffer.from(hum.buf);
    if (user !== null) writeField(newHum, aOff + aUser.off, aUser.max, user);
    if (nick !== null) writeField(newHum, aOff + aNick.off, aNick.max, nick);
    if (account !== null) writeField(newHum, aOff + aAcc.off, aAcc.max, account);
    writeFileAtomic(hum.fullPath, newHum);
    invalidate();
    return {
      ok: true,
      backups,
      warnings: warningsFor(sourceKey, gate),
      changed: {
        user: user !== null ? user : undefined,
        nick: nick !== null ? nick : undefined,
        account: account !== null ? account : undefined
      }
    };
  }

  // 先写 hum 后写 Mir;Mir 失败用内存原 buf 回滚 hum,保证两库不同步的窗口为零。
  function writeBoth(hum, newHum, mir, newMir, humDirty, mirDirty, backups) {
    if (humDirty) writeFileAtomic(hum.fullPath, newHum);
    if (mirDirty) {
      try {
        writeFileAtomic(mir.fullPath, newMir);
      } catch (e) {
        if (humDirty) {
          try { writeFileAtomic(hum.fullPath, hum.buf); } catch (e2) { /* 备份可手工恢复 */ }
        }
        e.backup = backups;
        throw e;
      }
    }
  }

  // 删除两库中同一序号的角色记录(后续记录前移、文件缩短、头部记录数 -1)。
  function deleteRecord(params) {
    const sourceKey = sourceOf(params);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, sourceKey);
    const index = Number(params.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_RECORDS) throw httpError('记录序号无效', 400);

    const mir = loadForWrite(sourceKey, 'chars');
    const hum = loadForWrite(sourceKey, 'accounts');
    requireStable(mir);
    requireStable(hum);
    if (index >= mir.full || mir.full === 0) throw httpError('记录序号超出 Mir.db 范围', 400);
    if (index >= hum.full || hum.full === 0) throw httpError('记录序号超出 hum.db 范围', 400);

    const curMir = readRecordFields(mir.buf, mir.spec, HEADER_SIZE + index * mir.spec.recordSize);
    verifyExpected({ name: curMir.name }, params.expected);

    const backups = [backupFile(hum.fullPath), backupFile(mir.fullPath)];
    const newHum = removeRecord(hum.buf, hum.spec, index, hum.full);
    const newMir = removeRecord(mir.buf, mir.spec, index, mir.full);
    writeBoth(hum, newHum, mir, newMir, true, true, backups);
    invalidate();
    return { ok: true, backups, warnings: warningsFor(sourceKey, gate), deleted: { index, name: curMir.name } };
  }

  // 整条删除:头 + 前段 + 后段前移,头部记录数同步 -1。仅限稳定状态(无残条)。
  function removeRecord(buf, spec, index, full) {
    const rs = spec.recordSize;
    const out = Buffer.alloc(buf.length - rs);
    buf.copy(out, 0, 0, HEADER_SIZE + index * rs);
    buf.copy(out, HEADER_SIZE + index * rs, HEADER_SIZE + (index + 1) * rs, HEADER_SIZE + full * rs);
    out.writeUInt32LE(full - 1, COUNT_OFF);
    return out;
  }

  // 以现有角色为模板克隆新角色:blob 逐字节复制,仅覆写名字/账号字段,追加到两库末尾。
  function cloneRecord(params) {
    const sourceKey = sourceOf(params);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, sourceKey);
    const index = Number(params.index);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_RECORDS) throw httpError('模板记录序号无效', 400);

    const mir = loadForWrite(sourceKey, 'chars');
    const hum = loadForWrite(sourceKey, 'accounts');
    requireStable(mir);
    requireStable(hum);
    if (index >= mir.full || index >= hum.full) throw httpError('模板记录序号超出范围', 400);
    if (mir.full >= MAX_RECORDS || hum.full >= MAX_RECORDS) throw httpError('已达最大记录数(' + MAX_RECORDS + '),不能新增', 400);

    const nameCap = Math.min(fieldOf('chars', 'name').max, fieldOf('accounts', 'nick').max) - 1;
    const accCap = Math.min(fieldOf('chars', 'account').max, fieldOf('accounts', 'account').max) - 1;
    const name = validateText(params.name, '角色名', nameCap, false);
    const account = validateText(params.account, '登录账号', accCap, true);

    const cName = fieldOf('chars', 'name');
    const cAcc = fieldOf('chars', 'account');
    const aUser = fieldOf('accounts', 'user');
    const aNick = fieldOf('accounts', 'nick');
    const aAcc = fieldOf('accounts', 'account');

    const dup = findDuplicateName(mir, cName.off, cName.max, name);
    if (dup >= 0) throw httpError('角色名「' + name + '」已存在(#' + dup + ')', 400);

    const cOff = HEADER_SIZE + index * mir.spec.recordSize;
    const aOff = HEADER_SIZE + index * hum.spec.recordSize;
    const backups = [backupFile(hum.fullPath), backupFile(mir.fullPath)];
    const newSlot = HEADER_SIZE + mir.full * mir.spec.recordSize;
    const newSlotHum = HEADER_SIZE + hum.full * hum.spec.recordSize;

    const newMir = Buffer.alloc(mir.buf.length + mir.spec.recordSize);
    mir.buf.copy(newMir, 0);
    mir.buf.copy(newMir, newSlot, cOff, cOff + mir.spec.recordSize);
    writeField(newMir, newSlot + cName.off, cName.max, name);
    writeField(newMir, newSlot + cAcc.off, cAcc.max, account);
    newMir.writeUInt32LE(mir.full + 1, COUNT_OFF);

    const newHum = Buffer.alloc(hum.buf.length + hum.spec.recordSize);
    hum.buf.copy(newHum, 0);
    hum.buf.copy(newHum, newSlotHum, aOff, aOff + hum.spec.recordSize);
    writeField(newHum, newSlotHum + aUser.off, aUser.max, name);
    writeField(newHum, newSlotHum + aNick.off, aNick.max, name);
    writeField(newHum, newSlotHum + aAcc.off, aAcc.max, account);
    newHum.writeUInt32LE(hum.full + 1, COUNT_OFF);

    writeBoth(hum, newHum, mir, newMir, true, true, backups);
    invalidate();
    return {
      ok: true,
      backups,
      warnings: warningsFor(sourceKey, gate),
      index: mir.full,
      name,
      account
    };
  }

  // 裁掉 target 之后的所有字节(残条与多出记录),头部记录数同步改写。不共享原 buf 内存。
  function cutTail(lw, target) {
    const out = Buffer.alloc(HEADER_SIZE + target * lw.spec.recordSize);
    lw.buf.copy(out, 0, 0, out.length);
    out.writeUInt32LE(target, COUNT_OFF);
    return out;
  }

  // 对齐修剪:两库都裁到同一记录数。引擎保存先 hum 后 Mir,中断可能只截中一库,
  // 仅剪残条会让两库数量错位,故残条库与其对侧多出的记录(写到一半的角色)一并裁掉。
  function trimTails(params) {
    const sourceKey = sourceOf(params);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, sourceKey);

    const hum = loadForWrite(sourceKey, 'accounts');
    const mir = loadForWrite(sourceKey, 'chars');
    if (hum.tailBytes === 0 && mir.tailBytes === 0) {
      throw httpError('两库均无尾部残条,无需修复', 400);
    }
    const target = Math.min(hum.full, mir.full);
    const humDirty = hum.tailBytes > 0 || hum.full > target;
    const mirDirty = mir.tailBytes > 0 || mir.full > target;
    if (!humDirty && !mirDirty) throw httpError('两库均无尾部残条,无需修复', 400);

    // 每库将丢弃的内容(完整记录名 + 残条可读前缀),供弹窗预览与响应复核
    const dropped = {};
    for (const [key, lw, nameKey] of [['accounts', hum, 'user'], ['chars', mir, 'name']]) {
      const f = fieldOf(key, nameKey);
      const state = { truncated: false, decodeError: false };
      const items = [];
      for (let i = target; i < lw.full; i++) {
        const cur = readStr(lw.buf, HEADER_SIZE + i * lw.spec.recordSize + f.off, f.max, state);
        items.push('#' + i + '「' + cur + '」');
      }
      if (lw.tailBytes > 0) {
        const prefix = readStr(lw.buf, HEADER_SIZE + lw.full * lw.spec.recordSize + f.off, f.max, state);
        items.push('未写完的记录' + (prefix ? '「' + prefix + '…」' : '') + '(' + lw.tailBytes + ' 字节)');
      }
      dropped[key] = items;
    }

    const backups = [];
    if (humDirty) backups.push(backupFile(hum.fullPath));
    if (mirDirty) backups.push(backupFile(mir.fullPath));
    const newHum = humDirty ? cutTail(hum, target) : hum.buf;
    const newMir = mirDirty ? cutTail(mir, target) : mir.buf;
    writeBoth(hum, newHum, mir, newMir, humDirty, mirDirty, backups);
    invalidate();
    return {
      ok: true,
      backups,
      warnings: warningsFor(sourceKey, gate),
      counts: { accounts: target, chars: target },
      dropped
    };
  }

  // 跨数据源合并:把来源库选中的整条记录(72B 索引 + 存档 blob)批量复制追加到目标两库末尾。
  // 改名仅覆写 Mir.name / hum.user / hum.nick 三槽,账号与 blob 一律保持源值。
  function mergeRecords(params) {
    const fromKey = sourceOf({ dir: params.from });
    const toKey = sourceOf({ dir: params.to });
    if (fromKey === toKey) throw httpError('来源与目标是同一个数据源', 400);
    const gate = gateServerRunning();
    if (gate.running) throw httpError(SERVER_PROCESS + ' 正在运行,拒绝写入;请先停止 DBServer 再修改', 423);
    verifyToken(params.token, toKey);
    verifyToken(params.fromToken, fromKey);

    const items = Array.isArray(params.items) ? params.items : [];
    if (!items.length) throw httpError('未选择要合并的角色', 400);

    const toMir = loadForWrite(toKey, 'chars');
    const toHum = loadForWrite(toKey, 'accounts');
    requireStable(toMir);
    requireStable(toHum);
    // 来源库不要求稳定态:残条只影响尾条,full 范围内的记录完好可复制
    const fromMir = loadForWrite(fromKey, 'chars');
    const fromHum = loadForWrite(fromKey, 'accounts');

    const cName = fieldOf('chars', 'name');
    const mAcc = fieldOf('chars', 'account');
    const aUser = fieldOf('accounts', 'user');
    const aNick = fieldOf('accounts', 'nick');
    const aAcc = fieldOf('accounts', 'account');
    const nameCap = Math.min(cName.max, aNick.max) - 1;
    // 账号槽容量取两库较小者(hum max15 / Mir max32)
    const accCap = Math.min(aAcc.max, mAcc.max) - 1;

    const count = items.length;
    if (toMir.full + count > MAX_RECORDS || toHum.full + count > MAX_RECORDS) {
      throw httpError('目标已达最大记录数(' + MAX_RECORDS + '),无法再合并 ' + count + ' 条', 400);
    }

    // 逐项校验;任一项不合法整体拒绝(前端已预检,提交仍错即数据已变化,token 应先拦)
    const plan = [];
    const state = { truncated: false, decodeError: false };
    const seen = new Map();
    for (const item of items) {
      const index = Number(item && item.index);
      if (!Number.isInteger(index) || index < 0 || index >= fromMir.full || index >= fromHum.full) {
        throw httpError('来源记录序号无效(#' + (item && item.index) + '),不能合并未写完的记录', 400);
      }
      const rawName = readStr(fromMir.buf, HEADER_SIZE + index * fromMir.spec.recordSize + cName.off, cName.max, state);
      if (!rawName) throw httpError('来源记录 #' + index + ' 角色名为空,无法合并', 400);
      const rename = item.name != null && String(item.name) !== '' && String(item.name) !== rawName;
      const name = rename ? validateText(item.name, '角色名', nameCap, false) : rawName;
      const dup = findDuplicateName(toMir, cName.off, cName.max, name);
      if (dup >= 0) throw httpError('角色名「' + name + '」在目标数据源已存在(#' + dup + ')', 400);
      const low = name.toLowerCase();
      if (seen.has(low)) throw httpError('角色名「' + name + '」与本次合并的另一项(#' + seen.get(low) + ')重名', 400);
      seen.set(low, index);
      // 账号:目标中已有同名账号属于正常情况(一号多角色),不查重;给了新账号则两库同步改挂
      const hOff = HEADER_SIZE + index * fromHum.spec.recordSize;
      const rawAcc = readStr(fromHum.buf, hOff + aAcc.off, aAcc.max, state);
      const accChange = item.account != null && String(item.account).trim() !== '' && String(item.account) !== rawAcc;
      const acc = accChange ? validateText(item.account, '登录账号', accCap, false) : rawAcc;
      plan.push({
        index,
        name,
        rename,
        acc,
        accChange,
        cOff: HEADER_SIZE + index * fromMir.spec.recordSize,
        aOff: hOff
      });
    }

    const rsMir = fromMir.spec.recordSize;
    const rsHum = fromHum.spec.recordSize;
    const newSlotMir = HEADER_SIZE + toMir.full * toMir.spec.recordSize;
    const newSlotHum = HEADER_SIZE + toHum.full * toHum.spec.recordSize;

    const newMir = Buffer.alloc(toMir.buf.length + rsMir * count);
    toMir.buf.copy(newMir, 0);
    const newHum = Buffer.alloc(toHum.buf.length + rsHum * count);
    toHum.buf.copy(newHum, 0);
    const merged = [];
    plan.forEach((p, i) => {
      const mSlot = newSlotMir + i * rsMir;
      const hSlot = newSlotHum + i * rsHum;
      fromMir.buf.copy(newMir, mSlot, p.cOff, p.cOff + rsMir);
      fromHum.buf.copy(newHum, hSlot, p.aOff, p.aOff + rsHum);
      if (p.rename) {
        writeField(newMir, mSlot + cName.off, cName.max, p.name);
        writeField(newHum, hSlot + aUser.off, aUser.max, p.name);
        writeField(newHum, hSlot + aNick.off, aNick.max, p.name);
      }
      if (p.accChange) {
        writeField(newMir, mSlot + mAcc.off, mAcc.max, p.acc);
        writeField(newHum, hSlot + aAcc.off, aAcc.max, p.acc);
      }
      merged.push({ index: p.index, name: p.name, account: p.accChange ? p.acc : undefined });
    });
    newMir.writeUInt32LE(toMir.full + count, COUNT_OFF);
    newHum.writeUInt32LE(toHum.full + count, COUNT_OFF);

    const backups = [backupFile(toHum.fullPath), backupFile(toMir.fullPath)];
    writeBoth(toHum, newHum, toMir, newMir, true, true, backups);
    invalidate();
    return {
      ok: true,
      backups,
      warnings: warningsFor(toKey, gate),
      merged,
      count
    };
  }

  // 按文件(nameOff/nameMax 指定名字槽)查重,忽略大小写;hum 查用户名、Mir 查角色名共用。
  function findDuplicateName(lw, nameOff, nameMax, name, excludeIndex) {
    const key = name.toLowerCase();
    const state = { truncated: false, decodeError: false };
    for (let i = 0; i < lw.full; i++) {
      if (i === excludeIndex) continue;
      const cur = readStr(lw.buf, HEADER_SIZE + i * lw.spec.recordSize + nameOff, nameMax, state);
      if (cur && cur.toLowerCase() === key) return i;
    }
    return -1;
  }

  function health() {
    let data;
    try {
      data = ensure('fdb');
    } catch (e) {
      return { issues: [], error: e.message };
    }
    return {
      issues: data.issues.map((i) => ({
        severity: i.severity, code: i.code, message: i.message, file: i.file, index: i.index
      })),
      error: ''
    };
  }

  function invalidate() {
    for (const k of Object.keys(caches)) delete caches[k];
    sourcesCache = null;
  }

  return { list, record, health, saveRecord, deleteRecord, cloneRecord, trimTails, mergeRecords, invalidate };
}

module.exports = { create };
