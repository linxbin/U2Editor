'use strict';

/* 程序化样式断言:相邻元素间距 / 溢出 / 调色板合规。用数据代替截图(AGENTS.md §8 验证纪律第4条)。
   用法(用例内,ch 为 lib/chrome.js 的实例):
     const ch = await ctx.chrome();
     await ch.navigate(ctx.base + '/');
     const r = await ctx.style.checkSpacing(ch, [{ sel: '.data-bar', minGap: 4 }]);
   三类检查统一返回 { checked, violations, truncated? },violations 为空即通过。
   局限:box-shadow / background-image(渐变)中的颜色不参与调色板检查;
        inline 元素(scrollWidth 恒为 0)不参与溢出检查;绝对/固定定位的子元素不参与间距检查。 */

const fs = require('fs');
const path = require('path');

// AGENTS.md §5 核心调色板(6 位小写)
const PALETTE = [
  '#11151c', '#141a23', '#151b25', '#0f141c', '#1a2431',
  '#263042', '#222b3a',
  '#dbe3ef', '#7f8da3', '#6f7f95', '#9fb0c8',
  '#3f7df0', '#1d2b44', '#35c08b', '#16281f', '#f0b429', '#3a2f16', '#ef5b5b', '#5a2630'
];

const DEFAULT_CSS = path.resolve(__dirname, '..', '..', '..', 'public', 'styles.css');
const MAX_VIOLATIONS = 50;

// 3/4/6/8 位 hex → 6/8 位小写;非法返回 null
function expandHex(h) {
  h = String(h).replace(/^#/, '').toLowerCase();
  if (h.length === 3 || h.length === 4) return '#' + h.split('').map((c) => c + c).join('');
  if (h.length === 6 || h.length === 8) return '#' + h;
  return null;
}

// 'rgb(r, g, b)' / 'rgba(r, g, b, a)' → 6/8 位 hex;全透明返回 null
function rgbToHex(str) {
  const m = String(str).match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/i);
  if (!m) return null;
  const hx = (n) => Number(n).toString(16).padStart(2, '0');
  if (m[4] !== undefined) {
    const a = parseFloat(m[4]);
    if (a <= 0) return null;
    if (a < 1) return '#' + hx(m[1]) + hx(m[2]) + hx(m[3]) + hx(Math.round(a * 255));
  }
  return '#' + hx(m[1]) + hx(m[2]) + hx(m[3]);
}

// 提取样式表中声明的全部色值(规范化为 6/8 位小写 hex)
function parseCssColors(file) {
  const css = fs.readFileSync(file || DEFAULT_CSS, 'utf8');
  const out = new Set();
  for (const m of css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    const norm = expandHex(m[0]);
    if (norm) out.add(norm);
  }
  for (const m of css.matchAll(/rgba?\([^)]*\)/g)) {
    const norm = rgbToHex(m[0]);
    if (norm) out.add(norm);
  }
  return out;
}

function normalizeSpecs(specs) {
  return (Array.isArray(specs) ? specs : [specs]).map((s) => (typeof s === 'string' ? { sel: s } : s));
}

function run(ch, fn, arg) {
  return ch.eval('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')');
}

// ---- 页内函数(经 toString 序列化注入,不能引用外部作用域) ----

function pageSpacing(specs) {
  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.classList.length) s += '.' + Array.from(el.classList).slice(0, 2).join('.');
    return s;
  };
  const violations = [];
  let checked = 0;
  for (const spec of specs) {
    const minGap = spec.minGap == null ? 4 : spec.minGap;
    const axis = spec.axis === 'y' ? 'y' : 'x';
    let boxes;
    try { boxes = document.querySelectorAll(spec.sel); } catch (e) { violations.push({ sel: spec.sel, error: '选择器非法' }); continue; }
    for (const box of boxes) {
      if (box.getClientRects().length === 0) continue;
      const kids = [];
      for (const el of box.children) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        kids.push({ el, r });
      }
      checked++;
      kids.sort((a, b) => (axis === 'x' ? a.r.left - b.r.left : a.r.top - b.r.top));
      for (let i = 1; i < kids.length; i++) {
        const a = kids[i - 1].r, b = kids[i].r;
        const overlap = axis === 'x'
          ? Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          : Math.min(a.right, b.right) - Math.max(a.left, b.left);
        if (overlap <= 0.5) continue; // 不同行/列
        const gap = axis === 'x' ? b.left - a.right : b.top - a.bottom;
        if (gap > -0.5 && gap < minGap) {
          violations.push({ sel: spec.sel, from: label(kids[i - 1].el), to: label(kids[i].el), axis, gap: Math.round(gap * 10) / 10 });
          if (violations.length >= 50) return { checked, violations, truncated: true };
        }
      }
    }
  }
  return { checked, violations };
}

function pageOverflow(specs) {
  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.classList.length) s += '.' + Array.from(el.classList).slice(0, 2).join('.');
    return s;
  };
  const violations = [];
  let checked = 0;
  for (const spec of specs) {
    const tol = spec.tol == null ? 2 : spec.tol;
    let boxes;
    try { boxes = document.querySelectorAll(spec.sel); } catch (e) { violations.push({ sel: spec.sel, error: '选择器非法' }); continue; }
    for (const el of boxes) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const cs = getComputedStyle(el);
      checked++;
      if (cs.overflowX === 'visible') {
        const d = el.scrollWidth - el.clientWidth;
        if (d > tol) violations.push({ sel: spec.sel, el: label(el), axis: 'x', overflow: d });
      }
      if (cs.overflowY === 'visible') {
        const d = el.scrollHeight - el.clientHeight;
        if (d > tol) violations.push({ sel: spec.sel, el: label(el), axis: 'y', overflow: d });
      }
    }
  }
  return { checked, violations };
}

function pagePalette(opts) {
  const allowSet = new Set(opts.allow);
  const hx = (n) => Number(n).toString(16).padStart(2, '0');
  const norm = (str) => {
    const m = String(str).match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/i);
    if (!m) return null;
    if (m[4] !== undefined) {
      const a = parseFloat(m[4]);
      if (a <= 0) return null;
      if (a < 1) return '#' + hx(m[1]) + hx(m[2]) + hx(m[3]) + hx(Math.round(a * 255));
    }
    return '#' + hx(m[1]) + hx(m[2]) + hx(m[3]);
  };
  const label = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.classList.length) s += '.' + Array.from(el.classList).slice(0, 2).join('.');
    return s;
  };
  const rootEl = document.querySelector(opts.root) || document.body;
  const violations = [];
  let checked = 0;
  for (const el of [rootEl, ...rootEl.querySelectorAll('*')]) {
    if (!(el instanceof Element)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') continue;
    checked++;
    const props = [['color', cs.color]];
    const bg = norm(cs.backgroundColor);
    if (bg) props.push(['background-color', bg]);
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      if (parseFloat(cs['border' + side + 'Width']) > 0) props.push(['border-' + side.toLowerCase() + '-color', cs['border' + side + 'Color']]);
    }
    if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) props.push(['outline-color', cs.outlineColor]);
    for (const pair of props) {
      const raw = pair[1];
      const c = typeof raw === 'string' && raw.charAt(0) === '#' ? raw : norm(raw);
      if (!c) continue;
      if (!allowSet.has(c)) {
        violations.push({ el: label(el), prop: pair[0], color: c });
        if (violations.length >= 50) return { checked, violations, truncated: true };
      }
    }
  }
  return { checked, violations };
}

// ---- 对外接口 ----

// specs: [{ sel, axis='x'|'y', minGap=4 }] 或选择器字符串数组
async function checkSpacing(ch, specs) {
  return run(ch, pageSpacing, normalizeSpecs(specs));
}

// specs: [{ sel, tol=2 }] 或选择器字符串数组
async function checkOverflow(ch, specs) {
  return run(ch, pageOverflow, normalizeSpecs(specs));
}

// opts: { root='body', strict=false, allow=[], cssFile }
// 默认白名单 = §5 核心调色板 ∪ styles.css 已声明色值(兼容存量样式,能抓住 JS 内联注入的新颜色);
// strict=true 时只用核心调色板(存量样式色值收敛到文档色板后启用)。
async function checkPalette(ch, opts = {}) {
  const allow = new Set(PALETTE);
  if (!opts.strict) for (const c of parseCssColors(opts.cssFile)) allow.add(c);
  for (const c of opts.allow || []) {
    const n = String(c).charAt(0) === '#' ? expandHex(c) : rgbToHex(c);
    if (n) allow.add(n);
  }
  return run(ch, pagePalette, { root: opts.root || 'body', allow: [...allow] });
}

module.exports = { PALETTE, checkSpacing, checkOverflow, checkPalette, parseCssColors };
