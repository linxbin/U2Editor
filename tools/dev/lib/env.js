'use strict';

/* 临时数据副本管理(.tmp-test)。测试绝不碰真实数据,见 AGENTS.md §2/§8。 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const TMP = path.join(ROOT, '.tmp-test');

const REAL_ENVIR = process.env.DBEDITOR_REAL_ENVIR || path.join(ROOT, '..', '..', 'GameServer', 'Envir');
const REAL_DBSERVER = process.env.DBEDITOR_REAL_DBSERVER || path.join(ROOT, '..', '..', 'DBServer');

function tarCopy(src, dst, excludes) {
  if (!fs.existsSync(src)) throw new Error('源目录不存在:' + src);
  fs.mkdirSync(dst, { recursive: true });
  // tar 包用相对路径:GNU tar 会把 "D:\..." 的盘符冒号当成远程主机
  const tarFile = '.copy.tar';
  const args = ['-cf', tarFile];
  for (const name of excludes) args.push('--exclude=' + name);
  args.push('-C', src, '.');
  let r = spawnSync('tar', args, { stdio: 'pipe', cwd: TMP });
  if (r.status !== 0) throw new Error('tar 打包失败(' + src + '):' + String(r.stderr).slice(0, 300));
  r = spawnSync('tar', ['-xf', tarFile, '-C', dst], { stdio: 'pipe', cwd: TMP });
  if (r.status !== 0) throw new Error('tar 解包失败(' + dst + '):' + String(r.stderr).slice(0, 300));
  fs.unlinkSync(path.join(TMP, tarFile));
}

// 一次性用例(.tmp-test/dev-*.js)在 setup 清空时保活,便于失败后重跑
function stashDevCases() {
  const stash = [];
  try {
    for (const f of fs.readdirSync(TMP)) {
      if (/^dev-.*\.js$/.test(f)) stash.push({ name: f, buf: fs.readFileSync(path.join(TMP, f)) });
    }
  } catch (e) { /* TMP 不存在 */ }
  return stash;
}

function setup({ map = false, dbserver = false } = {}) {
  const stash = stashDevCases();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  tarCopy(REAL_ENVIR, path.join(TMP, 'Envir'), map ? [] : ['map']);
  if (dbserver) tarCopy(REAL_DBSERVER, path.join(TMP, 'DBServer'), []);
  for (const item of stash) fs.writeFileSync(path.join(TMP, item.name), item.buf);
  return {
    tmpDir: TMP,
    envDir: path.join(TMP, 'Envir'),
    dbserverDir: dbserver ? path.join(TMP, 'DBServer') : null
  };
}

// 递归记录目录下每个文件的 size:mtimeMs(不纳入 atime,读取副本不影响结果)
function walkStats(root) {
  const out = new Map();
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) { stack.push(full); continue; }
      try {
        const st = fs.statSync(full);
        out.set(path.relative(root, full), st.size + ':' + Math.round(st.mtimeMs));
      } catch (e) { /* 统计瞬间被删 */ }
    }
  }
  return out;
}

// 真实数据红线守护:运行前快照,运行后比对,任何新增/修改/删除都视为违规
function snapshotRealEnv() {
  if (!fs.existsSync(REAL_ENVIR)) return null;
  return walkStats(REAL_ENVIR);
}

function diffRealEnv(snap) {
  if (!snap) return [];
  const now = walkStats(REAL_ENVIR);
  const diffs = [];
  for (const [k, v] of snap) {
    if (!now.has(k)) diffs.push('删除:' + k);
    else if (now.get(k) !== v) diffs.push('修改:' + k);
  }
  for (const k of now.keys()) {
    if (!snap.has(k)) diffs.push('新增:' + k);
  }
  return diffs;
}

// keep=true 时保留现场(失败排查);成功即删
function teardown(keep) {
  if (keep) return;
  // Windows 上句柄释放有延迟,短重试
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch (e) {
      if (i === 4) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

module.exports = { ROOT, TMP, setup, teardown, snapshotRealEnv, diffRealEnv };
