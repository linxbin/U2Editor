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
  viewTab: 'data',
  navQ: '',
  group: 'all',
  qC: '',
  selected: null,
  edit: null,
  cloning: false,
  tab: 'info',
  mismatchOnly: false,
  maps: null,
  merge: null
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
    '<div class="hw-num">' + dbsvEsc(c.value) + '</div></div>').join('') + '</div>';
}

function dbsvRenderHealth(d) {
  const badge = dbsvEl('dbsvHealthBadge');
  const stats = dbsvEl('dbsvHealthStats');
  const box = dbsvEl('dbsvHealthList');
  if (!stats || !box) return;
  const issues = Array.isArray(d.issues) ? d.issues : [];
  const counts = { error: 0, warn: 0, info: 0 };
  for (const it of issues) counts[it && it.severity] = (counts[it && it.severity] || 0) + 1;
  if (badge) {
    badge.innerHTML = (counts.error ? '<span class="work-issue err">' + counts.error + '</span>' : '') +
      (counts.warn ? '<span class="work-issue">' + counts.warn + '</span>' : '');
  }
  const files = '<div class="fmeta dbsv-health-files">' + dbsvFileInfo(d.accounts) + '<br>' + dbsvFileInfo(d.chars) + '</div>';
  if (!issues.length) {
    stats.innerHTML = files;
    box.innerHTML = '<div class="mpw-empty">没有发现账号与角色存档问题。</div>';
    return;
  }
  stats.innerHTML = '<div class="dbsv-health-note">' + issues.length + ' 项检查结果 · ' +
    counts.error + ' 错误 / ' + counts.warn + ' 警告 / ' + counts.info + ' 提示</div>' + files;
  const tailCount = ((d.accounts && d.accounts.tailBytes > 0) ? 1 : 0) + ((d.chars && d.chars.tailBytes > 0) ? 1 : 0);
  const fixBar = tailCount > 0
    ? '<div class="dbsv-fix-bar"><span>检测到未写完的尾部残条(两库' + (tailCount === 2 ? '均有' : '其中之一有') + '),删除/克隆暂不可用。可对齐修剪两库尾部到同一记录数,修剪前会列出将丢弃的内容。</span>' +
      '<button type="button" class="btn small primary" data-dbsv-trim>对齐修复</button></div>'
    : '';
  const sevLabel = { error: '错误', warn: '警告', info: '提示' };
  box.innerHTML = fixBar + issues.map((it) => {
    const locate = it && it.index != null
      ? '<button type="button" class="btn small" data-dbsv-locate="' + it.index + '" title="跳转到该记录的详情">定位 #' + it.index + '</button>'
      : '';
    return '<div class="mon-issue mpw-issue">' +
      dbsvBadge(sevLabel[it.severity] || it.severity, it.severity) +
      '<div class="mon-issue-body"><div class="mon-issue-msg">' + dbsvEsc(it.message || it) + '</div></div>' +
      locate + '</div>';
  }).join('');
}

function dbsvRenderViewTabs() {
  document.querySelectorAll('#dbsvTabs [data-dbsv-view-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dbsvViewTab === DBSV.viewTab);
  });
  const panes = { data: 'dbsvDataPane', health: 'dbsvHealthPane' };
  Object.keys(panes).forEach((key) => {
    const el = dbsvEl(panes[key]);
    if (el) el.classList.toggle('hidden', key !== DBSV.viewTab);
  });
}

function dbsvSelectViewTab(tab) {
  if (tab !== 'data' && tab !== 'health') return;
  if (DBSV.merge) dbsvCloseMerge();
  if (DBSV.viewTab === tab) return;
  DBSV.viewTab = tab;
  dbsvRenderViewTabs();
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

// 实时校验编辑/克隆表单的名字字段:空值、首尾空白、与库内重名(编辑排除自身,克隆含模板)。
// Mir 区编辑校验角色名,hum 区编辑校验 hum 用户名。
function dbsvValidateNameLive() {
  const warn = dbsvEl('dbsvNameWarn');
  const detail = dbsvEl('dbsvDetail');
  if (!warn || !detail || !DBSV.selected || !DBSV.selected.data) return;
  const rec = DBSV.selected.data;
  const isHum = DBSV.edit === 'hum';
  const label = isHum ? '用户名' : '角色名';
  const input = detail.querySelector('[data-dbsv-fld="' + (isHum ? 'user' : 'name') + '"]');
  if (!input) return;
  const value = input.value;
  const exclude = DBSV.cloning ? -1 : rec.index;
  let msg = '';
  let level = 'warn';
  if (!value.trim()) {
    msg = DBSV.cloning ? '请输入新角色名。' : (label + '不能为空。');
  } else if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    msg = label + '不能包含控制字符或以空白开头/结尾。';
    level = 'err';
  } else {
    let dup = -1;
    const key = value.toLowerCase();
    const recs = isHum ? DBSV.data.accounts.records : DBSV.data.chars.records;
    const fld = isHum ? 'user' : 'name';
    for (const r of recs) {
      const name = r.fields[fld] || '';
      if (name && name.toLowerCase() === key && r.index !== exclude) { dup = r.index; break; }
    }
    if (dup >= 0) {
      msg = label + '与 #' + dup + ' 重复(忽略大小写),保存会被拒绝。';
      level = 'err';
    }
  }
  warn.textContent = msg;
  warn.hidden = !msg;
  warn.className = 'dbsv-name-warn' + (msg ? ' ' + level : '');
  const saveBtn = dbsvEl(DBSV.cloning ? 'btnDbsvCloneSave' : 'btnDbsvSave');
  if (saveBtn) saveBtn.disabled = !!msg;
}

function dbsvBlobPane(blob) {
  const savedAt = blob.savedAt
    ? new Date(blob.savedAt).toLocaleString('zh-CN', { hour12: false })
    : '(未解析)';
  const stats = [
    ['等级', blob.level + ' 级'],
    ['金币', Number(blob.gold).toLocaleString('zh-CN')],
    ['生命', blob.hp + ' / ' + blob.maxHp],
    ['魔法', blob.mp + ' / ' + blob.maxMp],
    ['下线坐标', blob.x + ', ' + blob.y],
    ['最后保存', savedAt]
  ].map(([k, v]) => '<div class="dbsv-blob-stat"><span class="dbsv-blob-k">' + dbsvEsc(k) +
    '</span><span>' + dbsvEsc(v) + '</span></div>').join('');
  const itemRow = (it, slotLabel) =>
    '<tr><td>' + dbsvEsc(slotLabel) + '</td><td>' + (it.name ? dbsvEsc(it.name) : '#' + it.wIndex + dbsvBadge('未知物品', 'warn')) + '</td><td>' +
    (it.duraMax ? it.dura + ' / ' + it.duraMax : '-') + '</td><td class="muted">' +
    (it.makeIndex ? it.makeIndex.toString(16).toUpperCase() : '-') + '</td></tr>';
  const parts = [];
  const bySlot = new Map(blob.items.map((it) => [it.slot, it]));
  const equips = [];
  for (let s = 0; s < 13; s++) equips.push(bySlot.get(s) || null);
  const equipRows = equips.map((it, s) => it
    ? itemRow(it, '#' + s)
    : '<tr><td>#' + s + '</td><td class="muted">(空)</td><td>-</td><td class="muted">-</td></tr>').join('');
  const itemTable = (rows) =>
    '<table class="tsk-table"><thead><tr><th>槽位</th><th>物品</th><th>持久</th><th>MakeIndex</th></tr></thead><tbody>' +
    rows + '</tbody></table>';
  parts.push('<div class="dbsv-pane-head"><h4>装备</h4><span class="fmeta">' +
    blob.items.filter((i) => i.area === 'equip').length + ' / 13 位</span></div>' +
    itemTable(equipRows));
  for (const [area, label] of [['bag', '背包'], ['extra', '扩展槽位(仓库 / 寄售等)']]) {
    const rows = blob.items.filter((i) => i.area === area).map((i) => itemRow(i, '#' + i.slot)).join('');
    if (!rows) continue;
    parts.push('<div class="dbsv-pane-head"><h4>' + label + '</h4><span class="fmeta">' +
      blob.items.filter((i) => i.area === area).length + ' 件</span></div>' + itemTable(rows));
  }
  return '<div class="dbsv-pane-note">Mir.db 存档解析 · 等级 / 金币为逆向推断,如与游戏内不符请反馈</div>' +
    '<div class="dbsv-blob-stats">' + stats + '</div>' + parts.join('');
}

function dbsvRenderDetail() {
  const box = dbsvEl('dbsvDetail');
  if (!box) return;
  if (!DBSV.selected || !DBSV.selected.data) {
    box.innerHTML = '';
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const rec = DBSV.selected.data; // 详情恒以角色(chars)为主体
  const stable = dbsvStructStable();
  const MIR_LABELS = { name: '角色名', mapA: '地图 A', mapB: '地图 B', account: '所属账号' };
  const HUM_LABELS = { user: '用户名', nick: '用户名副本', account: '登录账号' };
  const hasBlob = !!rec.blob;
  if (DBSV.tab !== 'info' && DBSV.tab !== 'raw' && !(DBSV.tab === 'blob' && hasBlob)) DBSV.tab = 'info';

  // 基本信息 pane:Mir 区块与 hum 区块同级,各自带编辑按钮(表格原地变表单,互斥编辑)
  const info = [];
  info.push('<div class="dbsv-pane-head"><h4>角色库 Mir.db · 记录 #' + rec.index + '</h4>' +
    '<span class="fmeta">偏移 ' + rec.offset + ' · 长度 ' + rec.length + 'B' +
    (rec.truncated ? ' · ' + dbsvBadge('尾部不完整', 'warn') : '') + '</span>' +
    '<div class="spacer"></div>' +
    (DBSV.edit === 'mir' ? '' : '<button class="btn small" data-dbsv-edit="mir">编辑</button>') + '</div>');
  if (DBSV.edit === 'mir') {
    const f = rec.fields;
    info.push('<div class="dbsv-form">' +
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
      '<tr><td>' + dbsvEsc(MIR_LABELS[k] || k) + '</td><td>' + dbsvEsc(rec.fields[k] || '（空）') + '</td></tr>').join('');
    info.push('<table class="tsk-table dbsv-detail-table"><tbody>' + fieldRows + '</tbody></table>');
  }
  const hum = DBSV.selected.hum;
  if (hum) {
    info.push('<div class="dbsv-pane-head"><h4>对应 hum.db 索引记录 · #' + hum.index + '</h4>' +
      '<span class="fmeta">偏移 ' + hum.offset + ' · 长度 ' + hum.length + 'B</span>' +
      '<div class="spacer"></div>' +
      (DBSV.edit === 'hum' ? '' : '<button class="btn small" data-dbsv-edit="hum">编辑</button>') + '</div>');
    if (DBSV.edit === 'hum') {
      const f = hum.fields;
      info.push('<div class="dbsv-form">' +
        dbsvFieldInput('用户名', 'user', f.user || '') +
        '<div class="dbsv-name-warn" id="dbsvNameWarn" hidden></div>' +
        dbsvFieldInput('用户名副本', 'nick', f.nick || '') +
        dbsvFieldInput('登录账号', 'account', f.account || '') +
        '<div class="dbsv-form-actions"><button class="btn small primary" id="btnDbsvSave">保存修改</button>' +
        '<button class="btn small" id="btnDbsvCancelEdit">取消</button></div>' +
        '<div class="fmeta">直接修改 hum.db 索引记录,不会同步 Mir.db,用于修复两库不一致(如体检中的「用户名与角色名不一致」)。用户名需全库唯一;用户名副本是引擎保存时的冗余备份,一般与用户名相同。</div></div>');
    } else {
      const humRows = Object.keys(hum.fields).map((k) =>
        '<tr><td>' + dbsvEsc(HUM_LABELS[k] || k) + '</td><td>' + dbsvEsc(hum.fields[k] || '（空）') + '</td></tr>').join('');
      info.push('<table class="tsk-table dbsv-detail-table"><tbody>' + humRows + '</tbody></table>');
    }
  } else {
    info.push('<div class="dbsv-pane-head"><h4>对应 hum.db 索引记录</h4></div>' +
      '<div class="fmeta">hum.db 无同序号记录(孤儿索引,或两库记录数不一致),无法编辑。</div>');
  }
  if (DBSV.cloning) {
    const f = rec.fields;
    info.push('<div class="dbsv-pane-head" id="dbsvCloneHead"><h4>克隆新角色</h4>' +
      '<span class="fmeta">以 #' + rec.index + '「' + dbsvEsc(rec.fields.name) + '」为模板</span></div>' +
      '<div class="dbsv-form">' +
      dbsvFieldInput('新角色名', 'name', '') +
      '<div class="dbsv-name-warn" id="dbsvNameWarn" hidden></div>' +
      dbsvFieldInput('登录账号', 'account', f.account || '') +
      '<div class="dbsv-form-actions"><button class="btn small primary" id="btnDbsvCloneSave">创建角色</button>' +
      '<button class="btn small" id="btnDbsvCloneCancel">取消</button></div>' +
      '<div class="fmeta">复制模板记录的全部存档数据(装备/技能等一并复制),仅改名字与登录账号,追加到两库末尾。</div></div>');
  }

  // 存档数据 pane
  const blobHtml = hasBlob ? dbsvBlobPane(rec.blob) : '';

  // 字符串与二进制 pane
  const raw = [];
  if (rec.strings && rec.strings.length) {
    const items = rec.strings.map((s) =>
      '<div class="dbsv-str"><span class="dbsv-str-off">+0x' +
      s.offset.toString(16).toUpperCase().padStart(4, '0') +
      '</span><span class="dbsv-str-text">' + dbsvEsc(s.text) + '</span></div>').join('');
    raw.push('<div class="dbsv-strs"><div class="dbsv-strs-head">可见字符串 · ' + rec.strings.length +
      ' 处<span class="fmeta">自动扫描记录内的 GBK / ASCII 文本</span></div><div class="dbsv-str-list">' +
      items + '</div></div>');
  } else {
    raw.push('<div class="fmeta">未扫描到可读文本。</div>');
  }
  raw.push('<div class="dbsv-hexbar"><button class="btn small" id="btnDbsvHex" type="button">显示完整二进制（' +
    rec.length + ' B）</button><pre class="dbsv-hex hidden" id="dbsvHexBox"></pre></div>');

  const tabs = [
    ['info', '基本信息'],
    ...(hasBlob ? [['blob', '存档数据']] : []),
    ['raw', '字符串与二进制']
  ];
  const panes = [
    ['info', info.join('')],
    ...(hasBlob ? [['blob', blobHtml]] : []),
    ['raw', raw.join('')]
  ];
  box.innerHTML = '<div class="tsk-section dbsv-detail">' +
    '<div class="dbsv-detail-head">' +
      '<div class="seg dbsv-detail-tabs">' + tabs.map(([k, label]) =>
        '<button class="btn small' + (DBSV.tab === k ? ' active' : '') + '" data-dbsv-tab="' + k + '">' + label + '</button>'
      ).join('') + '</div>' +
      '<div class="spacer"></div>' +
      '<button class="btn small" id="btnDbsvClone"' + (stable ? '' : ' disabled title="文件存在未写完的记录,暂不能克隆;可在「配置体检」中对齐修复"') + '>克隆</button>' +
      '<button class="btn small danger" id="btnDbsvDelete"' + (stable ? '' : ' disabled title="文件存在未写完的记录,暂不能删除;可在「配置体检」中对齐修复"') + '>删除</button>' +
      '<button class="btn small" id="btnDbsvCloseDetail">关闭</button>' +
    '</div>' +
    '<div class="dbsv-detail-body">' + panes.map(([k, html]) =>
      '<div class="dbsv-detail-pane" data-dbsv-pane="' + k + '"' + (DBSV.tab === k ? '' : ' hidden') + '>' + html + '</div>'
    ).join('') + '</div>' +
    '</div>';
  dbsvValidateNameLive();
}

function dbsvRender() {
  const d = DBSV.data;
  if (!d) return;
  const idx = dbsvBuildIndex(d);
  dbsvRenderViewTabs();
  dbsvRenderSummary(d, idx);
  dbsvRenderHealth(d);
  dbsvRenderDetail();
  dbsvRenderNav(d, idx);
  dbsvRenderChars(d, idx);
  const meta = dbsvEl('dbsvMeta');
  if (meta) {
    meta.textContent = d.sourceLabel + ' · 角色 ' + d.summary.chars + ' 条 · 登录账号分组 ' + idx.groups.length + ' 个 · ' + d.baseDir;
  }
  const srcGroup = dbsvEl('dbsvSrcGroup');
  if (srcGroup) {
    // 当前数据是主按钮,备份源收进下拉,避免备份与当前数据在视觉上同级。
    const backups = (d.sources || []).filter((s) => s.key !== 'fdb');
    const onLive = DBSV.src === 'fdb';
    srcGroup.innerHTML =
      '<button type="button" class="btn small dbsv-src-live' + (onLive ? ' active' : '') + '" data-dbsv-src="fdb" title="当前游戏数据(FDB)">当前数据</button>' +
      (backups.length
        ? '<span class="dbsv-src-sep"></span>' +
          '<select id="dbsvSrcBackup" class="filter select dbsv-src-backup" title="查看备份数据源">' +
          '<option value="" disabled' + (onLive ? ' selected' : '') + '>备份源</option>' +
          backups.map((s) => '<option value="' + dbsvEsc(s.key) + '"' + (s.key === DBSV.src ? ' selected' : '') + '>' +
            dbsvEsc(s.label) + '</option>').join('') +
          '</select>'
        : '');
  }
  const banner = dbsvEl('dbsvSrcBanner');
  if (banner) {
    const onLive = DBSV.src === 'fdb';
    banner.classList.toggle('hidden', onLive);
    if (!onLive) {
      banner.textContent = '正在查看备份数据「' + d.sourceLabel + '」:修改仅作用于该备份,不会影响游戏;恢复角色请用「合并数据」并选择当前数据为目标。';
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
    DBSV.edit = null;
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
    DBSV.edit = null;
    DBSV.cloning = false;
    await dbsvLoad(true);
  } else {
    toast((e && e.message ? e.message : '操作失败') + extra, 'err');
  }
}

async function dbsvSaveEdits() {
  const rec = DBSV.selected && DBSV.selected.data;
  if (!rec) return;
  const box = dbsvEl('dbsvDetail');
  const changes = {};
  if (box) {
    for (const input of box.querySelectorAll('[data-dbsv-fld]')) {
      changes[input.dataset.dbsvFld] = input.value;
    }
  }
  let body;
  if (DBSV.edit === 'hum') {
    const hum = DBSV.selected.hum;
    if (!hum) return;
    body = {
      dir: DBSV.src, file: 'accounts', index: rec.index, changes,
      expected: { user: hum.fields.user, nick: hum.fields.nick, account: hum.fields.account },
      token: DBSV.data ? DBSV.data.token : ''
    };
  } else {
    const expected = { name: rec.fields.name, mapA: rec.fields.mapA, mapB: rec.fields.mapB, account: rec.fields.account };
    const hum = DBSV.selected.hum;
    if (hum) { expected.user = hum.fields.user; expected.nick = hum.fields.nick; }
    body = { dir: DBSV.src, index: rec.index, changes, expected, token: DBSV.data ? DBSV.data.token : '' };
  }
  try {
    const res = await api('/api/config/dbserver/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    DBSV.edit = null;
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

/* ── 跨数据源合并:来源与目标都在面板里手动选择(不隐含当前浏览的数据源) ── */

// GBK 字节数近似估算(ASCII 1 字节 / 其余按双字节区),用于改名输入的槽宽预校验。
function dbsvGbkBytes(text) {
  let n = 0;
  for (const ch of String(text)) n += ch.codePointAt(0) < 0x80 ? 1 : 2;
  return n;
}

// 目标库(Mir)现有角色名 → 首个同名记录号,供合并面板冲突预检(目标以面板所选为准)。
function dbsvMergeConflicts() {
  const map = new Map();
  const tgt = DBSV.merge && DBSV.merge.toData;
  if (tgt && tgt.chars) {
    for (const r of tgt.chars.records) {
      const n = (r.fields.name || '').toLowerCase();
      if (n && !map.has(n)) map.set(n, r.index);
    }
  }
  return map;
}

function dbsvOpenMerge() {
  DBSV.merge = { from: '', to: '', data: null, toData: null, picked: {}, loadSeq: 0, loadError: '' };
  DBSV.viewTab = 'data';
  const pane = dbsvEl('dbsvMergePane');
  if (pane) pane.classList.remove('hidden');
  const dataPane = dbsvEl('dbsvDataPane');
  if (dataPane) dataPane.classList.add('hidden');
  const healthPane = dbsvEl('dbsvHealthPane');
  if (healthPane) healthPane.classList.add('hidden');
  // 两侧都手动选择:用户可能不清楚当前浏览的是哪个源,不做任何默认。
  const sources = (DBSV.data && DBSV.data.sources) || [];
  const opts = '<option value="">请选择数据源…</option>' + sources.map((s) =>
    '<option value="' + dbsvEsc(s.key) + '">' + dbsvEsc(s.label) + '</option>').join('');
  const fromSel = dbsvEl('dbsvMergeFrom');
  if (fromSel) { fromSel.innerHTML = opts; fromSel.value = ''; }
  const toSel = dbsvEl('dbsvMergeTo');
  if (toSel) { toSel.innerHTML = opts; toSel.value = ''; }
  dbsvMergeRenderList();
}

function dbsvCloseMerge() {
  DBSV.merge = null;
  const pane = dbsvEl('dbsvMergePane');
  if (pane) pane.classList.add('hidden');
  dbsvRenderViewTabs();
}

// 来源/目标任一侧变化:清空勾选与两侧数据,并行重新读取(令牌随读取刷新)。
// loadSeq 防止慢请求覆盖新选择的结果。
async function dbsvMergePick() {
  const m = DBSV.merge;
  if (!m) return;
  const fromSel = dbsvEl('dbsvMergeFrom');
  const toSel = dbsvEl('dbsvMergeTo');
  m.from = (fromSel && fromSel.value) || '';
  m.to = (toSel && toSel.value) || '';
  m.data = null;
  m.toData = null;
  m.picked = {};
  m.loadError = '';
  const seq = m.loadSeq = (m.loadSeq || 0) + 1;
  const stale = () => DBSV.merge !== m || seq !== m.loadSeq;
  dbsvMergeRenderList();
  if (!m.from || !m.to || m.from === m.to) return;
  try {
    const load = (key) => api('/api/config/dbserver?dir=' + encodeURIComponent(key));
    const [src, tgt] = await Promise.all([load(m.from), load(m.to)]);
    if (stale()) return;
    m.data = src;
    m.toData = tgt;
  } catch (e) {
    if (stale()) return;
    m.loadError = '读取数据源失败:' + e.message;
    toast(m.loadError, 'err');
  }
  dbsvMergeRenderList();
}

// 冲突默认候选:原名_2 起,已被占用则 _3、_4 … 递增(taken 为占用集,含目标库与本批次已分配的候选),
// GBK ≤14 字节,全不合适返回空(留手动输入)
function dbsvMergePrefill(base, taken) {
  for (let i = 2; i <= 99; i++) {
    const cand = base + '_' + i;
    if (dbsvGbkBytes(cand) <= 14 && !taken.has(cand.toLowerCase())) return cand;
  }
  return '';
}

function dbsvMergeRenderList() {
  const box = dbsvEl('dbsvMergeList');
  const m = DBSV.merge;
  if (!box || !m) return;
  const tgtEl = dbsvEl('dbsvMergeTarget');
  const ready = !!(m.from && m.to && m.from !== m.to && m.data && m.toData);
  if (tgtEl) tgtEl.textContent = ready ? (m.data.sourceLabel || m.from) + ' → ' + (m.toData.sourceLabel || m.to) : '';
  if (!m.from || !m.to) {
    box.innerHTML = '<div class="mpw-empty">请先在上方选择来源与目标数据源,再把来源角色追加到目标末尾。</div>';
    dbsvMergeSyncRun();
    return;
  }
  if (m.from === m.to) {
    box.innerHTML = '<div class="mpw-empty">来源与目标不能是同一个数据源。</div>';
    dbsvMergeSyncRun();
    return;
  }
  if (!m.data || !m.toData) {
    box.innerHTML = '<div class="mpw-empty">' + dbsvEsc(m.loadError || '正在读取数据源…') + '</div>';
    dbsvMergeSyncRun();
    return;
  }
  const conflicts = dbsvMergeConflicts();
  // 目标已有账号集合(一号多角色正常,不阻断执行,只提示默认改挂)
  const accSet = new Set();
  for (const r of ((m.toData.accounts && m.toData.accounts.records) || [])) {
    const a = (r.fields.account || '').toLowerCase();
    if (a) accSet.add(a);
  }
  const accByIndex = new Map((m.data.accounts.records || []).map((r) => [r.index, r.fields.account || '']));
  const rows = (m.data.chars.records || []).filter((r) => !r.truncated && r.fields.name);
  if (!rows.length) {
    box.innerHTML = '<div class="mpw-empty">来源数据源没有可合并的角色(未写完的记录不可合并)。</div>';
    dbsvMergeSyncRun();
    return;
  }
  // 预填占用集:目标已有名 + 来源本批次全部原名(避免改名候选与未改名的来源行撞名);
  // 账号占用集只需目标账号(一号多角色合法,来源原账号不占位)。按行序分配,同批同名/同账号自动 _3、_4 错开。
  const usedNames = new Set(conflicts.keys());
  for (const r0 of rows) {
    const n0 = (r0.fields.name || '').toLowerCase();
    if (n0) usedNames.add(n0);
  }
  const usedAccs = new Set(accSet);
  box.innerHTML = '<div class="dbsv-merge-tools"><input type="text" id="dbsvMergeFilter" class="filter" placeholder="按角色名 / 账号过滤" autocomplete="off"><span id="dbsvMergeCount"></span></div>' +
    '<table class="tsk-table"><thead><tr><th class="dbsv-merge-pick"><label><input type="checkbox" data-dbsv-merge-all title="勾选全部行(冲突行也可勾选,执行时统一校验);再次点击取消全部勾选"> 合并</label></th><th>记录</th><th>角色名</th><th>登录账号</th><th>地图</th><th>冲突处理</th></tr></thead><tbody>' +
    rows.map((r) => {
      const name = r.fields.name || '';
      const acc = accByIndex.get(r.index) || '';
      const dup = conflicts.get(name.toLowerCase());
      const conflict = dup != null;
      const accConflict = !!acc && accSet.has(acc.toLowerCase());
      const checked = m.picked[r.index] ? ' checked' : '';
      const accPre = accConflict ? dbsvMergePrefill(acc, usedAccs) : '';
      if (accPre) usedAccs.add(accPre.toLowerCase());
      const accCell = accConflict
        ? dbsvBadge('账号同名', 'warn') +
          '<input type="text" class="dbsv-merge-name" data-dbsv-merge-acc="' + r.index + '" value="' + dbsvEsc(accPre) + '" placeholder="留空保持原账号" autocomplete="off">'
        : dbsvEsc(acc);
      const namePre = conflict ? dbsvMergePrefill(name, usedNames) : '';
      if (namePre) usedNames.add(namePre.toLowerCase());
      const last = conflict
        ? dbsvBadge('目标同名 #' + dup, 'warn') +
          '<input type="text" class="dbsv-merge-name" data-dbsv-merge-name="' + r.index + '" value="' + dbsvEsc(namePre) + '" placeholder="手动输入新名" autocomplete="off">'
        : '<span class="muted">-</span>';
      return '<tr data-dbsv-merge-row data-dbsv-merge-search="' + dbsvEsc((name + ' ' + acc).toLowerCase()) + '"><td class="dbsv-merge-pick"><input type="checkbox" data-dbsv-merge-idx="' + r.index + '"' + checked + '></td>' +
        '<td>#' + r.index + '</td><td>' + dbsvEsc(name) + '</td>' +
        '<td class="dbsv-merge-acc">' + accCell + '</td>' +
        '<td>' + dbsvEsc(r.fields.mapA || '') + '</td><td class="dbsv-merge-fix">' + last + '</td></tr>';
    }).join('') + '</tbody></table>';
  // 默认全选可合并行(无冲突行 + 已预填候选值的冲突行);无候选值的冲突行留待手动处理。
  // 本函数只在数据重新加载后调用(勾选状态已重置),不会覆盖用户的手动勾选。
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    const cb = tr.querySelector('[data-dbsv-merge-idx]');
    if (!cb) continue;
    const ni = tr.querySelector('[data-dbsv-merge-name]');
    const ai = tr.querySelector('[data-dbsv-merge-acc]');
    if ((ni && !ni.value.trim()) || (ai && !ai.value.trim())) continue;
    cb.checked = true;
    m.picked[Number(cb.dataset.dbsvMergeIdx)] = true;
  }
  // 打开即聚焦过滤框,角色多时直接输入名字收窄列表
  const filter = dbsvEl('dbsvMergeFilter');
  if (filter) filter.focus({ preventScroll: true });
  dbsvMergeSyncRun();
}

// 过滤只切换行的显隐,不重渲染,保留勾选与改名输入状态
function dbsvMergeApplyFilter() {
  const box = dbsvEl('dbsvMergeList');
  if (!box || !DBSV.merge) return;
  const inp = dbsvEl('dbsvMergeFilter');
  const q = ((inp && inp.value) || '').trim().toLowerCase();
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    tr.style.display = (!q || (tr.dataset.dbsvMergeSearch || '').indexOf(q) >= 0) ? '' : 'none';
  }
  dbsvMergeSyncRun();
}

// 全选:勾选全部行(冲突行也可勾选,合法性只在执行时校验);取消:清空全部勾选。
// 口径始终是全部行,与过滤无关——过滤只影响显示,避免「徽章显示已选 0、执行却合并隐藏行」的不一致。
function dbsvMergeToggleAll(on) {
  const box = dbsvEl('dbsvMergeList');
  const m = DBSV.merge;
  if (!box || !m) return;
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    const cb = tr.querySelector('[data-dbsv-merge-idx]');
    if (!cb) continue;
    if (cb.checked === on) continue;
    cb.checked = on;
    const idx = Number(cb.dataset.dbsvMergeIdx);
    if (on) m.picked[idx] = true; else delete m.picked[idx];
  }
  dbsvMergeSyncRun();
}

// 冲突表单处理状态:名字冲突行填了非空且唯一的值(不与目标重名、不与其他行填值/勾选原名撞名)、
// 账号冲突行填了非空且唯一的值,视为已处理;留空一律算未处理。返回 Map(index -> resolved)。
function dbsvMergeResolveMap() {
  const m = DBSV.merge;
  const box = dbsvEl('dbsvMergeList');
  const resolved = new Map();
  if (!m || !m.data || !m.toData || !box) return resolved;
  const targetNames = dbsvMergeConflicts();
  const targetAccs = new Set();
  for (const r of ((m.toData.accounts && m.toData.accounts.records) || [])) {
    const a = (r.fields.account || '').toLowerCase();
    if (a) targetAccs.add(a);
  }
  const rows = (m.data.chars.records || []).filter((r) => !r.truncated && r.fields.name);
  const nameInputs = {};
  for (const inp of box.querySelectorAll('[data-dbsv-merge-name]')) {
    nameInputs[Number(inp.dataset.dbsvMergeName)] = inp;
  }
  const accInputs = {};
  for (const inp of box.querySelectorAll('[data-dbsv-merge-acc]')) {
    accInputs[Number(inp.dataset.dbsvMergeAcc)] = inp;
  }
  // 值占用:目标名/账号 + 各行已填值(计数查重) + 勾选但没填名的行按原名占位
  const nameCount = new Map();
  const accCount = new Map();
  const pickedNoRename = new Set();
  for (const r of rows) {
    const ni = nameInputs[r.index];
    if (ni && ni.value.trim()) {
      const low = ni.value.trim().toLowerCase();
      nameCount.set(low, (nameCount.get(low) || 0) + 1);
    } else if (!ni && m.picked[r.index]) {
      pickedNoRename.add((r.fields.name || '').toLowerCase());
    }
    const ai = accInputs[r.index];
    if (ai && ai.value.trim()) {
      const low = ai.value.trim().toLowerCase();
      accCount.set(low, (accCount.get(low) || 0) + 1);
    }
  }
  for (const r of rows) {
    const ni = nameInputs[r.index];
    const ai = accInputs[r.index];
    let ok = true;
    if (ni) {
      const low = ni.value.trim().toLowerCase();
      ok = !!low && !targetNames.has(low) && !pickedNoRename.has(low) && nameCount.get(low) === 1;
    }
    if (ok && ai) {
      const low = ai.value.trim().toLowerCase();
      ok = !!low && !targetAccs.has(low) && accCount.get(low) === 1;
    }
    resolved.set(r.index, ok);
  }
  return resolved;
}

// 行高亮 = 还有冲突表单未处理(填好唯一值即取消)
function dbsvMergeSyncHighlight(resolved) {
  const box = dbsvEl('dbsvMergeList');
  const m = DBSV.merge;
  if (!box || !m || !m.data) return;
  if (!resolved) resolved = dbsvMergeResolveMap();
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    const cb = tr.querySelector('[data-dbsv-merge-idx]');
    if (!cb) continue;
    const idx = Number(cb.dataset.dbsvMergeIdx);
    const hasForm = !!(tr.querySelector('[data-dbsv-merge-name]') || tr.querySelector('[data-dbsv-merge-acc]'));
    tr.classList.toggle('dbsv-merge-conflict', hasForm && resolved.get(idx) === false);
  }
}

// 提交校验失败:标红问题行并滚动定位到第一处,3 秒后自动取消标红
function dbsvMergeFlagProblems(idxs) {
  const box = dbsvEl('dbsvMergeList');
  const m = DBSV.merge;
  if (!box || !m) return;
  const wanted = new Set(idxs);
  const flagged = [];
  let first = null;
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    const cb = tr.querySelector('[data-dbsv-merge-idx]');
    if (!cb || !wanted.has(Number(cb.dataset.dbsvMergeIdx))) continue;
    tr.classList.add('dbsv-merge-problem');
    flagged.push(tr);
    if (!first) first = tr;
  }
  if (first) first.scrollIntoView({ block: 'center' });
  if (m.flagTimer) clearTimeout(m.flagTimer);
  m.flagTimer = setTimeout(() => {
    for (const tr of flagged) tr.classList.remove('dbsv-merge-problem');
    if (DBSV.merge === m) m.flagTimer = null;
  }, 3000);
}

// 收集勾选项(只在执行时调用):普通行按原名原账号合并;冲突行取输入值。
// 返回 { items, problems, badIdx },badIdx 为需要定位标红的问题行。
function dbsvMergeCollect() {
  const m = DBSV.merge;
  const box = dbsvEl('dbsvMergeList');
  const items = [];
  const problems = [];
  const badIdx = [];
  if (!m || !m.data || !m.toData || !box) return { items, problems, badIdx };
  const conflicts = dbsvMergeConflicts();
  const nameInputs = {};
  for (const inp of box.querySelectorAll('[data-dbsv-merge-name]')) {
    nameInputs[Number(inp.dataset.dbsvMergeName)] = inp;
  }
  const accInputs = {};
  for (const inp of box.querySelectorAll('[data-dbsv-merge-acc]')) {
    accInputs[Number(inp.dataset.dbsvMergeAcc)] = inp;
  }
  const rawAccByIndex = new Map((m.data.accounts.records || []).map((r) => [r.index, r.fields.account || '']));
  const pickedRows = (m.data.chars.records || []).filter((r) => !r.truncated && r.fields.name && m.picked[r.index]);
  // 第一遍:格式校验(只在执行时),收集每行生效名(填值或原名)
  const effective = [];
  for (const r of pickedRows) {
    const name = r.fields.name || '';
    const ni = nameInputs[r.index];
    if (!ni) {
      effective.push({ r, name });
      continue;
    }
    const value = ni.value;
    let bad = '';
    if (!value.trim()) bad = '#' + r.index + '「' + name + '」需输入新名(或取消勾选)';
    else if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) bad = '#' + r.index + ' 新名含控制字符或空白开头/结尾';
    else if (dbsvGbkBytes(value) > 14) bad = '#' + r.index + ' 新名过长(GBK 需 ≤14 字节)';
    if (bad) { problems.push(bad); badIdx.push(r.index); continue; }
    const ai = accInputs[r.index];
    if (ai) {
      const av = ai.value;
      if (av !== av.trim() || /[\u0000-\u001f\u007f]/.test(av)) { problems.push('#' + r.index + ' 新账号含控制字符或空白开头/结尾'); badIdx.push(r.index); continue; }
      if (dbsvGbkBytes(av) > 14) { problems.push('#' + r.index + ' 新账号过长(GBK 需 ≤14 字节)'); badIdx.push(r.index); continue; }
    }
    effective.push({ r, name: value, item: { index: r.index, name: value } });
  }
  // 第二遍:与目标重名、批次内重名(两边行都定位)
  const badSet = new Set(badIdx);
  const seen = new Map();
  for (const e of effective) {
    const low = e.name.toLowerCase();
    if (e.item && conflicts.has(low)) {
      problems.push('#' + e.r.index + ' 新名与目标 #' + conflicts.get(low) + ' 重名');
      badIdx.push(e.r.index);
      badSet.add(e.r.index);
      continue;
    }
    if (seen.has(low)) {
      problems.push('#' + e.r.index + '「' + e.name + '」与 #' + seen.get(low) + ' 同名');
      badIdx.push(e.r.index, seen.get(low));
      badSet.add(e.r.index);
      badSet.add(seen.get(low));
      continue;
    }
    seen.set(low, e.r.index);
  }
  // 组装 items(只含无问题行);账号留空或填回原账号 = 保持原账号,新账号不做查重(一号多角色正常)
  for (const e of effective) {
    if (badSet.has(e.r.index)) continue;
    const item = e.item || { index: e.r.index };
    const ai = accInputs[e.r.index];
    if (ai) {
      const av = ai.value;
      if (av && av !== (rawAccByIndex.get(e.r.index) || '')) item.account = av;
    }
    items.push(item);
  }
  return { items, problems, badIdx };
}

function dbsvMergeSyncRun() {
  const run = dbsvEl('btnDbsvMergeRun');
  const hint = dbsvEl('dbsvMergeHint');
  const m = DBSV.merge;
  const picked = m ? Object.keys(m.picked).length : 0;
  if (run) run.disabled = picked === 0;
  if (hint) {
    hint.textContent = !m || !m.from || !m.to
      ? '请先选择来源与目标数据源'
      : m.from === m.to
        ? '来源与目标不能是同一个数据源'
        : picked
          ? '已选 ' + picked + ' 个角色,将追加到目标末尾'
          : '勾选要合并的角色;冲突行(角色/账号同名)需填写唯一新值,留空算未处理;重复与格式问题在执行时校验';
  }
  const resolved = dbsvMergeResolveMap();
  dbsvMergeSyncHighlight(resolved);
  dbsvMergeSyncMeta(resolved);
}

// 计数徽章 + 全选框三态;所有勾选变化都汇聚到这里同步。
// 全选框与「已选」均为全部行口径(与过滤无关);「显示 V」仅过滤时出现;「冲突未处理」= 高亮行数。
function dbsvMergeSyncMeta(resolved) {
  const box = dbsvEl('dbsvMergeList');
  const m = DBSV.merge;
  if (!box || !m || !m.data) return;
  if (!resolved) resolved = dbsvMergeResolveMap();
  const filter = dbsvEl('dbsvMergeFilter');
  const q = ((filter && filter.value) || '').trim().toLowerCase();
  let total = 0, visible = 0, picked = 0, unresolved = 0;
  for (const tr of box.querySelectorAll('[data-dbsv-merge-row]')) {
    total++;
    const cb = tr.querySelector('[data-dbsv-merge-idx]');
    const idx = cb ? Number(cb.dataset.dbsvMergeIdx) : -1;
    if (cb && cb.checked) picked++;
    const hasForm = !!(tr.querySelector('[data-dbsv-merge-name]') || tr.querySelector('[data-dbsv-merge-acc]'));
    if (hasForm && resolved.get(idx) === false) unresolved++;
    if (q && (tr.dataset.dbsvMergeSearch || '').indexOf(q) < 0) continue;
    visible++;
  }
  const count = dbsvEl('dbsvMergeCount');
  if (count) {
    let text = '已选 ' + picked;
    if (q) text += ' / 显示 ' + visible;
    text += ' / 共 ' + total;
    if (unresolved) text += ';冲突未处理 ' + unresolved;
    count.textContent = text;
  }
  const all = box.querySelector('[data-dbsv-merge-all]');
  if (all) {
    all.checked = total > 0 && picked === total;
    all.indeterminate = picked > 0 && picked < total;
    all.disabled = total === 0;
  }
}

async function dbsvMergeRun() {
  const m = DBSV.merge;
  if (!m || !m.data || !m.toData) return;
  const { items, problems, badIdx } = dbsvMergeCollect();
  if (problems.length) {
    dbsvMergeFlagProblems(badIdx);
    const hint = dbsvEl('dbsvMergeHint');
    if (hint) hint.textContent = problems.join(';');
    return;
  }
  if (!items.length) { dbsvMergeSyncRun(); return; }
  const fromLabel = m.data.sourceLabel || m.from;
  const targetLabel = m.toData.sourceLabel || m.to;
  const renames = items.filter((i) => i.name);
  const sections = renames.length
    ? [{ title: '改名合并', lines: renames.map((i) => '#' + i.index + ' → ' + i.name) }]
    : [];
  const reaccs = items.filter((i) => i.account);
  if (reaccs.length) {
    sections.push({ title: '改挂账号', lines: reaccs.map((i) => '#' + i.index + ' → ' + i.account), tone: 'warn' });
  }
  if (m.to === 'fdb') {
    sections.push({ title: '目标为 FDB(实时存档)', lines: ['合并前请确认 WooolDBServer 已停止,运行中写入会被拒绝。'], tone: 'warn' });
  }
  const ok = window.uiConfirm ? await window.uiConfirm({
    title: '合并数据',
    message: '将把「' + fromLabel + '」的 ' + items.length + ' 个角色整条追加到「' + targetLabel + '」末尾。',
    sections,
    note: '执行前自动备份目标两库到同级「备份/」目录;合并记录整条复制,改名仅改角色名;账号与目标同名时默认改挂为新账号(可编辑),改挂后的账号需在账号服务端已建立才能登录。',
    okText: '执行合并',
    cancelText: '取消'
  }) : window.confirm('确认合并 ' + items.length + ' 个角色到 ' + targetLabel + '?');
  if (!ok) return;
  try {
    const res = await api('/api/config/dbserver/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: m.from, to: m.to, items, token: m.toData.token, fromToken: m.data.token })
    });
    const toKey = m.to;
    dbsvCloseMerge();
    const done = (res.merged || []).filter((x) => x.account);
    let msg = '已合并 ' + res.count + ' 个角色:' + (res.merged || []).map((x) => '「' + x.name + '」').join('、') + '。';
    if (done.length) msg += '其中 ' + done.length + ' 个账号已改挂:' + done.map((x) => '「' + x.name + '」→ ' + x.account).join('、') + '(需在账号服务端建号后才能登录)。';
    dbsvToastResult(res, msg);
    if (toKey === DBSV.src) await dbsvLoad(true);
  } catch (e) {
    if (e && e.status === 409) dbsvCloseMerge();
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

async function dbsvDoTrim() {
  const d = DBSV.data;
  if (!d) return;
  const fullOf = (t) => (t && t.totalRecords ? t.totalRecords - (t.tailBytes > 0 ? 1 : 0) : 0);
  const target = Math.min(fullOf(d.accounts), fullOf(d.chars));
  const sectionFor = (label, t, nameKey) => {
    const lines = [];
    const full = fullOf(t);
    const records = (t && t.records) || [];
    for (let i = target; i < full; i++) {
      const f = records[i] && records[i].fields ? records[i].fields[nameKey] : '';
      lines.push('完整记录 #' + i + '「' + (f || '?') + '」');
    }
    if (t && t.tailBytes > 0) {
      const f = records[full] && records[full].fields ? records[full].fields[nameKey] : '';
      lines.push('未写完的记录' + (f ? '「' + f + '…」' : '') + ' (' + t.tailBytes + ' 字节)');
    }
    return { title: label, lines };
  };
  const sections = [
    sectionFor('hum.db(账号库)', d.accounts, 'user'),
    sectionFor('Mir.db(角色库)', d.chars, 'name')
  ].filter((x) => x.lines.length);
  const ok = window.uiConfirm ? await window.uiConfirm({
    title: '修剪存档尾部残条',
    message: '两库将裁剪到同一记录数(各保留 ' + target + ' 条),以下内容会被移除。',
    sections,
    note: '修剪前自动备份两个文件到同级「备份/」目录,保留的记录逐字节不变。也可以改用「正常启动并停止一次 DBServer」让引擎完成保存,无需修剪。',
    danger: true,
    okText: '确认修剪',
    cancelText: '取消'
  }) : window.confirm('确认修剪两库尾部残条?');
  if (!ok) return;
  try {
    const res = await api('/api/config/dbserver/trim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: DBSV.src, token: DBSV.data ? DBSV.data.token : '' })
    });
    dbsvToastResult(res, '已修剪,两库各保留 ' + res.counts.accounts + ' 条记录。');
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
    DBSV.edit = null;
    DBSV.cloning = false;
    DBSV.tab = 'info';
    dbsvRenderDetail();
  } catch (e) {
    if (typeof toast === 'function') toast('读取记录失败：' + e.message, 'err');
  }
}

// 数据源切换(当前数据主按钮 / 备份源下拉共用)
function dbsvSwitchSrc(key) {
  if (!key || key === DBSV.src) return;
  DBSV.src = key;
  DBSV.selected = null;
  DBSV.group = 'all';
  if (DBSV.merge) dbsvCloseMerge();
  dbsvLoad(true).catch((err) => {
    if (typeof toast === 'function') toast('切换数据源失败：' + err.message, 'err');
  });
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
      if (btn) dbsvSwitchSrc(btn.dataset.dbsvSrc);
    });
    srcGroup.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'dbsvSrcBackup') dbsvSwitchSrc(e.target.value);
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
  const tabs = dbsvEl('dbsvTabs');
  if (tabs) {
    tabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dbsv-view-tab]');
      if (!btn) return;
      dbsvSelectViewTab(btn.dataset.dbsvViewTab);
    });
  }
  const healthBox = dbsvEl('dbsvHealthPane');
  if (healthBox) {
    healthBox.addEventListener('click', (e) => {
      if (e.target.closest('[data-dbsv-trim]')) {
        dbsvDoTrim();
        return;
      }
      const btn = e.target.closest('[data-dbsv-locate]');
      if (!btn) return;
      dbsvSelectViewTab('data');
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
      DBSV.edit = null;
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
      if (e.target.matches('[data-dbsv-fld="name"], [data-dbsv-fld="user"]')) dbsvValidateNameLive();
    });
    detail.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('[data-dbsv-tab]');
      if (tabBtn && tabBtn.dataset.dbsvTab !== DBSV.tab) {
        DBSV.tab = tabBtn.dataset.dbsvTab;
        dbsvRenderDetail();
        return;
      }
      const editBtn = e.target.closest('[data-dbsv-edit]');
      if (editBtn) {
        DBSV.edit = editBtn.dataset.dbsvEdit === 'hum' ? 'hum' : 'mir';
        DBSV.cloning = false;
        DBSV.tab = 'info';
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvCloseDetail')) {
        DBSV.selected = null;
        DBSV.edit = null;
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
      if (e.target.closest('#btnDbsvCancelEdit')) {
        DBSV.edit = null;
        dbsvRenderDetail();
        return;
      }
      if (e.target.closest('#btnDbsvSave')) {
        dbsvSaveEdits();
        return;
      }
      if (e.target.closest('#btnDbsvClone')) {
        DBSV.cloning = true;
        DBSV.edit = null;
        DBSV.tab = 'info';
        dbsvRenderDetail();
        const head = dbsvEl('dbsvCloneHead');
        if (head) head.scrollIntoView({ block: 'nearest' });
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
  const mergeBtn = dbsvEl('btnDbsvMerge');
  if (mergeBtn) {
    mergeBtn.addEventListener('click', () => {
      if (!DBSV.data) { toast('数据尚未加载', 'warn'); return; }
      dbsvOpenMerge();
    });
  }
  const mergeClose = dbsvEl('btnDbsvMergeClose');
  if (mergeClose) mergeClose.addEventListener('click', dbsvCloseMerge);
  const mergeFrom = dbsvEl('dbsvMergeFrom');
  if (mergeFrom) mergeFrom.addEventListener('change', () => { dbsvMergePick(); });
  const mergeTo = dbsvEl('dbsvMergeTo');
  if (mergeTo) mergeTo.addEventListener('change', () => { dbsvMergePick(); });
  const mergeList = dbsvEl('dbsvMergeList');
  if (mergeList) {
    mergeList.addEventListener('change', (e) => {
      if (e.target.matches('[data-dbsv-merge-all]')) { dbsvMergeToggleAll(e.target.checked); return; }
      const box = e.target.closest('[data-dbsv-merge-idx]');
      if (!box || !DBSV.merge) return;
      const idx = Number(box.dataset.dbsvMergeIdx);
      if (box.checked) DBSV.merge.picked[idx] = true; else delete DBSV.merge.picked[idx];
      dbsvMergeSyncRun();
    });
    mergeList.addEventListener('input', (e) => {
      if (e.target.id === 'dbsvMergeFilter') { dbsvMergeApplyFilter(); return; }
      if (e.target.matches('[data-dbsv-merge-name],[data-dbsv-merge-acc]')) dbsvMergeSyncRun();
    });
  }
  const mergeRun = dbsvEl('btnDbsvMergeRun');
  if (mergeRun) mergeRun.addEventListener('click', () => { dbsvMergeRun(); });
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
