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
const audit = require('./lib/audit');

function loadCase(name, file, onError) {
  try {
    return { name, fn: require(file) };
  } catch (e) {
    onError(name + '(加载失败: ' + String(e && e.message ? e.message : e).slice(0, 120) + ')');
    return { name, fn: async () => { throw new Error('用例加载失败'); } };
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = {
    map: argv.includes('--map'),
    dbserver: argv.includes('--dbserver'),
    keep: argv.includes('--keep') // 成功后也保留 .tmp-test(如需查看截图产物);下次运行 setup 自然重置
  };
  const wanted = argv.filter((a) => !a.startsWith('--'));

  const casesDir = path.join(__dirname, 'cases');
  const all = fs.readdirSync(casesDir).filter((f) => f.endsWith('.js')).sort();
  // wanted 支持两种写法:cases 里的用例名(safety)或任意 .js 文件路径(一次性用例)。
  // 选中即预加载:.tmp-test 会被 setup 清空,一次性用例文件必须在清理前进内存
  const chosen = [];
  let missing = null;
  if (!wanted.length) {
    for (const f of all) chosen.push(loadCase(f.replace(/\.js$/, ''), path.join(casesDir, f), (m) => { missing = m; }));
  } else {
    for (const w of wanted) {
      const asFile = path.resolve(w);
      if (/\.js$/i.test(w) && fs.existsSync(asFile)) chosen.push(loadCase(path.basename(w), asFile, (m) => { missing = m; }));
      else if (all.includes(w.replace(/\.js$/, '') + '.js')) chosen.push(loadCase(w.replace(/\.js$/, ''), path.join(casesDir, w.replace(/\.js$/, '') + '.js'), (m) => { missing = m; }));
      else missing = w;
    }
  }
  if (missing) {
    process.stdout.write(JSON.stringify({ suite: missing, error: '未找到或加载失败,可用: ' + all.map((f) => f.replace(/\.js$/, '')).join(', ') }) + '\n');
    process.exitCode = 1;
    return;
  }

  // 红线守护(AGENTS.md §2):启动前静态审计写盘链路,并对真实数据做运行前快照
  const auditFails = audit.writeGuards();
  assert.check('写入链路审计(备份/回环绑定)', auditFails.length === 0, auditFails.slice(0, 5).join(' | '));
  const realSnap = env.snapshotRealEnv();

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
      dbserverDir: paths.dbserverDir,
      tmpDir: paths.tmpDir,
      style: require('./lib/style'), // 程序化样式断言:间距/溢出/调色板(AGENTS.md §8 纪律4)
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

    for (const item of chosen) {
      const started = Date.now();
      try {
        await item.fn(ctx);
        console.log('[run] ' + item.name + ' 完成,用时 ' + (Date.now() - started) + 'ms');
      } catch (e) {
        crashed = true;
        assert.fail('case:' + item.name, (e && e.stack ? e.stack : String(e)).slice(0, 200));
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

  // 红线守护:运行期间真实数据目录不得有任何变化
  const realDiff = env.diffRealEnv(realSnap);
  assert.check('真实数据目录未被修改', realDiff.length === 0, realDiff.slice(0, 5).join('; '));

  const ok = assert.summarize(chosen.map((c) => c.name).join(','));
  // teardown(keep=true 表示保留):失败或 --keep 时保留 .tmp-test 现场,正常成功即删
  env.teardown(crashed || opts.keep);
  if (!ok || crashed) process.exitCode = 1;
}

main().catch((e) => { process.stderr.write(String(e && e.stack ? e.stack : e) + '\n'); process.exitCode = 1; });
