'use strict';

/* 红线静态审计(AGENTS.md §2):把"写盘必须先备份""只监听 127.0.0.1"变成可执行检查。
   规则:
   1. lib/*.js 与 server.js 中每个 fs 写调用(writeFileSync/appendFileSync/createWriteStream/
      renameSync/unlinkSync/rmSync/truncateSync/copyFileSync/writeSync)必须满足其一:
      - 文件位于 CORE_FILES:备份/原子替换/回滚原语所在文件,已人工审阅登记;
      - 同一行或前 15 行内出现 backupFile( / writeFileLines( / backupText(;
      - 写调用行或上一行带 audit-ok 注释,写明豁免理由(如新建文件无原文件可备份)。
   2. server.js 必须显式绑定 127.0.0.1。
   局限:只匹配 fs.* 源码调用、不解析 AST;已有备份调用的文件里新增旁路写点
   不会被本审计捕获,靠代码 review 兜底。新增 core 文件必须逐行审阅后再登记。 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const LIB = path.join(ROOT, 'lib');
const SERVER = path.join(ROOT, 'server.js');

// 拥有备份/原子写/回滚原语的文件(登记前逐行确认为何不需要毗邻备份)
const CORE_FILES = new Set(['configs.js', 'dbe.js', 'dbserver.js', 'backups.js', 'npccreator.js']);

const MUTATING = /\bfs\.(writeFileSync|appendFileSync|createWriteStream|renameSync|unlinkSync|rmSync|truncateSync|copyFileSync|writeSync)\s*\(/;
const BACKUP_NEAR = /backupFile\(|writeFileLines\(|backupText\(/;
const WINDOW = 15;

function scanFile(file, label, violations) {
  if (CORE_FILES.has(label)) return;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!MUTATING.test(lines[i])) continue;
    const window = lines.slice(Math.max(0, i - WINDOW), i + 1).join('\n');
    if (BACKUP_NEAR.test(window)) continue;
    if (/audit-ok/.test(lines[i]) || /audit-ok/.test(lines[i - 1] || '')) continue;
    violations.push(label + ':' + (i + 1) + ' 写盘未毗邻备份调用且无 audit-ok 说明: ' + lines[i].trim().slice(0, 100));
  }
}

function writeGuards() {
  const violations = [];
  for (const f of fs.readdirSync(LIB).filter((n) => /\.js$/.test(n)).sort()) {
    scanFile(path.join(LIB, f), f, violations);
  }
  scanFile(SERVER, 'server.js', violations);

  if (!/\.listen\([^)]*'127\.0\.0\.1'/.test(fs.readFileSync(SERVER, 'utf8'))) {
    violations.push('server.js 未显式绑定 127.0.0.1(红线:不得监听外部地址)');
  }
  return violations;
}

module.exports = { writeGuards };
