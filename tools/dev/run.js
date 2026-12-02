'use strict';

/* 验证入口:node tools/dev/run.js [--map] [--dbserver] [case名...]
   流程:建 .tmp-test 临时副本 → 起服务 → 顺序跑 cases/*.js → 清理(杀服务/Chrome;
   成功删 .tmp-test,失败保留现场)。stdout 只回传一行 JSON 断言摘要;
   过程日志:.tmp-test/last-run.log、server.log。 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// node v20 缺全局 WebSocket:带 flag 重启自身一次
if (typeof WebSocket !== 'function') {
  const r = spawnSync(process.execPath, ['--experimental-websocket', __filename, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(r.status == null ? 1 : r.status);
}

const env = require('./lib/env');
const assert = require('./lib/assert');

async function main() {
  const argv = process.argv.slice(2);
  const opts = { map: argv.includes('--map'), dbserver: argv.includes('--dbserver') };
  const wanted = argv.filter((a) => !a.startsWith('--')).map((a) => a.replace(/\.js$/, ''));

  const casesDir = path.join(__dirname, 'cases');
  const all = fs.readdirSync(casesDir).filter((f) => f.endsWith('.js')).sort();
  const chosen = wanted.length ? all.filter((f) => wanted.includes(f.replace(/\.js$/, ''))) : all;
  if (wanted.length && !chosen.length) {
    process.stdout.write(JSON.stringify({ suite: wanted.join(','), error: '未找到用例,可用: ' + all.join(', ') }) + '\n');
    process.exitCode = 1;
    return;
  }

  const paths = env.setup(opts);
  const logFd = fs.openSync(path.join(paths.tmpDir, 'last-run.log'), 'a');
  const realLog = console.log.bind(console);
  const realErr = console.error.bind(console);
  console.log = console.info = console.warn = console.error = (...a) => {
    try { fs.writeSync(logFd, a.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ') + '\n'); } catch (e) {}
  };

  let server = null;
  let chrome = null;
  let crashed = false;
  try {
    const serverMod = require('./lib/server');
    server = await serverMod.start({ envDir: paths.envDir, dbserverDir: paths.dbserverDir });
    console.log('[run] 服务就绪 ' + server.base);

    const ctx = {
      base: server.base,
      envDir: paths.envDir,
      tmpDir: paths.tmpDir,
      api: {
        async get(p) {
          const r = await fetch(server.base.replace(/\/$/, '') + p);
          return { status: r.status, data: await r.json().catch(() => null) };
        },
        async post(p, body) {
          const r = await fetch(server.base.replace(/\/$/, '') + p, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          });
          return { status: r.status, data: await r.json().catch(() => null) };
        }
      },
      async chrome() {
        if (!chrome) chrome = await require('./lib/chrome').launch({ profileDir: path.join(paths.tmpDir, 'chrome-profile') });
        return chrome;
      }
    };

    for (const file of chosen) {
      const started = Date.now();
      try {
        const runCase = require(path.join(casesDir, file));
        await runCase(ctx);
        console.log('[run] ' + file + ' 完成,用时 ' + (Date.now() - started) + 'ms');
      } catch (e) {
        crashed = true;
        assert.fail('case:' + file, (e && e.stack ? e.stack : String(e)).slice(0, 200));
      }
    }
  } catch (e) {
    crashed = true;
    assert.fail('boot', (e && e.message ? e.message : String(e)).slice(0, 200));
  } finally {
    console.log = realLog;
    console.error = realErr;
    try { fs.closeSync(logFd); } catch (e) {}
    if (chrome) { try { await chrome.close(); } catch (e) {} }
    if (server) await server.stop();
  }

  const ok = assert.summarize(chosen.join(','));
  env.teardown(crashed); // 失败保留 .tmp-test(last-run.log/server.log)现场
  if (!ok || crashed) process.exitCode = 1;
}

main().catch((e) => { process.stderr.write(String(e && e.stack ? e.stack : e) + '\n'); process.exitCode = 1; });
