'use strict';

/* 样式回归:程序化断言代替截图(AGENTS.md §8 验证纪律第4条)。覆盖:
   - 真实页面:默认打开数据库视图后,间距(.topbar/.data-bar/.brand 水平轴)、
     溢出(.topbar/.data-bar)、调色板(body 全量;allowlist = §5 核心色板 ∪ styles.css 声明色值)
   - 负样本:注入违规 DOM,确认三个检查器都能抓到违规(防止检查器失效后静默通过)
   选择器与阈值贴着 styles.css 现状写;CSS 结构调整后同步维护。 */

const A = require('../lib/assert');

module.exports = async function style(ctx) {
  const ch = await ctx.chrome();
  await ch.navigate(ctx.base);
  // init 打开 stditems.db 后 statusText 变为「已打开 ...」
  await ch.wait('document.getElementById("statusText").textContent.indexOf("已打开") === 0', 20000);

  // ---- 真实页面 ----
  const sp = await ctx.style.checkSpacing(ch, [
    { sel: '.topbar', minGap: 8 },
    { sel: '.data-bar', minGap: 4 },
    { sel: '.brand', minGap: 8 }
  ]);
  A.check('间距:检查容器数 > 0', sp.checked > 0, 'checked=' + sp.checked);
  A.check('间距:真实页面无违规', sp.violations.length === 0, JSON.stringify(sp.violations.slice(0, 5)));

  const ov = await ctx.style.checkOverflow(ch, ['.topbar', '.data-bar']);
  A.check('溢出:检查元素数 > 0', ov.checked > 0, 'checked=' + ov.checked);
  A.check('溢出:真实页面无违规', ov.violations.length === 0, JSON.stringify(ov.violations.slice(0, 5)));

  const pal = await ctx.style.checkPalette(ch, { root: 'body' });
  A.check('调色板:检查元素数 > 0', pal.checked > 0, 'checked=' + pal.checked);
  A.check('调色板:真实页面无违规', pal.violations.length === 0, JSON.stringify(pal.violations.slice(0, 5)));

  // ---- 负样本:检查器必须能抓到违规 ----
  await ch.eval('(function(){' +
    'const box = document.createElement("div");' +
    'box.id = "dev-probe-spacing";' +
    'box.style.cssText = "position:fixed;left:-600px;top:0;display:flex;gap:0";' +
    'box.innerHTML = \'<i style="width:10px;height:10px"></i><i style="width:10px;height:10px"></i>\';' +
    'const ovf = document.createElement("div");' +
    'ovf.id = "dev-probe-overflow";' +
    'ovf.style.cssText = "position:fixed;left:-600px;top:0;width:20px;height:20px";' +
    'ovf.innerHTML = \'<div style="width:100px;height:10px"></div>\';' +
    'const col = document.createElement("span");' +
    'col.id = "dev-probe-palette";' +
    'col.style.color = "#123456";' +
    'col.textContent = "probe";' +
    'document.body.append(box, ovf, col);' +
    'return true;})()');
  try {
    const spBad = await ctx.style.checkSpacing(ch, [{ sel: '#dev-probe-spacing', minGap: 4 }]);
    A.check('间距:负样本被检出(相邻间距 0)', spBad.violations.length > 0, JSON.stringify(spBad.violations));
    const ovBad = await ctx.style.checkOverflow(ch, ['#dev-probe-overflow']);
    A.check('溢出:负样本被检出(20px 容器装 100px 子元素)', ovBad.violations.length > 0, JSON.stringify(ovBad.violations));
    const palBad = await ctx.style.checkPalette(ch, { root: '#dev-probe-palette' });
    A.check('调色板:负样本被检出(#123456 未声明于 CSS)', palBad.violations.length > 0, JSON.stringify(palBad.violations));
  } finally {
    await ch.eval('(function(){for(const id of ["dev-probe-spacing","dev-probe-overflow","dev-probe-palette"]){const el=document.getElementById(id);if(el)el.remove();}return true;})()');
  }
};
