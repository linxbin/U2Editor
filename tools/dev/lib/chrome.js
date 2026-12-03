'use strict';

/* 无头 Chrome + CDP 最小驱动:eval / navigate / click / wait / screenshot。
   close() 走 Browser.close 精确退出自己起的实例,不碰用户浏览器。 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { TMP } = require('./env');

const CHROME = process.env.DBEDITOR_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    const listeners = new Map();
    let nextId = 1;
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { method, res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      // CDP 事件订阅(如 Runtime.exceptionThrown 捕获页面 JS 异常)
      on(method, fn) {
        if (!listeners.has(method)) listeners.set(method, []);
        listeners.get(method).push(fn);
      },
      close() { try { ws.close(); } catch (e) {} }
    });
    ws.onerror = () => { for (const p of pending.values()) p.rej(new Error('WebSocket 错误')); pending.clear(); };
    ws.onclose = () => { for (const p of pending.values()) p.rej(new Error('WebSocket 已关闭')); pending.clear(); };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(p.method + ': ' + msg.error.message));
        else p.res(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) { try { fn(msg.params); } catch (e) {} }
      }
    };
  });
}

async function launch({ profileDir } = {}) {
  if (typeof WebSocket !== 'function') {
    throw new Error('缺少全局 WebSocket:node v20 需 --experimental-websocket(run.js 会自动带 flag 重启)');
  }
  const args = [
    '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--user-data-dir=' + (profileDir || path.join(TMP, 'chrome-profile')),
    '--window-size=1200,900', 'about:blank'
  ];
  const child = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  let wsPort = null;
  child.stderr.on('data', (d) => {
    stderr += d.toString();
    if (!wsPort) {
      const m = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) wsPort = Number(m[1]);
    }
  });

  const deadline = Date.now() + 15000;
  while (!wsPort && Date.now() < deadline && child.exitCode === null) await sleep(150);
  if (!wsPort) throw new Error('未等到 Chrome DevTools 端口:' + stderr.slice(-300));

  let pageWs = null;
  while (Date.now() < deadline && !pageWs && child.exitCode === null) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${wsPort}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) pageWs = page.webSocketDebuggerUrl;
    } catch (e) { await sleep(150); }
  }
  if (!pageWs) throw new Error('未找到 Chrome page target');

  const page = await connect(pageWs);
  await page.send('Page.enable');
  await page.send('Runtime.enable');

  // 浏览器级连接只用于 Browser.close;连不上则回退 kill 进程
  let browser = null;
  try {
    const ver = await (await fetch(`http://127.0.0.1:${wsPort}/json/version`)).json();
    browser = await connect(ver.webSocketDebuggerUrl);
  } catch (e) { browser = null; }

  async function evalJs(expr) {
    const r = await page.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      const detail = (d.exception && (d.exception.description || d.exception.value)) || d.text;
      throw new Error('eval 失败: ' + String(detail).slice(0, 200));
    }
    return r.result ? r.result.value : undefined;
  }

  async function navigate(url) {
    await page.send('Page.navigate', { url });
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      try { if (await evalJs('document.readyState === "complete"')) return; } catch (e) { /* 导航中 */ }
      await sleep(150);
    }
    throw new Error('页面加载超时: ' + url);
  }

  async function click(sel) {
    const ok = await evalJs('(function(){var el=document.querySelector(' + JSON.stringify(sel) +
      ');if(!el)return false;el.click();return true;})()');
    if (!ok) throw new Error('未找到可点击元素: ' + sel);
    return true;
  }

  async function wait(expr, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      let v = false;
      try { v = await evalJs('(' + expr + ')'); } catch (e) { /* 表达式尚未可用 */ }
      if (v) return v;
      await sleep(150);
    }
    throw new Error('等待超时: ' + String(expr).slice(0, 120));
  }

  async function screenshot(file, { width = 1200, height = 900 } = {}) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const r = await page.send('Page.captureScreenshot', { format: 'png' });
    await page.send('Emulation.clearDeviceMetricsOverride', {});
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  async function close() {
    try { if (browser) await browser.send('Browser.close'); else await page.send('Browser.close'); } catch (e) { /* 已退出 */ }
    const end = Date.now() + 5000;
    while (child.exitCode === null && Date.now() < end) await sleep(100);
    if (child.exitCode === null) { try { child.kill(); } catch (e) {} }
  }

  return { eval: evalJs, navigate, click, wait, screenshot, close, on: page.on };
}

module.exports = { launch, CHROME };
