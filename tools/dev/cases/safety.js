'use strict';

/* 稳定安全回归(跨功能不变量,不绑具体功能)。目标接口:/api/config/gmwork*(GM 命令清单,
   唯一写操作是增删 GMCmd.txt 整行,其他内容逐字节保留)。覆盖:
   - 写前备份产生、备份内容 = 写前字节
   - 未改动行逐字节不变;换行符与末尾换行保持
   - 陈旧 expected → 409;非法输入 → 400;no-op 不写盘不备份
   预期值一律现算(GET 的 sha1/eol/trailing、磁盘字节),不硬编码。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const A = require('../lib/assert');

function sha1(buf) { return crypto.createHash('sha1').update(buf).digest('hex'); }

function splitLines(buf, eol) {
  const lines = [];
  let start = 0;
  for (let i = 0; i + eol.length <= buf.length; i++) {
    let hit = buf[i] === eol[0];
    if (hit && eol.length === 2) hit = buf[i + 1] === eol[1];
    if (hit) {
      lines.push(buf.slice(start, i));
      i += eol.length - 1;
      start = i + 1;
    }
  }
  const trailing = start === buf.length;
  if (start < buf.length) lines.push(buf.slice(start));
  return { lines, trailing };
}

function joinLines(lines, eol, trailing) {
  const parts = [];
  for (let i = 0; i < lines.length; i++) {
    if (i) parts.push(eol);
    parts.push(lines[i]);
  }
  if (trailing) parts.push(eol);
  return Buffer.concat(parts);
}

function isCmd(line, target) {
  return line.toString('latin1').trim().toLowerCase() === '@' + target;
}

module.exports = async function safety(ctx) {
  const st = await ctx.api.get('/api/state');
  A.equal('GET /api/state', st.status, 200);

  const g1 = await ctx.api.get('/api/config/gmwork');
  A.equal('GET /api/config/gmwork', g1.status, 200);
  const wl = g1.data && g1.data.whitelist;
  if (!A.check('前置:GMCmd.txt 存在且有已启用命令',
    wl && wl.exists && Array.isArray(wl.enabledNames) && wl.enabledNames.length > 0,
    'whitelist=' + JSON.stringify(wl && { exists: wl.exists, sha1: wl.sha1, enabled: wl.enabledNames && wl.enabledNames.length }))) return;

  const cmdPath = path.join(ctx.envDir, 'GMCmd.txt');
  const before = fs.readFileSync(cmdPath);
  const eol = Buffer.from(wl.eol === '\r\n' ? '\r\n' : '\n', 'latin1');
  const parsed = splitLines(before, eol);
  const target = wl.enabledNames[0];
  const origLine = parsed.lines.find((l) => isCmd(l, target));

  A.check('前置:GET sha1 与磁盘一致', wl.sha1 === sha1(before), 'api=' + wl.sha1 + ' disk=' + sha1(before));
  A.check('前置:目标命令原文为标准小写行', origLine && origLine.toString('latin1') === '@' + target,
    'origLine=' + (origLine && origLine.toString('latin1')));
  A.check('前置:(eol/trailing)字节模型自洽', Buffer.compare(joinLines(parsed.lines, eol, parsed.trailing), before) === 0);

  // 409:陈旧 expected 拒绝且不写盘
  const r409 = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [{ name: target, enabled: false }], expected: 'x' });
  A.equal('陈旧 expected 拒绝(409)', r409.status, 409);
  A.check('409 后文件字节不变', Buffer.compare(fs.readFileSync(cmdPath), before) === 0);

  // 400:非法输入拒绝且不写盘
  const r400a = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [], expected: wl.sha1 });
  A.equal('空 changes 拒绝(400)', r400a.status, 400);
  const r400b = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [{ name: 'no_such_cmd_xyz', enabled: true }], expected: wl.sha1 });
  A.equal('未收录命令拒绝(400)', r400b.status, 400);
  A.check('400 后文件字节不变', Buffer.compare(fs.readFileSync(cmdPath), before) === 0);

  // 正常写入:停用 target(删行),备份 + 未改动行逐字节不变
  const w1 = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [{ name: target, enabled: false }], expected: wl.sha1 });
  A.equal('停用命令写入(200)', w1.status, 200);
  A.check('返回 changed=true 且带 backup', !!(w1.data && w1.data.changed && typeof w1.data.backup === 'string'), JSON.stringify(w1.data));
  const backupPath = w1.data && w1.data.backup;
  A.check('备份落在同目录 备份/ 下', !!backupPath && fs.existsSync(backupPath) && backupPath.includes('备份'), 'backup=' + backupPath);
  A.check('备份内容 = 写入前字节', !!backupPath && Buffer.compare(fs.readFileSync(backupPath), before) === 0);

  const after1 = fs.readFileSync(cmdPath);
  const kept = parsed.lines.filter((l) => !isCmd(l, target));
  const model1 = joinLines(kept, eol, parsed.trailing);
  A.check('仅移除目标行,其余行逐字节不变', Buffer.compare(after1, model1) === 0,
    'after1=' + after1.toString('latin1').slice(0, 80) + ' model1=' + model1.toString('latin1').slice(0, 80));
  A.check('换行符与末尾换行保持', joinLines(splitLines(after1, eol).lines, eol, splitLines(after1, eol).trailing).equals(after1)
    && splitLines(after1, eol).trailing === parsed.trailing);

  const g2 = await ctx.api.get('/api/config/gmwork');
  A.check('写入后 GET 不再包含目标命令', !(g2.data.whitelist.enabledNames || []).includes(target),
    JSON.stringify(g2.data.whitelist.enabledNames));
  A.equal('GET sha1 与写入返回 sha1 一致', g2.data.whitelist.sha1, w1.data.sha1);
  A.equal('磁盘实际 sha1 与返回一致', sha1(after1), w1.data.sha1);

  // no-op:重复停用不写盘不备份
  const w2 = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [{ name: target, enabled: false }], expected: g2.data.whitelist.sha1 });
  A.equal('重复停用返回 200', w2.status, 200);
  A.check('no-op:changed=false 且无备份', !!(w2.data && w2.data.changed === false && w2.data.backup === null), JSON.stringify(w2.data));
  A.check('no-op 后字节不变', Buffer.compare(fs.readFileSync(cmdPath), after1) === 0);

  // 恢复:重新启用(标准形追加到末尾)
  const w3 = await ctx.api.post('/api/config/gmwork/whitelist', { changes: [{ name: target, enabled: true }], expected: g2.data.whitelist.sha1 });
  A.equal('重新启用写入(200)', w3.status, 200);
  const after2 = fs.readFileSync(cmdPath);
  const model2 = joinLines([...kept, Buffer.from('@' + target, 'latin1')], eol, parsed.trailing);
  A.check('恢复 = 标准行追加末尾,其余字节不变', Buffer.compare(after2, model2) === 0,
    'after2=' + after2.toString('latin1').slice(0, 80) + ' model2=' + model2.toString('latin1').slice(0, 80));

  const g3 = await ctx.api.get('/api/config/gmwork');
  A.check('恢复后 GET 重新包含目标命令', (g3.data.whitelist.enabledNames || []).includes(target));
  A.equal('恢复后磁盘 sha1 一致', sha1(after2), g3.data.whitelist.sha1);
};
