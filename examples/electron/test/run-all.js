#!/usr/bin/env node
'use strict';

/**
 * 一键跑完 RustPin × Electron 的全部自动化测试，并把结果汇总成人能看、
 * CI 也能吃的三份报告：
 *
 *   test/reports/rustpin-electron-<时间戳>.json       完整结构化结果
 *   test/reports/rustpin-electron-<时间戳>.junit.xml  Jenkins / GitHub Actions
 *   test/reports/latest.md                            人看的汇总（含环境与逐条明细）
 *
 * 用法：
 *   node test/run-all.js                  # 原生契约 + Electron E2E
 *   node test/run-all.js --only native    # 只跑纯 Node 契约
 *   node test/run-all.js --only electron  # 只跑 Electron E2E
 *   node test/run-all.js --build          # 先 cargo 构建 .node 再跑
 *   node test/run-all.js --filter 剪贴板   # 只跑名字匹配的用例
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const harness = require('./lib/harness');

const ROOT = path.resolve(__dirname, '..');
const args = harness.parseArgs(process.argv.slice(2));
const only = typeof args.only === 'string' ? args.only : 'all';
const reportDir = path.resolve(
  typeof args['report-dir'] === 'string' ? args['report-dir'] : path.join(__dirname, 'reports'),
);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rustpin-tests-'));

const stamp = new Date()
  .toISOString()
  .replace(/T/, '_')
  .replace(/:/g, '-')
  .replace(/\..+/, '');

function say(line) {
  console.log(line || '');
}

function needLinuxXvfb() {
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

function withXvfb(command, argv) {
  if (!needLinuxXvfb()) return [command].concat(argv);
  return ['xvfb-run', '--auto-servernum', `--server-args=-screen 0 1920x1080x24`, command].concat(argv);
}

function preflightNativeArtifact() {
  const { artifactSuffix, artifactDir, REPO_ROOT } = require('../native');
  const suffix = artifactSuffix();
  const artifact = path.join(artifactDir(), `rustpin.${suffix}.node`);
  const legacy = path.join(REPO_ROOT, 'artifacts', `rustpin.${suffix}.node`);
  return {
    suffix,
    artifact,
    exists: fs.existsSync(artifact) || fs.existsSync(legacy),
    override: process.env.RUSTPIN_NATIVE_PATH || '',
  };
}

function hasCargo() {
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
}

function buildNative() {
  say('[preflight] 构建原生模块：cargo build --profile node-release -p rustpin-napi');
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-native.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`原生模块构建失败（退出码 ${result.status}）`);
}

function resolveElectron() {
  // 架构不匹配时最省事的做法：用另一份 Electron 跑回归（原生产物是按架构编译的）。
  //   RUSTPIN_ELECTRON_BIN=D:\electron-x64\electron.exe node test/run-all.js
  const override = process.env.RUSTPIN_ELECTRON_BIN;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`RUSTPIN_ELECTRON_BIN 指向的文件不存在：${override}`);
    }
    return override;
  }
  let binary;
  try {
    binary = require('electron');
  } catch (err) {
    throw new Error(`未安装 electron：${err.message}（先在 examples/electron 执行 npm install）`);
  }
  if (typeof binary !== 'string' || !fs.existsSync(binary)) {
    throw new Error(`electron 可执行文件不可用：${binary}`);
  }
  return binary;
}

function runChild(label, command, argv) {
  const [cmd, ...rest] = withXvfb(command, argv);
  say(`[run] ${label}: ${path.basename(cmd)} ${rest.map((item) => path.basename(item)).join(' ')}`);
  const result = spawnSync(cmd, rest, {
    cwd: ROOT,
    stdio: 'inherit',
    env: Object.assign({}, process.env, {
      RUSTPIN_TEST_FILTER: process.env.RUSTPIN_TEST_FILTER || '',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    }),
  });
  if (result.error) throw result.error;
  return result.status === null ? 1 : result.status;
}

function readReport(file, title) {
  if (!fs.existsSync(file)) {
    return {
      title,
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      durationMs: 0,
      tests: [
        {
          name: `${title}：套件没有产出报告`,
          status: 'failed',
          durationMs: 0,
          error: { message: `缺少报告文件 ${file}` },
        },
      ],
    };
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  parsed.title = parsed.title || title;
  return parsed;
}

function summarizeSuites(suites) {
  return suites.reduce(
    (acc, suite) => {
      acc.passed += suite.passed;
      acc.failed += suite.failed;
      acc.skipped += suite.skipped;
      acc.total += suite.total;
      acc.durationMs += suite.durationMs || 0;
      return acc;
    },
    { passed: 0, failed: 0, skipped: 0, total: 0, durationMs: 0 },
  );
}

function padRight(text, width) {
  const value = String(text);
  const length = [...value].length;
  return value + ' '.repeat(Math.max(0, width - length));
}

function writeMarkdown(file, data) {
  const lines = [];
  lines.push('# RustPin · Electron 集成自动化测试报告');
  lines.push('');
  lines.push(`- 生成时间：${data.finishedAt}`);
  lines.push(`- 运行环境：${data.env.platform} ${data.env.arch} · Node ${data.env.node} · Electron ${data.env.electron || '—'}`);
  lines.push(
    `- 原生产物：${data.env.artifact}${data.env.nativeVersion ? `（version ${data.env.nativeVersion}）` : ''}`,
  );
  if (data.env.backend) {
    lines.push(
      `- 截图后端：${data.env.backend.name} · N-API ${data.env.backend.napiVersion} · 显示器 ${data.env.displayCount} 块`,
    );
  }
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push('| 套件 | 通过 | 失败 | 跳过 | 用时 |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const suite of data.suites) {
    lines.push(
      `| ${suite.title} | ${suite.passed} | ${suite.failed} | ${suite.skipped} | ${(suite.durationMs / 1000).toFixed(1)}s |`,
    );
  }
  lines.push(
    `| **合计** | **${data.summary.passed}** | **${data.summary.failed}** | **${data.summary.skipped}** | **${(data.summary.durationMs / 1000).toFixed(1)}s** |`,
  );
  lines.push('');

  for (const suite of data.suites) {
    lines.push(`## ${suite.title}`);
    lines.push('');
    lines.push('| # | 用例 | 结果 | 用时 | 备注 |');
    lines.push('| ---: | --- | --- | ---: | --- |');
    suite.tests.forEach((item, index) => {
      const mark = item.status === 'passed' ? '✅ 通过' : item.status === 'failed' ? '❌ 失败' : '⏭ 跳过';
      const note =
        item.status === 'failed'
          ? String((item.error && item.error.message) || '').replace(/\|/g, '\\|').slice(0, 300)
          : item.status === 'skipped'
            ? item.reason || ''
            : '';
      lines.push(`| ${index + 1} | ${item.name} | ${mark} | ${item.durationMs || 0}ms | ${note} |`);
    });
    lines.push('');
  }

  const failures = [];
  for (const suite of data.suites) {
    for (const item of suite.tests) {
      if (item.status === 'failed') failures.push({ suite: suite.title, item });
    }
  }
  if (failures.length > 0) {
    lines.push('## 失败详情');
    lines.push('');
    for (const { suite, item } of failures) {
      lines.push(`### ${suite} · ${item.name}`);
      lines.push('');
      lines.push('```');
      lines.push(String((item.error && (item.error.stack || item.error.message)) || '未知错误'));
      lines.push('```');
      lines.push('');
    }
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

function main() {
  say('');
  say(harness.paint('cyan', 'RustPin × Electron 自动化测试'));
  say(`平台 ${process.platform}/${process.arch} · Node ${process.versions.node}`);

  const artifact = preflightNativeArtifact();
  say(
    `原生产物 ${artifact.exists ? artifact.artifact : `缺失（期望 ${artifact.artifact}）`}` +
      (artifact.override ? ` · 使用 RUSTPIN_NATIVE_PATH=${artifact.override}` : ''),
  );

  if (args.build || (!artifact.exists && !artifact.override)) {
    if (!hasCargo()) {
      throw new Error(
        '缺少 cargo 且没有现成产物。请先安装 Rust 工具链，或把已有的 .node 放到 artifacts/ 并通过 RUSTPIN_NATIVE_PATH 指定。',
      );
    }
    buildNative();
  }

  const electronBinary = only === 'native' ? null : resolveElectron();
  const nativeReport = path.join(tmpDir, 'native.json');
  const electronReport = path.join(tmpDir, 'electron.json');
  const exitCodes = {};

  if (only === 'all' || only === 'native') {
    exitCodes.native = runChild('原生契约（Node）', process.execPath, [
      path.join(__dirname, 'suite-native.js'),
      '--report',
      nativeReport,
    ]);
  }

  if (only === 'all' || only === 'electron') {
    exitCodes.electron = runChild('Electron 集成 E2E', electronBinary, [
      path.join(__dirname, 'e2e-entry.js'),
      '--report',
      electronReport,
    ]);
  }

  const suites = [];
  if (only === 'all' || only === 'native') {
    suites.push(readReport(nativeReport, 'RustPin 原生模块契约'));
  }
  if (only === 'all' || only === 'electron') {
    suites.push(readReport(electronReport, 'RustPin Electron 集成 E2E'));
  }

  const summary = summarizeSuites(suites);
  const nativeMeta = suites.find((s) => s.suite === 'native') || {};
  const electronMeta = suites.find((s) => s.suite === 'electron') || {};
  const finishedAt = new Date().toISOString();

  say('');
  say(harness.paint('cyan', '汇总'));
  for (const suite of suites) {
    const line = `${padRight(suite.title, 32)} ${String(suite.passed).padStart(2)} 通过 / ${String(suite.failed).padStart(2)} 失败 / ${String(suite.skipped).padStart(2)} 跳过  ${(suite.durationMs / 1000).toFixed(1)}s`;
    say(suite.failed > 0 ? harness.paint('red', `  ${line}`) : `  ${line}`);
  }
  const head = `  合计：${summary.passed} 通过 / ${summary.failed} 失败 / ${summary.skipped} 跳过，用时 ${(summary.durationMs / 1000).toFixed(1)}s`;
  say(summary.failed > 0 ? harness.paint('red', head) : harness.paint('green', head));
  const abnormal = Object.entries(exitCodes).filter(([, code]) => code !== 0);
  if (abnormal.length > 0) {
    say(
      harness.paint(
        'yellow',
        `  注意：${abnormal.map(([name, code]) => `${name} 退出码 ${code}`).join('，')}（与用例统计不一致时以报告为准）`,
      ),
    );
  }

  const env = {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    electron: electronMeta.electron || process.versions.electron || '',
    artifact: artifact.exists ? path.basename(artifact.artifact) : artifact.override || '（缺失）',
    nativeVersion: nativeMeta.nativeVersion || electronMeta.nativeVersion || '',
    backend: nativeMeta.backend || electronMeta.backend,
    displayCount: (nativeMeta.displays || electronMeta.displays || []).length,
  };

  const combined = {
    finishedAt,
    env,
    summary: Object.assign({}, summary, { results: undefined }),
    suites: suites.map((suite) => ({
      title: suite.title,
      suite: suite.suite,
      passed: suite.passed,
      failed: suite.failed,
      skipped: suite.skipped,
      total: suite.total,
      durationMs: suite.durationMs,
      tests: suite.tests,
    })),
    exitCodes,
  };

  fs.mkdirSync(reportDir, { recursive: true });
  const baseName = `rustpin-electron-${stamp}`;
  const jsonPath = path.join(reportDir, `${baseName}.json`);
  const junitPath = path.join(reportDir, `${baseName}.junit.xml`);
  const stampMdPath = path.join(reportDir, `${baseName}.md`);
  const latestMdPath = path.join(reportDir, 'latest.md');

  fs.writeFileSync(jsonPath, `${JSON.stringify(combined, null, 2)}\n`, 'utf8');
  fs.writeFileSync(junitPath, harness.toJUnit(suites), 'utf8');
  writeMarkdown(stampMdPath, combined);
  writeMarkdown(latestMdPath, combined);

  say('');
  say(`  报告：${jsonPath}`);
  say(`        ${junitPath}`);
  say(`        ${latestMdPath}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return summary.failed > 0 || abnormal.length > 0 ? 1 : 0;
}

let code = 1;
try {
  code = main();
} catch (err) {
  console.error(harness.paint('red', `\n[run-all] 失败：${err.message}`));
  code = 1;
}
process.exit(code);
