'use strict';

/* UI 冒烟:遍历全部基础页签与工作台入口,断言导航生效、无错误提示、无 JS 异常。
   界面改动的默认验证用例(AGENTS.md §8"改哪测哪"),替代一次性脚本;不截图,全部数据断言。
   dbsv(玩家数据)在未加 --dbserver 时跳过:服务会回落到真实 DBServer 目录,冒烟不应触碰。 */

const A = require('../lib/assert');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function sel(kind, target) {
  return kind === 'tab'
    ? '.data-tab[data-basic-tab="' + target + '"]'
    : '.work-item[data-work-target="' + target + '"]';
}

module.exports = async function ui(ctx) {
  const ch = await ctx.chrome();
  const jsErrors = [];
  ch.on('Runtime.exceptionThrown', (p) => {
    const d = p && p.exceptionDetails;
    if (!d) return;
    const msg = String((d.exception && (d.exception.description || d.exception.value)) || d.text || '').split('\n')[0].slice(0, 160);
    jsErrors.push(msg || '(未知异常)');
  });

  await ch.navigate(ctx.base);
  await ch.wait('document.getElementById("statusText").textContent.indexOf("已打开") === 0', 20000);

  const tabs = await ch.eval('Array.from(document.querySelectorAll(".data-tab[data-basic-tab]")).map(function(el){return el.dataset.basicTab;})');
  const works = await ch.eval('Array.from(document.querySelectorAll(".work-item[data-work-target]")).map(function(el){return el.dataset.workTarget;})');
  A.check('页签入口数量 > 0', Array.isArray(tabs) && tabs.length > 0, JSON.stringify(tabs));
  A.check('工作台入口数量 > 0', Array.isArray(works) && works.length > 0, JSON.stringify(works));

  const entries = []
    .concat(tabs.map((t) => ({ kind: 'tab', target: t })))
    .concat(works.map((t) => ({ kind: 'work', target: t })))
    .filter((e) => ctx.dbserverDir || e.target !== 'dbsv');

  const toastState = () => ch.eval('(function(){var t=document.getElementById("toast");return t?{cls:t.className,text:t.textContent}:null;})()');

  const navFails = [];
  const toastFails = [];
  for (const e of entries) {
    const s = sel(e.kind, e.target);
    const before = await toastState();
    try {
      await ch.click(s);
      await ch.wait('document.querySelector(' + JSON.stringify(s) + ').classList.contains("active")', 10000);
    } catch (err) {
      navFails.push(e.target);
      continue;
    }
    await sleep(200);
    const after = await toastState();
    const toastErr = after && /(^|\s)err(\s|$)/.test(after.cls) && /(^|\s)show(\s|$)/.test(after.cls) &&
      (!before || before.text !== after.text || before.cls !== after.cls);
    if (toastErr) toastFails.push(e.target + ': ' + String(after.text || '').slice(0, 60));
  }

  A.check('全部入口导航生效', navFails.length === 0, navFails.join(','));
  A.check('入口打开无错误提示', toastFails.length === 0, toastFails.slice(0, 5).join(' | '));
  A.check('无 JS 运行期异常', jsErrors.length === 0, jsErrors.slice(0, 5).join(' | '));

  // 收尾:回到数据库页签,视图应正常可见
  await ch.click('.data-tab[data-basic-tab="db"]');
  const dbVisible = await ch.wait('!document.getElementById("dbView").classList.contains("hidden")', 10000)
    .then(() => true).catch(() => false);
  A.check('返回数据库视图正常', dbVisible, 'dbView 未显示');
};
