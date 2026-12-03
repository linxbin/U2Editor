'use strict';

/* 顶栏全局搜索:防抖查询 /api/search,分组渲染下拉结果,点击跳转对应工作台。 */

const GS = {
  seq: 0,
  timer: null,
  composing: false,
  flat: [],
  active: -1
};

function gsEl(id) {
  return document.getElementById(id);
}

function gsEsc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function gsHighlight(value, needle) {
  const raw = String(value == null ? '' : value);
  const idx = needle ? raw.toLowerCase().indexOf(needle) : -1;
  if (idx < 0) return gsEsc(raw);
  return gsEsc(raw.slice(0, idx)) +
    '<mark class="gsl-hl">' + gsEsc(raw.slice(idx, idx + needle.length)) + '</mark>' +
    gsEsc(raw.slice(idx + needle.length));
}

function gsClose() {
  const panel = gsEl('gsPanel');
  GS.seq++;
  GS.flat = [];
  GS.active = -1;
  if (panel) {
    panel.classList.add('hidden');
    panel.innerHTML = '';
  }
}

function gsSetActive(idx) {
  const panel = gsEl('gsPanel');
  if (!panel) return;
  const rows = panel.querySelectorAll('[data-gs-idx]');
  if (!rows.length) {
    GS.active = -1;
    return;
  }
  if (idx < 0) idx = rows.length - 1;
  if (idx >= rows.length) idx = 0;
  for (const row of rows) row.classList.toggle('active', Number(row.dataset.gsIdx) === idx);
  GS.active = idx;
  const el = rows[idx];
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
}

function gsRender(res, needle) {
  const panel = gsEl('gsPanel');
  if (!panel) return;
  const groups = res && Array.isArray(res.groups) ? res.groups : [];
  const errors = res && Array.isArray(res.errors) ? res.errors : [];
  GS.flat = [];
  if (!groups.length && !errors.length) {
    panel.innerHTML = '<div class="gsl-empty">没有找到与「' + gsEsc(needle) + '」匹配的内容</div>';
    GS.active = -1;
    panel.classList.remove('hidden');
    return;
  }
  let html = '';
  for (const group of groups) {
    html += '<div class="gsl-group"><span class="gsl-group-label">' + gsEsc(group.label) + '</span>' +
      '<span class="gsl-group-count">' + group.total + (group.more ? '+' : '') + '</span></div>';
    for (const item of group.items) {
      const idx = GS.flat.length;
      GS.flat.push(item.jump);
      html += '<div class="gsl-row" role="option" data-gs-idx="' + idx + '">' +
        '<div class="gsl-title">' + gsHighlight(item.title, needle) + '</div>' +
        (item.meta ? '<div class="gsl-meta">' + gsEsc(item.meta) + '</div>' : '') +
        '</div>';
    }
  }
  if (errors.length) {
    html += '<div class="gsl-error">部分数据源读取失败：' + gsEsc(errors.map((e) => e.key).join('、')) + '</div>';
  }
  panel.innerHTML = html;
  GS.active = -1;
  panel.classList.remove('hidden');
}

async function gsRun() {
  const input = gsEl('gsInput');
  const panel = gsEl('gsPanel');
  if (!input || !panel) return;
  const query = input.value.trim();
  if (!query) {
    gsClose();
    return;
  }
  const my = ++GS.seq;
  if (panel.classList.contains('hidden')) {
    panel.innerHTML = '<div class="gsl-empty">搜索中…</div>';
    panel.classList.remove('hidden');
  }
  try {
    const res = await api('/api/search?q=' + encodeURIComponent(query) + '&limit=8');
    if (my !== GS.seq) return;
    if (input.value.trim() !== query) return;
    gsRender(res, query.toLowerCase());
  } catch (e) {
    if (my !== GS.seq) return;
    panel.innerHTML = '<div class="gsl-error">搜索失败：' + gsEsc(e.message) + '</div>';
    panel.classList.remove('hidden');
  }
}

async function gsNavigate(jump) {
  const open = (name) => typeof window[name] === 'function';
  if (jump.view === 'item') {
    if (!open('openItemDropView')) return toast('物品工作台不可用', 'warn');
    return window.openItemDropView({ tab: 'detail', itemIndex: jump.itemIndex });
  }
  if (jump.view === 'monster') {
    if (!open('openMonsterWorkbench')) return toast('怪物工作台不可用', 'warn');
    return window.openMonsterWorkbench(jump.name);
  }
  if (jump.view === 'map') {
    if (!open('openMapView')) return toast('地图工作台不可用', 'warn');
    return window.openMapView({ tab: 'detail', key: jump.key });
  }
  if (jump.view === 'npc') {
    if (!open('openNpcWorkView')) return toast('NPC 工作台不可用', 'warn');
    return window.openNpcWorkView(jump.index);
  }
  if (jump.view === 'skill') {
    if (!open('openGrowthView')) return toast('职业与技能工作台不可用', 'warn');
    return window.openGrowthView({ tab: 'skills', skillId: jump.skillId });
  }
  if (jump.view === 'script') {
    if (!open('openScriptView')) return toast('脚本工作台不可用', 'warn');
    return window.openScriptView({ name: jump.name, line: jump.line });
  }
  if (jump.view === 'task') {
    if (!open('openTaskView')) return toast('任务工作台不可用', 'warn');
    return window.openTaskView(null, jump.id);
  }
  if (jump.view === 'text') {
    if (!open('openTextWorkView')) return toast('文案工作台不可用', 'warn');
    return window.openTextWorkView({ source: jump.source, index: jump.index });
  }
  if (jump.view === 'gm') {
    if (!open('openGmWorkView')) return toast('GM 工作台不可用', 'warn');
    await window.openGmWorkView();
    const filter = gsEl('gmwFilter');
    if (filter) {
      filter.value = jump.name;
      filter.dispatchEvent(new Event('input'));
    }
  }
}

function gsActivate(idx) {
  const jump = GS.flat[idx];
  if (!jump) return;
  gsClose();
  const input = gsEl('gsInput');
  if (input) input.blur();
  gsNavigate(jump).catch((e) => toast('打开失败：' + e.message, 'err'));
}

function gsBind() {
  const input = gsEl('gsInput');
  const panel = gsEl('gsPanel');
  const box = gsEl('topSearch');
  if (!input || !panel || !box) return;

  input.addEventListener('compositionstart', () => {
    GS.composing = true;
  });
  input.addEventListener('compositionend', () => {
    GS.composing = false;
    clearTimeout(GS.timer);
    GS.timer = setTimeout(gsRun, 220);
  });
  input.addEventListener('input', () => {
    if (GS.composing) return;
    clearTimeout(GS.timer);
    if (!input.value.trim()) {
      gsClose();
      return;
    }
    GS.timer = setTimeout(gsRun, 220);
  });
  input.addEventListener('focus', () => {
    if (input.value.trim() && panel.classList.contains('hidden')) {
      clearTimeout(GS.timer);
      GS.timer = setTimeout(gsRun, 120);
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      if (panel.classList.contains('hidden')) return;
      e.stopPropagation();
      gsClose();
      input.blur();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (panel.classList.contains('hidden') || !GS.flat.length) return;
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      gsSetActive(GS.active < 0 ? (step > 0 ? 0 : GS.flat.length - 1) : GS.active + step);
      return;
    }
    if (e.key === 'Enter') {
      if (panel.classList.contains('hidden')) {
        clearTimeout(GS.timer);
        gsRun();
        return;
      }
      e.preventDefault();
      gsActivate(GS.active >= 0 ? GS.active : 0);
    }
  });

  panel.addEventListener('mousedown', (e) => e.preventDefault());
  panel.addEventListener('click', (e) => {
    const row = e.target.closest ? e.target.closest('[data-gs-idx]') : null;
    if (row) gsActivate(Number(row.dataset.gsIdx));
  });
  document.addEventListener('mousedown', (e) => {
    if (box.contains(e.target)) return;
    if (!panel.classList.contains('hidden')) gsClose();
  });
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || (e.key !== 'k' && e.key !== 'K')) return;
    if (window.uiDialogOpen && window.uiDialogOpen()) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', gsBind);
} else {
  gsBind();
}
