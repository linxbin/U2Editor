'use strict';

/* 启动编辑器服务(指向临时副本),等待就绪;只管理自己 spawn 的子进程。 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ROOT, TMP } = require('./env');

const LOG = path.join(TMP, 'server.log');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function tailLog() {
  try { return fs.readFileSync(LOG, 'utf8').slice(-800); } catch (e) { return '(无日志)'; }
}

// 红线(AGENTS.md §2):测试服务只允许指向临时副本,拒绝任何真实数据目录
function assertUnderTmp(p, label) {
  const resolved = path.resolve(p || '');
  const tmp = path.resolve(TMP);
  if (resolved !== tmp && !resolved.startsWith(tmp + path.sep)) {
    throw new Error('安全护栏:' + label + ' 必须位于 .tmp-test 内,拒绝启动服务: ' + resolved);
  }
}

async function start({ port = 8903, envDir, dbserverDir } = {}) {
  assertUnderTmp(envDir, 'DBEDITOR_ENVIR_DIR');
  if (dbserverDir) assertUnderTmp(dbserverDir, 'DBEDITOR_DBSERVER_DIR');
  const env = { ...process.env, PORT: String(port), DBEDITOR_ENVIR_DIR: envDir, DBEDITOR_NO_OPEN: '1' };
  if (dbserverDir) env.DBEDITOR_DBSERVER_DIR = dbserverDir;

  const fd = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', fd, fd] });

  // 端口被占时 server 自动 +1,实际地址从启动日志解析
  const deadline = Date.now() + 30000;
  let base = null;
  while (Date.now() < deadline) {
    await sleep(200);
    if (child.exitCode !== null) throw new Error('编辑器服务提前退出,日志:\n' + tailLog());
    const m = tailLog().match(/地址：\s*(http:\/\/\S+)/);
    if (m) { base = m[1]; break; }
  }
  if (!base) throw new Error('未等到服务地址,日志:\n' + tailLog());

  let ready = false;
  while (Date.now() < deadline) {
    try {
      // 收到任何 HTTP 响应即视为就绪(具体接口健康由用例自行断言)
      await fetch(base + 'api/state');
      ready = true;
      break;
    } catch (e) { /* 未就绪 */ }
    if (child.exitCode !== null) throw new Error('编辑器服务提前退出,日志:\n' + tailLog());
    await sleep(300);
  }
  if (!ready) throw new Error('服务未就绪(HTTP 超时),日志:\n' + tailLog());

  return {
    child,
    base,
    async stop() {
      if (child.exitCode === null) child.kill();
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      try { fs.closeSync(fd); } catch (e) {}
    }
  };
}

module.exports = { start };
