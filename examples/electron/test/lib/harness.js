'use strict';

/**
 * 极简测试外壳：同一份用例既能跑在 Node（契约测试），也能跑在 Electron 22 的
 * 主进程里（集成测试）。
 *
 * 之所以不用 node:test / mocha / vitest：
 *   - Electron 22 内嵌 Node 16.17，没有 `node:test`；
 *   - 引入外部 runner 会让「零依赖回归」这件事失效，CI 里装包成本也更高。
 *
 * 能力：用例注册、单项超时、失败隔离、JSON 报告（供 run-all 聚合）、JUnit 输出。
 */

const fs = require('fs');
const path = require('path');

const COLOR = {
  green: '\u001b[32m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  dim: '\u001b[2m',
  reset: '\u001b[0m',
};

function useColor() {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

function paint(name, text) {
  if (!useColor()) return text;
  return `${COLOR[name] || ''}${text}${COLOR.reset}`;
}

/**
 * 解析 `--key value` / `--flag` / 位置参数。Electron 启动参数里会混入自己的开关，
 * 所以只挑我们认识的形态，其余忽略。
 */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i += 1;
      }
    } else if (!item.startsWith('-')) {
      out._.push(item);
    }
  }
  return out;
}

function withTimeout(fn, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`用例超时（${ms}ms）：${label}`));
    }, ms);
    Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

function createSuite(options) {
  const config = Object.assign(
    {
      title: 'suite',
      timeout: 30000,
      filter: process.env.RUSTPIN_TEST_FILTER || '',
    },
    options || {},
  );

  const cases = [];
  const results = [];
  const filterRe = config.filter ? new RegExp(config.filter, 'i') : null;

  function test(name, fn, caseOptions) {
    const o = caseOptions || {};
    cases.push({
      name,
      fn,
      timeout: o.timeout || config.timeout,
      skip: Boolean(o.skip),
      reason: o.reason || '',
    });
  }

  test.skip = function skip(name, reason) {
    cases.push({ name, fn: null, timeout: 0, skip: true, reason: reason || 'skipped' });
  };

  function log(message) {
    console.log(`${paint('dim', '    │')} ${message}`);
  }

  async function run() {
    const startedAt = Date.now();
    console.log('');
    console.log(paint('cyan', `▶ ${config.title}`));
    console.log(paint('dim', '─'.repeat(72)));

    let index = 0;
    for (const item of cases) {
      index += 1;
      const prefix = `${String(index).padStart(2, '0')}`;

      if (filterRe && !filterRe.test(item.name)) {
        results.push({ name: item.name, status: 'skipped', durationMs: 0, reason: 'filtered' });
        continue;
      }
      if (item.skip) {
        results.push({ name: item.name, status: 'skipped', durationMs: 0, reason: item.reason });
        console.log(`${paint('yellow', '○')} ${paint('dim', prefix)} ${item.name} ${paint('dim', `(${item.reason})`)}`);
        continue;
      }

      const caseStarted = Date.now();
      try {
        const value = await withTimeout(() => item.fn({ log }), item.timeout, item.name);
        const durationMs = Date.now() - caseStarted;
        results.push({ name: item.name, status: 'passed', durationMs });
        console.log(`${paint('green', '✓')} ${paint('dim', prefix)} ${item.name} ${paint('dim', `${durationMs}ms`)}`);
        if (typeof value === 'string' && value) console.log(`    ${paint('dim', `→ ${value}`)}`);
      } catch (err) {
        const durationMs = Date.now() - caseStarted;
        results.push({
          name: item.name,
          status: 'failed',
          durationMs,
          error: { message: err && err.message ? err.message : String(err), stack: err && err.stack },
        });
        console.log(`${paint('red', '✗')} ${paint('dim', prefix)} ${item.name} ${paint('dim', `${durationMs}ms`)}`);
        const lines = String((err && err.stack) || err).split('\n');
        for (const line of lines) {
          console.log(`    ${paint('red', line)}`);
        }
      }
    }

    const summary = summarize(results, Date.now() - startedAt);
    console.log(paint('dim', '─'.repeat(72)));
    const head = `${config.title}： ${summary.passed} 通过 / ${summary.failed} 失败 / ${summary.skipped} 跳过，用时 ${(summary.durationMs / 1000).toFixed(1)}s`;
    console.log(summary.failed > 0 ? paint('red', `${head} ❌`) : paint('green', `${head} ✅`));
    return summary;
  }

  return { test, run, config };
}

function summarize(results, durationMs) {
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  return { results, passed, failed, skipped, total: results.length, durationMs };
}

function writeSuiteReport(reportPath, meta, summary) {
  if (!reportPath) return null;
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const payload = Object.assign({}, meta, {
    finishedAt: new Date().toISOString(),
    durationMs: summary.durationMs,
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    skipped: summary.skipped,
    tests: summary.results,
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return reportPath;
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 把多个套件的结果拼成一份 JUnit XML，方便 Jenkins / GitHub Actions 直接吃。 */
function toJUnit(suites) {
  const tests = suites.reduce((sum, s) => sum + s.total, 0);
  const failures = suites.reduce((sum, s) => sum + s.failed, 0);
  const skipped = suites.reduce((sum, s) => sum + s.skipped, 0);
  const time = (suites.reduce((sum, s) => sum + s.durationMs, 0) / 1000).toFixed(3);

  const body = suites
    .map((suite) => {
      const cases = suite.tests
        .map((item) => {
          const attrs = `name="${xmlEscape(item.name)}" classname="${xmlEscape(suite.title)}" time="${((item.durationMs || 0) / 1000).toFixed(3)}"`;
          if (item.status === 'skipped') {
            return `    <testcase ${attrs}><skipped message="${xmlEscape(item.reason || 'skipped')}"/></testcase>`;
          }
          if (item.status === 'failed') {
            const message = xmlEscape((item.error && item.error.message) || 'failed');
            const stack = xmlEscape((item.error && item.error.stack) || '');
            return `    <testcase ${attrs}><failure message="${message}">${stack}</failure></testcase>`;
          }
          return `    <testcase ${attrs}/>`;
        })
        .join('\n');
      return `  <testsuite name="${xmlEscape(suite.title)}" tests="${suite.total}" failures="${suite.failed}" skipped="${suite.skipped}" time="${(suite.durationMs / 1000).toFixed(3)}">\n${cases}\n  </testsuite>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${tests}" failures="${failures}" skipped="${skipped}" time="${time}">\n${body}\n</testsuites>\n`;
}

module.exports = {
  createSuite,
  parseArgs,
  summarize,
  writeSuiteReport,
  toJUnit,
  paint,
};
