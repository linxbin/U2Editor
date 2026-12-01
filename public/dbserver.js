'use strict';

/* DBServer 账号/角色存档:浏览 + 受控修改(字段编辑/删除/克隆)。
   侧栏二级目录 = 登录账号分组(按 hum.db 登录账号聚合,点击过滤主区);
   主区 = 单张角色表(Mir.db 为主,左联 hum.db 显示登录账号并校验一致性)。
   写入前置条件由后端强制:WooolDBServer 未运行、token/expected 一致、自动备份。 */

const DBSV = {
  data: null,
  stale: true,
  loading: false,
  src: 'fdb',
  navQ: '',
  group: 'all',
  qC: '',
  selected: null,
  edit: false,
  cloning: false,
  mismatchOnly: false,
  maps: null
};

function dbsvEl(id) {
  return document.getElementById(id);
}

function dbsvEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function dbsvBadge(text, cls) {
  return '<span class="mon-sev ' + dbsvEsc(cls) + '">' + dbsvEsc(text) + '</span>';
}

function dbsvFileInfo(f) {
  if (!f.exists) return dbsvBadge('文件不存在', 'error') + ' ' + dbsvEsc(f.path);
  const parts = [dbsvEsc(f.path),
    f.size + ' 字节', '记录 ' + f.recordSize + 'B'];
  if (!f.header.magicOk) parts.push(dbsvBadge('魔数不符', 'warn'));
  if (f.listTruncated) parts.push(dbsvBadge('仅显示前 5000 条', 'warn'));
  if (f.error) parts.push(dbsvBadge(f.error, 'error'));
  return parts.join(' · ');
}

/* hum.db 为「角色名 → 登录账号」索引,Mir.db 为角色存档。按名字左联,联不上再按
   同序号回退(实测两库记录一一对应且顺序一致)。 */
function dbsvBuildIndex(d) {
  const humByName = new Map();
  const humByIndex = new Map();
  for (const r of d.accounts.records) {
    const name = (r.fields.user || '').toLowerCase();
    if (name) humByName.set(name, r);
    humByIndex.set(r.index, r);
  }
  const rows = [];
  const tailIndex = d.chars.totalRecords - 1;
  for (const r of d.chars.records) {
    const name = r.fields.name || '';
    /* 重名会让「按名字联」歧义:同序号的 hum 记录名字一致时优先直联,
       其次按名字左联,最后按同序号兜底(hum/mir 顺序错乱的老存档)。 */
    const byIdx = humByIndex.get(r.index) || null;
    const hum = (byIdx && name && (byIdx.fields.user || '').toLowerCase() === name.toLowerCase())
      ? byIdx
      : (humByName.get(name.toLowerCase()) || byIdx);
    const login = hum ? (hum.fields.account || '') : '';
    const mirAcc = r.fields.account || '';
    let accNote = '';
    if (hum && login && mirAcc) {
      if (login === mirAcc) accNote = '';
      else if (login.toLowerCase() === mirAcc.toLowerCase()) accNote = '大小写不同';
      else accNote = '两库不一致';
    } else if (hum && login && !mirAcc) {
      accNote = 'Mir 无账号';
    } else if (hum && !login && mirAcc) {
      accNote = 'hum 无账号';
    }
    rows.push({
      index: r.index,
      name,
      login,
      mirAcc,
      mapA: r.fields.mapA || '',
      mapB: r.fields.mapB || '',
      aligned: r.aligned,
      truncated: r.truncated,
      tail: d.chars.tailBytes > 0 && r.index === tailIndex,
      accNote,
      hum
    });
  }
  const groups = new Map();
  for (const row of rows) {
    const key = row.login.toLowerCase();
    if (!groups.has(key)) groups.set(key, { account: row.login || '', count: 0, issues: 0 });
    const g = groups.get(key);
    g.count++;
    if (row.accNote) g.issues++;
  }
  const groupList = Array.from(groups.values())
    .sort((a, b) => (b.account ? 1 : 0) - (a.account ? 1 : 0) || b.count - a.count || a.account.localeCompare(b.account));
  const mismatchCount = rows.reduce((n, r) => n + (r.accNote ? 1 : 0), 0);
  return { rows, groups: groupList, mismatchCount, humCount: d.accounts.records.length };
}

function dbsvRenderSummary(d, idx) {
  const box = dbsvEl('dbsvSummary');
  if (!box) return;
  const cards = [
    { label: '角色记录', value: d.summary.chars },
    { label: '登录账号分组', value: idx.groups.length },
    { label: '账号不一致', value: idx.mismatchCount, drill: idx.mismatchCount > 0 ? 'mismatch' : '' },
    { label: '数据源', value: d.sourceLabel }
  ];
  box.innerHTML = '<div class="act-cards hw-cards">' + cards.map((c) =>
    '<div class="act-card' + (c.drill && DBSV.mismatchOnly ? ' selected' : '') + '"' +
    (c.drill ? ' data-dbsv-card="' + c.drill + '" title="点击只看存在账号不一致的角色"' : '') + '><div class="act-card-head"><strong>' + dbsvEsc(c.label) + '</strong></div>' +
    '<div class="hw-num">' + dbsvEsc(c.value) + '</div></div>').join('') + '</div>' +
    '<div class="side-note" style="margin:8px 2px 0;">' + dbsvFileInfo(d.accounts) + '<br>' + dbsvFileInfo(d.chars) + '</div>';
}

function dbsvRenderIssues(d) {
  const box = dbsvEl('dbsvIssues');
  if (!box) return;
  const issues = Array.isArray(d.issues) ? d.issues : [];
  if (!issues.length) {
    box.innerHTML = '';
    return;
  }
  const sevLabel = { error: '错误', warn: '警告', info: '提示' };
  box.innerHTML = '<div class="mon-issues">' + issues.map((it) => {
    const locate = it && it.index != null
      ? '<button type="button" class="btn small" data-dbsv-locate="' + it.index + '" title="跳转到该记录的详情">定位 #' + it.index + '</button>'
      : '';
    return '<div class="mon-issue mpw-issue">' +
      dbsvBadge(sevLabel[it.severity] || it.severity, it.severity) +
      '<div class="mon-issue-body"><div class="mon-issue-msg">' + dbsvEsc(it.message || it) + '</div></div>' +
      locate + '</div>';
  }).join('') + '</div>';
}

function dbsvRenderNav(d, idx) {
  const list = dbsvEl('dbsvNavList');
  const hint = dbsvEl('dbsvListHint');
  if (!list) return;
  const q = DBSV.navQ.trim().toLowerCase();
  const items = [];
  const all = { key: 'all', label: '全部角色', meta: idx.rows.length + ' 个' };
  items.push(all);
  for (const g of idx.groups) {
    const label = g.account || '（无登录账号）';
    if (q && !(label.toLowerCase().includes(q) || g.account.toLowerCase().includes(q))) continue;
    items.push({
      key: g.account.toLowerCase(),
      label,
      meta: g.count + ' 个' + (g.issues ? ' · ' + g.issues + ' 处不一致' : '')
    });
  }
  list.innerHTML = items.map((it) =>
    '<li class="file-item' + (DBSV.group === it.key ? ' active' : '') + '" data-dbsv-group="' + dbsvEsc(it.key) + '">' +
    '<div class="fname">' + dbsvEsc(it.label) + '</div>' +
    '<div class="fmeta">' + dbsvEsc(it.meta) + '</div></li>').join('');
  if (hint) {
    hint.textContent = 'hum.db 是角色 → 登录账号索引,Mir.db 是角色存档;点击分组过滤右侧角色表。';
  }
}

function dbsvRenderChars(d, idx) {
  const box = dbsvEl('dbsvChars');
  const count = dbsvEl('dbsvCharCount');
  if (!box) return;
  if (!d.chars.exists) {
    box.innerHTML = '<div class="mpw-empty">未找到角色库 Mir.db。</div>';
    if (count) count.textContent = '';
    return;
  }
  const q = DBSV.qC.trim().toLowerCase();
  let rows = idx.rows;
  if (DBSV.mismatchOnly) rows = rows.filter((r) => r.accNote);
  if (DBSV.group !== 'all') rows = rows.filter((r) => r.login.toLowerCase() === DBSV.group);
  const html = [];
  for (const r of rows) {
    if (q && !(r.name.toLowerCase().includes(q) || r.login.toLowerCase().includes(q) ||
      r.mirAcc.toLowerCase().includes(q) || r.mapA.toLowerCase().includes(q))) continue;
    const badges = [];
    if (r.accNote) badges.push(dbsvBadge(r.accNote, 'warn'));
    if (!r.aligned) badges.push(dbsvBadge('对齐异常', 'warn'));
    if (r.tail) badges.push(dbsvBadge('不完整', 'warn'));
    html.push('<tr class="dbsv-char-row" data-dbsv-row="' + r.index + '">' +
      '<td><span class="fmeta">#' + r.index + '</span></td>' +
      '<td>' + dbsvEsc(r.name || '（空）') + '</td>' +
      '<td>' + (r.login ? dbsvEsc(r.login) : '<span class="muted">—</span>') + '</td>' +
      '<td>' + (r.mirAcc ? dbsvEsc(r.mirAcc) : '<span class="muted">—</span>') + '</td>' +
      '<td>' + dbsvEsc(r.mapA || '—') + '</td>' +
      '<td>' + badges.join(' ') + '</td></tr>');
  }
  box.innerHTML = html.length
    ? '<table class="tsk-table"><thead><tr><th>记录</th><th>角色名</th><th>登录账号</th><th>所属账号</th><th>地图</th><th>状态</th></tr></thead><tbody>' + html.join('') + '</tbody></table>'
    : '<div class="mpw-empty">没有匹配的角色。</div>';
  if (count) {
    const gname = DBSV.group === 'all' ? '' : ' · 分组「' + DBSV.group + '」';
    const mname = DBSV.mismatchOnly ? ' · 仅账号不一致' : '';
    count.textContent = d.summary.chars + ' 条' + gname + mname + ' · 显示 ' + html.length;
  }
}

function dbsvFormatHex(hexStr) {
  const total = hexStr.length >> 1;
  const lines = [];
  for (let row = 0; row < total; row += 16) {
    const end = Math.min(row + 16, total);
    let hexPart = '';
    let ascii = '';
    for (let i = row; i < end; i++) {
      const b = parseInt(hexStr.substr(i * 2, 2), 16);
      hexPart += (b < 16 ? '0' : '') + b.toString(16) + ' ';
      ascii += (b >= 0x20 && b <= 0x7e) ? String.fromCharCode(b) : '.';
    }
    for (let i = end - row; i < 16; i++) hexPart += '   ';
    lines.push(row.toString(16).toUpperCase().padStart(8, '0') + '  ' + hexPart + ' |' + ascii + '|');
  }
  return lines.join('\n');
}

// 删除/克隆要求文件处于稳定状态(无残条、头部记录数与算术一致);字段编辑不受限。
function dbsvStructStable() {
  const d = DBSV.data;
  if (!d) return false;
  if (d.chars.tailBytes > 0 || d.accounts.tailBytes > 0) return false;
  if (d.chars.header.count != null && d.chars.header.count !== d.chars.totalRecords) return false;
  if (d.accounts.header.count != null && d.accounts.header.count !== d.accounts.totalRecords) return false;
  return true;
}

function dbsvFieldInput(label, key, value, listId) {
  return '<label class="dbsv-fld"><span>' + dbsvEsc(label) + '</span>' +
    '<input type="text" data-dbsv-fld="' + key + '" value="' + dbsvEsc(value) + '" maxlength="16" autocomplete="off"' +
    (listId ? ' list="' + listId + '"' : '') + '></label>';
}

function dbsvMapOptions() {
  if (!Array.isArray(DBSV.maps)) return '';
  return DBSV.maps.map((m) =>
    '<option value="' + dbsvEsc(m.value) + '">' + dbsvEsc(m.label || '') + '</option>').join('');
}

// 实时校验编辑/克隆表单的角色名:空名、首尾空白、与库内重名(编辑排除自身,克隆含模板)。
function dbsvValidateNameLive() {
  const warn = dbsvEl('dbsvNameWarn');
  const detail = dbsvEl('dbsvDetail');
  if (!warn || !detail || !DBSV.selected || !DBSV.selected.data) return;
  const input = detail.querySelector('[data-dbsv-fld="name"]');
  if (!input) return;
  const rec = DBSV.selected.data;
  const value = input.value;
  const exclude = DBSV.cloning ? -1 : rec.index;
  let msg = '';
  let level = 'warn';
  if (!value.trim()) {
    msg = DBSV.cloning ? '请输入新角色名。' : '角色名不能为空。';
  } else if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    msg = '角色名不能包含控制字符或以空白开头/结尾。';
    level = 'err';
  } else {
    let dup = -1;
    const key = value.toLowerCase();
    for (const r of DBSV.data.chars.records) {
      const name = r.fields.name || '';
      if (name && name.toLowerCase() === key && r.index !== exclude) { dup = r.index; break; }
    }
    if (dup >= 0) {
      msg = '角色名与 #' + dup + ' 重复(忽略大小写),保存会被拒绝。';
      level = 'err';
    }
  }
  warn.textContent = msg;
  warn.hidden = !msg;
  warn.className = 'dbsv-name-warn' + (msg ? ' ' + level : '');
  const saveBtn = dbsvEl(DBSV.cloning ? 'btnDbsvCloneSave' : 'btnDbsvSave');
  if (saveBtn) saveBtn.disabled = !!msg;
}

function dbsvRenderDetail() {
  const box = dbsvEl('dbsvDetail');
  if (!box) return;
  if (!DBSV.selected || !DBSV.selected.data) {
    box.innerHTML = '';
    return;
  }
  const rec = DBSV.selected.data;
  const labelMap = {
    user: '用户名', nick: '用户名副本', account: rec.file === 'chars' ? '所属账号' : '登录账号',
    name: '角色名', mapA: '地图 A', mapB: '地图 B'
  };
  const stable = dbsvStructStable();
  const actions = rec.file === 'chars' ? (
    (DBSV.edit ? '' : '<button class="btn small" id="btnDbsvEdit">编辑</button>') +
    '<button class="btn small" id="btnDbsvClone"' + (stable ? '' : ' disabled title="文件存在未写完的记录,暂不能克隆"') + '>克隆</button>' +
    '<button class="btn small danger" id="btnDbsvDelete"' + (stable ? '' : ' disabled title="文件存在未写完的记录,暂不能删除"') + '>删除</button>'
  ) : '';
  const parts = [];
  const body = [];
  if (DBSV.edit && rec.file === 'chars') {
    const f = rec.fields;
    body.push('<div class="dbsv-form">' +
      dbsvFieldInput('角色名', 'name', f.name || '') +
      '<div class="dbsv-name-warn" id="dbsvNameWarn" hidden></div>' +
      dbsvFieldInput('地图 A', 'mapA', f.mapA || '', 'dbsvMapList') +
      dbsvFieldInput('地图 B', 'mapB', f.mapB || '', 'dbsvMapList') +
      dbsvFieldInput('登录账号', 'account', f.account || '') +
      '<datalist id="dbsvMapList">' + dbsvMapOptions() + '</datalist>' +
      '<div class="dbsv-form-actions"><button class="btn small primary" id="btnDbsvSave">保存修改</button>' +
      '<button class="btn small" id="btnDbsvCancelEdit">取消</button></div>' +
      '<div class="fmeta">改名会同步更新 hum.db 的用户名与副本,改登录账号会同步两库;未解析的存档数据不会改动。地图输入框可从下拉选择已注册的地图编号。</div></div>');
  } else {
    const fieldRows = Object.keys(rec.fields).map((k) =>
      '<tr><td>' + dbsvEsc(labelMap[k] || k) + '</td><td>' + dbsvEsc(rec.fields[k] || '（空）') + '</td></tr>').join('');
    body.push('<table class="tsk-table dbsv-detail-table"><tbody>' + fieldRows + '</tbody></table>');
  }
  if (rec.strings && rec.strings.length) {
    const items = rec.strings.map((s) =>
      '<div class="dbsv-str"><span class="dbsv-str-off">+0x' +
      s.offset.toString(16).toUpperCase().padStart(4, '0') +
      '</span><span class="dbsv-str-text">' + dbsvEsc(s.text) + '</span></div>').join('');
    body.push('<div class="dbsv-strs"><div class="dbsv-strs-head">可见字符串 · ' + rec.strings.length +
      ' 处<span class="fmeta">自动扫描记录内的 GBK / ASCII 文本</span></div><div class="dbsv-str-list">' +
      items + '</div></div>');
  }
  body.push('<div class="dbsv-hexbar"><button class="btn small" id="btnDbsvHex" type="button">显示完整二进制（' +
    rec.length + ' B）</button><pre class="dbsv-hex hidden" id="dbsvHexBox"></pre></div>');
  parts.push('<div class="tsk-section"><div class="tsk-section-head"><h4>' + dbsvEsc(rec.label) +
    ' · 记录 #' + rec.index + '</h4>' +
    '<span class="fmeta">偏移 ' + rec.offset + ' · 长度 ' + rec.length + 'B</span>' +
    (rec.truncated ? ' ' + dbsvBadge('尾部不完整', 'warn') : '') +
    '<div class="spacer"></div>' + actions +
    '<button class="btn small" id="btnDbsvCloseDetail">关闭</button></div>' +
    body.join('') + '</div>');
  if (DBSV.selected.hum) {
    const hum = DBSV.selected.hum;
    const humRows = Object.keys(hum.fields).map((k) =>
      '<tr><td>' + dbsvEsc(labelMap[k] || k) + '</td><td>' + dbsvEsc(hum.fields[k] || '（空）') + '</td></tr>').join('');
    parts.push('<div class="tsk-section"><div class="tsk-section-head"><h4>对应 hum.db 索引记录 · #' +
      hum.index + '</h4><span class="fmeta">' + dbsvEsc(hum.label) + '</span></div>' +
      '<table class="tsk-table dbsv-detail-table"><tbody>' + humRows + '</tbody></table></div>');
  }
  if (DBSV.cloning && rec.file === 'chars') {
    const f = rec.fields;
    parts.push('<div class="tsk-section"><div class="tsk-section-head"><h4>克隆新角色</h4>' +
      '<span class="fmeta">以 #' + rec.index + '「' + dbsvEsc(rec.fields.name) + '」为模板</span></div>' +
      '<div class="dbsv-form">' +
      dbsvFieldInput('新角色名', 'name', '') +
      '<div class="dbsv-name-warn" id="dbsvNameWarn" hidden></div>' +
      dbsvFieldInput('登录账号', 'account', f.account || '') +
      '<div class="dbsv-form-actions"><button class="btn small primary" id="btnDbsvCloneSave">创建角色</button>' +
      '<button class="btn small" id="btnDbsvCloneCancel">取消</button></div>' +
      '<div class="fmeta">复制模板记录的全部存档数据(装备/技能等一并复制),仅改名字与登录账号,追加到两库末尾。</div></div></div>');
  }
  box.innerHTML = parts.join('');
  dbsvValidateNameLive();
}

function dbsvRender() {
  const d = DBSV.data;
  if (!d) return;
  const idx = dbsvBuildIndex(d);
  dbsvRenderSummary(d, idx);
  dbsvRenderIssues(d);
  dbsvRenderDetail();
  dbsvRenderNav(d, idx);
  dbsvRenderChars(d, idx);
  const meta = dbsvEl('dbsvMeta');
  if (meta) {
    meta.textContent = d.sourceLabel + ' · 角色 ' + d.summary.chars + ' 条 · 登录账号分组 ' + idx.groups.length + ' 个 · ' + d.baseDir;
  }
  const srcGroup = dbsvEl('dbsvSrcGroup');
  if (srcGroup) {
    for (const btn of srcGroup.querySelectorAll('[data-dbsv-src]')) {
      btn.classList.toggle('active', btn.dataset.dbsvSrc === DBSV.src);
    }
  }
}

// 地图编号建议:拉一次全量地图列表(编号 → 名称),缓存进 DBSV.maps;
// 已打开的编辑表单直接补 datalist 内容,不打断正在输入的值。
async function dbsvEnsureMaps() {
  if (Array.isArray(DBSV.maps)) return;
  try {
    const d = await api('/api/config/maps');
    DBSV.maps = (d.maps || []).map((m) => ({ value: m.map, label: m.name || '' }));
  } catch (e) {
    DBSV.maps = [];
  }
  const dl = dbsvEl('dbsvMapList');
  if (dl) dl.innerHTML = dbsvMapOptions();
}

async function dbsvLoad(refresh) {
  if (DBSV.loading) return;
  DBSV.loading = true;
  const meta = dbsvEl('dbsvMeta');
  if (meta) meta.textContent = '正在读取存档…';
  try {
    const qs = '?dir=' + encodeURIComponent(DBSV.src) + (refresh ? '&refresh=1' : '');
    DBSV.data = await api('/api/config/dbserver' + qs);
    DBSV.selected = null;
    DBSV.edit = false;
    DBSV.cloning = false;
    DBSV.mismatchOnly = false;
    DBSV.stale = false;
    dbsvRender();
    dbsvEnsureMaps();
  } finally {
    DBSV.loading = false;
  }
}

function dbsvToastResult(res, prefix) {
  let msg = prefix;
  if (res.backups && res.backups.length) msg += '\n备份:' + res.backups.join('\n');
  if (res.warnings && res.warnings.length) msg += '\n' + res.warnings.join('\n');
  toast(msg, 'ok');
}

async function dbsvWriteError(e) {
  const extra = e && e.data && e.data.backup ? '\n' + (Array.isArray(e.data.backup) ? e.data.backup.join('\n') : e.data.backup) : '';
  if (e && e.status === 423) {
    toast('写入被拒绝:' + e.message + extra, 'err');
  } else if (e && e.status === 409) {
    toast(e.message + '\n正在重新加载最新数据。', 'warn');
    DBSV.edit = false;
    DBSV.cloning = false;
    await dbsvLoad(true);
  } else {
    toast((e && e.message ? e.message : '操作失败') + extra, 'err');
  }
}

async function dbsvSaveEdits() {
  const rec = DBSV.selected && DBSV.selected.data;
  if (!rec || rec.file !== 'chars') return;
  const box = dbsvEl('dbsvDetail');
  const changes = {};
  if (box) {
    for (const input of box.querySelectorAll('[data-dbsv-fld]')) {
      changes[input.dataset.dbsvFld] = input.value;
    }
  }
  const hum = DBSV.selected.hum;
  const expected = { name: rec.fields.name, mapA: rec.fields.mapA, mapB: rec.fields.mapB, account: rec.fields.account };
  if (hum) { expected.user = hum.fields.user; expected.nick = hum.fields.nick; }
  try {
    const res = await api('/api/config/dbserver/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: DBSV.src, index: rec.index, changes, expected, token: DBSV.data ? DBSV.data.token : '' })
    });
    DBSV.edit = false;
    dbsvToastResult(res, '已保存修改。');
    await dbsvLoad(true);
    await dbsvOpenRecord('chars', rec.index);
  } catch (e) {
    await dbsvWriteError(e);
  }
}

async function dbsvDoClone() {
  const rec = DBSV.selected && DBSV.selected.data;
  if (!rec || rec.file !== 'chars') return;
  const box = dbsvEl('dbsvDetail');
  let name = '';
  let account = '';
  if (box) {
    for (const input of box.querySelectorAll('[data-dbsv-fld]')) {
      if (input.dataset.dbsvFld === 'name') name = input.value;
      if (input.dataset.dbsvFld === 'account') account = input.value;
    }
  }
  try {
    const res = await api('/api/config/dbserver/clone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: DBSV.src, index: rec.index, name, account, token: DBSV.data ? DBSV.data.token : '' })
    });
    DBSV.cloning = false;
    dbsvToastResult(res, '已创建角色「' + res.name + '」(#' + res.index + ')。');
    await dbsvLoad(true);
    await dbsvOpenRecord('chars', res.index);
  } catch (e) {
    await dbsvWriteError(e);
  }
}

async function dbsvDoDelete() {
  const rec = DBSV.selected && DBSV.selected.data;
  if (!rec || rec.file !== 'chars') return;
  const name = rec.fields.name || ('#' + rec.index);
  const ok = window.uiConfirm ? await window.uiConfirm({
    title: '删除角色',
    message: '将永久删除角色「' + name + '」(#' + rec.index + ')。',
    sections: [{
      title: '将同时移除',
      lines: [
        'Mir.db 角色记录 #' + rec.index,
        'hum.db 对应索引记录 #' + rec.index,
        '登录账号「' + (rec.fields.account || '无') + '」与本角色的绑定'
      ]
    }],
    note: '删除前会自动备份两个文件到同级「备份/」目录,后续记录会前移。此操作不可撤销。',
    danger: true,
    okText: '确认删除',
    cancelText: '取消'
  }) : window.confirm('确认删除角色「' + name + '」?');
  if (!ok) return;
  try {
    const res = await api('/api/config/dbserver/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: DBSV.src, index: rec.index, expected: { name: rec.fields.name }, token: DBSV.data ? DBSV.data.token : '' })
    });
    dbsvToastResult(res, '已删除角色「' + name + '」(#' + rec.index + ')。');
    await dbsvLoad(true);
  } catch (e) {
    await dbsvWriteError(e);
  }
}

async function dbsvOpenRecord(file, index) {
  try {
    const base = '/api/config/dbserver/record?dir=' + encodeURIComponent(DBSV.src) +
      '&file=' + encodeURIComponent(file) + '&index=' + encodeURIComponent(index);
    const data = await api(base);
    let hum = null;
    if (file === 'chars') {
      try {
        hum = await api('/api/config/dbserver/record?dir=' + encodeURIComponent(DBSV.src) +
          '&file=accounts&index=' + encodeURIComponent(index));
      } catch (e) {
        hum = null;
      }
    }
    DBSV.selected = { file, index, data, hum };
    DBSV.edit = false;
    DBSV.cloning = false;
    dbsvRenderDetail();
    const detail = dbsvEl('dbsvDetail');
    if (detail) detail.scrollIntoView({ block: 'nearest' });
  } catch (e) {
    if (typeof toast === 'function') toast('读取记录失败：' + e.message, 'err');
  }
}

function dbsvBind() {
  const reload = dbsvEl('btnDbsvReload');
  if (reload) {
    reload.addEventListener('click', () => {
      dbsvLoad(true).catch((e) => {
        if (typeof toast === 'function') toast('重新加载失败：' + e.message, 'err');
      });
    });
  }
  const srcGroup = dbsvEl('dbsvSrcGroup');
  if (srcGroup) {
    srcGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dbsv-src]');
      if (!btn || btn.dataset.dbsvSrc === DBSV.src) return;
      DBSV.src = btn.dataset.dbsvSrc;
      DBSV.selected = null;
      DBSV.group = 'all';
      dbsvLoad(true).catch((err) => {
        if (typeof toast === 'function') toast('切换数据源失败：' + err.message, 'err');
      });
    });
  }
  const summaryBox = dbsvEl('dbsvSummary');
  if (summaryBox) {
    summaryBox.addEventListener('click', (e) => {
      const card = e.target.closest('[data-dbsv-card]');
      if (!card || card.dataset.dbsvCard !== 'mismatch') return;
      DBSV.mismatchOnly = !DBSV.mismatchOnly;
      if (DBSV.data) {
        const idx = dbsvBuildIndex(DBSV.data);
        dbsvRenderSummary(DBSV.data, idx);
        dbsvRenderChars(DBSV.data, idx);
      }
    });
  }
  const issuesBox = dbsvEl('dbsvIssues');
  if (issuesBox) {
    issuesBox.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dbsv-locate]');
      if (!btn) return;
      dbsvOpenRecord('chars', Number(btn.dataset.dbsvLocate)).catch(() => {});
    });
  }
  const nav = dbsvEl('dbsvNavList');
  if (nav) {
    nav.addEventListener('click', (e) => {
      const item = e.target.closest('[data-dbsv-group]');
      if (!item) return;
      const group = item.dataset.dbsvGroup;
      if (group === DBSV.group) return;
      DBSV.group = group;
      DBSV.selected = null;
      DBSV.edit = false;
      DBSV.cloning = false;
      if (DBSV.data) dbsvRender();
    });
  }
  const navFilter = dbsvEl('dbsvNavFilter');
  if (navFilter) {
    navFilter.addEventListener('input', () => {
      DBSV.navQ = navFilter.value;
      if (DBSV.data) dbsvRenderNav(DBSV.data, dbsvBuildIndex(DBSV.data));
    });
  }
  const filterC = dbsvEl('dbsvCharFilter');
  if (filterC) {
    filterC.addEventListener('input', () => {
      DBSV.qC = filterC.value;
      if (DBSV.data) dbsvRenderChars(DBSV.data, dbsvBuildIndex(DBSV.data));
    });
  }
  const chars = dbsvEl('dbsvChars');
  if (chars) {
    chars.addEventListener('click', (e) => {
      const row = e.target.closest('[data-dbsv-row]');
      if (row) dbsvOpenRecord('chars', row.dataset.dbsvRow).catch(() => {});
    });
  }
  const detail = dbsvEl('dbsvDetail');
  if (detail) {
    detail.addEventListener('input', (e) => {
      if (e.target.matches('[data-dbsv-fld="name"]')) dbsvValidateNameLive();
    });
    detail.addEventListener('click', (e) => {
      if (e.target.closest('#btnDbsvCloseDetail')) {
        DBSV.selected = null;
        DBSV.edit = false;
        DBSV.cloning = false;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvHex')) {
        const btn = dbsvEl('btnDbsvHex');
        const box = dbsvEl('dbsvHexBox');
        if (!btn || !box || !DBSV.selected || !DBSV.selected.data) return;
        if (box.classList.contains('hidden')) {
          if (!box.textContent) box.textContent = dbsvFormatHex(DBSV.selected.data.hex);
          box.classList.remove('hidden');
          btn.textContent = '收起二进制';
        } else {
          box.classList.add('hidden');
          btn.textContent = '显示完整二进制（' + DBSV.selected.data.length + ' B）';
        }
        return;
      }
      if (e.target.closest('#btnDbsvEdit')) {
        DBSV.edit = !DBSV.edit;
        DBSV.cloning = false;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvCancelEdit')) {
        DBSV.edit = false;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvSave')) {
        dbsvSaveEdits();
        return;
      }
      if (e.target.closest('#btnDbsvClone')) {
        DBSV.cloning = true;
        DBSV.edit = false;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvCloneCancel')) {
        DBSV.cloning = false;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvCloneSave')) {
        dbsvDoClone();
        return;
      }
      if (e.target.closest('#btnDbsvDelete')) {
        dbsvDoDelete();
      }
    });
  }
}

async function openDbsvView() {
  if (S.mode !== 'dbsv' && typeof confirmDiscard === 'function' && !(await confirmDiscard())) return;
  S.mode = 'dbsv';
  if (typeof hideAllViews === 'function') hideAllViews();
  const view = dbsvEl('dbsvView');
  if (view) view.classList.remove('hidden');
  if (window.showSideTab) window.showSideTab('dbsv');
  try {
    if (!DBSV.data || DBSV.stale) await dbsvLoad();
    else dbsvRender();
  } catch (e) {
    if (typeof toast === 'function') toast('加载账号与角色失败：' + e.message, 'err');
  }
}

window.openDbsvView = openDbsvView;
window.hideDbsvView = () => {
  const view = dbsvEl('dbsvView');
  if (view) view.classList.add('hidden');
};
window.refreshDbsvState = () => {
  DBSV.stale = true;
};

dbsvBind();
