'use strict';

/* 全局搜索:聚合各工作台的名称索引与全文搜索,返回带跳转信息的统一结果。纯读取,不写盘。 */

const MAX_QUERY_LEN = 100;
const GROUP_CAP = 8;

function create(options) {
  const itemWorkbench = options.itemWorkbench;
  const monsterWorkbench = options.monsterWorkbench;
  const mapWorkbench = options.mapWorkbench;
  const npcWorkbench = options.npcWorkbench;
  const growthWorkbench = options.growthWorkbench;
  const taskWorkbench = options.taskWorkbench;
  const scriptWorkbench = options.scriptWorkbench;
  const textWorkbench = options.textWorkbench;
  const gmcmdcatalog = options.gmcmdcatalog;

  function search(rawQuery, rawLimit) {
    const query = String(rawQuery == null ? '' : rawQuery).trim().slice(0, MAX_QUERY_LEN);
    const result = { query, total: 0, groups: [], errors: [] };
    if (!query) return result;

    const cap = Math.min(20, Math.max(1, Number(rawLimit) || GROUP_CAP));
    const needle = query.toLowerCase();
    const digitsOnly = /^\d+$/.test(query);

    const textOf = (value) => String(value == null ? '' : value);
    const has = (value) => textOf(value).toLowerCase().indexOf(needle) >= 0;
    const rankOf = (value) => {
      const s = textOf(value).toLowerCase();
      if (s === needle) return 0;
      if (s.indexOf(needle) === 0) return 1;
      return 2;
    };
    const bestRank = (row, fields) => {
      let best = 9;
      for (const f of fields) {
        const r = rankOf(row[f]);
        if (r < best) best = r;
      }
      return best;
    };
    const sortHits = (hits, fields, nameOf) =>
      hits.sort(
        (a, b) =>
          bestRank(a, fields) - bestRank(b, fields) ||
          textOf(nameOf(a)).localeCompare(textOf(nameOf(b)), 'zh-CN')
      );
    const matchRows = (rows, fields) => rows.filter((row) => fields.some((f) => has(row[f])));

    const pushGroup = (key, label, total, items) => {
      if (!total) return;
      result.groups.push({ key, label, total, more: total > items.length, items });
      result.total += total;
    };
    const source = (key, fn) => {
      try {
        fn();
      } catch (e) {
        result.errors.push({ key, message: e && e.message ? String(e.message) : String(e) });
      }
    };

    source('items', () => {
      const items = itemWorkbench.list().items || [];
      const hits = sortHits(matchRows(items, ['name']), ['name'], (it) => it.name);
      pushGroup('items', '物品', hits.length, hits.slice(0, cap).map((it) => ({
        title: it.name,
        meta: '编号 ' + (it.idx == null ? '-' : it.idx) + ' · ' + (it.type || '物品'),
        jump: { view: 'item', itemIndex: it.index }
      })));
    });

    source('monsters', () => {
      const monsters = monsterWorkbench.list().monsters || [];
      const hits = sortHits(matchRows(monsters, ['name']), ['name'], (m) => m.name);
      pushGroup('monsters', '怪物', hits.length, hits.slice(0, cap).map((m) => ({
        title: m.name,
        meta: '刷怪 ' + (m.spawnCount || 0) + ' · 爆率文件 ' + (m.dropFiles || 0),
        jump: { view: 'monster', name: m.name }
      })));
    });

    source('maps', () => {
      const maps = mapWorkbench.list().maps || [];
      const hits = sortHits(matchRows(maps, ['map', 'name']), ['map', 'name'], (m) => m.map);
      pushGroup('maps', '地图', hits.length, hits.slice(0, cap).map((m) => ({
        title: m.map,
        meta: (m.name ? m.name + ' · ' : '') + 'NPC ' + (m.npcs || 0) + ' · 刷怪 ' + (m.spawns || 0),
        jump: { view: 'map', key: m.key }
      })));
    });

    source('npcs', () => {
      const npcs = npcWorkbench.list().npcs || [];
      const hits = sortHits(matchRows(npcs, ['name', 'script']), ['name', 'script'], (n) => n.name || n.script);
      pushGroup('npcs', 'NPC', hits.length, hits.slice(0, cap).map((n) => ({
        title: n.name || n.script,
        meta: n.script + ' · ' + (n.mapName || n.map || ''),
        jump: { view: 'npc', index: n.index }
      })));
    });

    source('skills', () => {
      const skills = growthWorkbench.list().skills || [];
      const hits = sortHits(matchRows(skills, ['name']), ['name'], (s) => s.name);
      pushGroup('skills', '技能', hits.length, hits.slice(0, cap).map((s) => ({
        title: s.name,
        meta: (s.jobLabel || '') + ' · MagID ' + s.id,
        jump: { view: 'skill', skillId: s.id }
      })));
    });

    source('scripts', () => {
      const sr = scriptWorkbench.search(query, cap);
      pushGroup('scripts', '脚本', sr.total, (sr.results || []).slice(0, cap).map((r) => ({
        title: r.name,
        meta: '第 ' + r.line + ' 行 · ' + textOf(r.text).slice(0, 80),
        jump: { view: 'script', name: r.name, line: r.line }
      })));
    });

    source('tasks', () => {
      const tasks = taskWorkbench.list().tasks || [];
      const hits = tasks.filter((t) => has(t.name) || (digitsOnly && String(t.id) === query));
      hits.sort(
        (a, b) =>
          bestRank(a, ['name']) - bestRank(b, ['name']) ||
          Number(a.id) - Number(b.id)
      );
      pushGroup('tasks', '任务', hits.length, hits.slice(0, cap).map((t) => ({
        title: t.name || ('任务 #' + t.id),
        meta: '#' + t.id + (t.enabled ? ' · 已启用' : ' · 未启用') + (t.module ? ' · ' + t.module : ''),
        jump: { view: 'task', id: t.id }
      })));
    });

    source('texts', () => {
      const tr = textWorkbench.search(query, cap);
      pushGroup('texts', '文案', tr.total, (tr.results || []).slice(0, cap).map((r) => ({
        title: r.label || r.key,
        meta: r.sourceLabel + ' · 第 ' + r.line + ' 行 · ' + textOf(r.text).slice(0, 80),
        jump: { view: 'text', source: r.source, index: r.index }
      })));
    });

    source('gm', () => {
      const commands = gmcmdcatalog.list() || [];
      const hits = sortHits(
        commands.filter((c) => has(c.name) || has(c.desc) || has(c.usage)),
        ['name'],
        (c) => c.name
      );
      pushGroup('gm', 'GM 命令', hits.length, hits.slice(0, cap).map((c) => ({
        title: '@' + c.name,
        meta: (c.category ? c.category + ' · ' : '') + c.desc,
        jump: { view: 'gm', name: c.name }
      })));
    });

    if (!result.errors.length) delete result.errors;
    return result;
  }

  return { search };
}

module.exports = { create };
