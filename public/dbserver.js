'use strict';

/* DBServer 账号/角色存档:只读浏览,无任何写操作。
   侧栏二级目录 = 登录账号分组(按 hum.db 登录账号聚合,点击过滤主区);
   主区 = 单张角色表(Mir.db 为主,左联 hum.db 显示登录账号并校验一致性)。 */

const DBSV = {
  data: null,
  stale: true,
  loading: false,
  src: 'fdb',
  navQ: '',
  group: 'all',
  qC: '',
  selected: null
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
  if (f.tailBytes > 0) parts.push(dbsvBadge('尾部不完整 ' + f.tailBytes + 'B', 'warn'));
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
    const hum = humByName.get(name.toLowerCase()) || humByIndex.get(r.index) || null;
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
    { label: '账号不一致', value: idx.mismatchCount },
    { label: '数据源', value: d.sourceLabel }
  ];
  box.innerHTML = '<div class="act-cards hw-cards">' + cards.map((c) =>
    '<div class="act-card"><div class="act-card-head"><strong>' + dbsvEsc(c.label) + '</strong></div>' +
    '<div class="hw-num">' + dbsvEsc(c.value) + '</div></div>').join('') + '</div>' +
    '<div class="side-note" style="margin:8px 2px 0;">' + dbsvFileInfo(d.accounts) + '<br>' + dbsvFileInfo(d.chars) + '</div>';
}

function dbsvRenderIssues(d) {
  const box = dbsvEl('dbsvIssues');
  if (!box) return;
  const issues = d.issues.slice();
  if (!issues.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = '<div class="mon-issues">' + issues.map((t) =>
    '<div class="mon-issue mpw-issue">' +
    '<div class="mon-issue-body"><div class="mon-issue-msg">' + dbsvEsc(t) + '</div></div></div>').join('') + '</div>';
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
    count.textContent = d.summary.chars + ' 条' + gname + ' · 显示 ' + html.length;
  }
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
  const fieldRows = Object.keys(rec.fields).map((k) =>
    '<tr><td>' + dbsvEsc(labelMap[k] || k) + '</td><td>' + dbsvEsc(rec.fields[k] || '（空）') + '</td></tr>').join('');
  const parts = [];
  parts.push('<div class="tsk-section"><div class="tsk-section-head"><h4>' + dbsvEsc(rec.label) +
    ' · 记录 #' + rec.index + '</h4>' +
    '<span class="fmeta">偏移 ' + rec.offset + ' · 长度 ' + rec.length + 'B</span>' +
    (rec.truncated ? ' ' + dbsvBadge('尾部不完整', 'warn') : '') +
    '<div class="spacer"></div>' +
    '<button class="btn small" id="btnDbsvCloseDetail">关闭</button></div>' +
    '<table class="tsk-table dbsv-detail-table"><tbody>' + fieldRows + '</tbody></table></div>');
  if (DBSV.selected.hum) {
    const hum = DBSV.selected.hum;
    const humRows = Object.keys(hum.fields).map((k) =>
      '<tr><td>' + dbsvEsc(labelMap[k] || k) + '</td><td>' + dbsvEsc(hum.fields[k] || '（空）') + '</td></tr>').join('');
    parts.push('<div class="tsk-section"><div class="tsk-section-head"><h4>对应 hum.db 索引记录 · #' +
      hum.index + '</h4><span class="fmeta">' + dbsvEsc(hum.label) + '</span></div>' +
      '<table class="tsk-table dbsv-detail-table"><tbody>' + humRows + '</tbody></table></div>');
  }
  box.innerHTML = parts.join('');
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

async function dbsvLoad(refresh) {
  if (DBSV.loading) return;
  DBSV.loading = true;
  const meta = dbsvEl('dbsvMeta');
  if (meta) meta.textContent = '正在读取存档…';
  try {
    const qs = '?dir=' + encodeURIComponent(DBSV.src) + (refresh ? '&refresh=1' : '');
    DBSV.data = await api('/api/config/dbserver' + qs);
    DBSV.selected = null;
    DBSV.stale = false;
    dbsvRender();
  } finally {
    DBSV.loading = false;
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
  const nav = dbsvEl('dbsvNavList');
  if (nav) {
    nav.addEventListener('click', (e) => {
      const item = e.target.closest('[data-dbsv-group]');
      if (!item) return;
      DBSV.group = item.dataset.dbsvGroup;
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
    detail.addEventListener('click', (e) => {
      if (e.target.closest('#btnDbsvCloseDetail')) {
        DBSV.selected = null;
        dbsvRenderDetail();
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
