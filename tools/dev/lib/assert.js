'use strict';

/* 收集式断言:check 不抛不打印,结束时 summarize 向 stdout 输出一行 JSON 摘要。
   纪律:预期值一律从 API/磁盘现算,禁止硬编码数据量(AGENTS.md §8)。 */

const results = [];

function check(name, cond, detail) {
  const ok = !!cond;
  results.push({ name, ok, detail: ok ? undefined : String(detail == null ? '(无详情)' : detail).slice(0, 200) });
  return ok;
}

function equal(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  return check(name, a === b, 'actual=' + a + ' expected=' + b);
}

function fail(name, detail) { return check(name, false, detail); }

function summarize(suite) {
  const failures = results.filter((r) => !r.ok).map((r) => ({ name: r.name, detail: r.detail }));
  const summary = {
    suite: suite || 'cases',
    total: results.length,
    pass: results.length - failures.length,
    fail: failures.length,
    failures
  };
  process.stdout.write(JSON.stringify(summary) + '\n');
  return failures.length === 0;
}

module.exports = { check, equal, fail, summarize };
