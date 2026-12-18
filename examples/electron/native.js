'use strict';

/**
 * 解析当前平台对应的 `.node` 原生模块。
 *
 * 查找顺序：
 * 1. 环境变量 `RUSTPIN_NATIVE_PATH`（CI / 用户自定义路径）；
 * 2. `artifacts/` 下按 napi-rs 命名规则产出的文件；
 * 3. `target/node-release` 里的裸 cargo 产物（本地开发）。
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const ARCH_ALIASES = {
  x64: 'x64',
  ia32: 'ia32',
  arm64: 'arm64',
  loong64: 'loong64',
  mips64el: 'mips64el',
};

function artifactSuffix() {
  const arch = ARCH_ALIASES[process.arch] || process.arch;
  switch (process.platform) {
    case 'win32':
      return `win32-${arch}-msvc`;
    case 'darwin':
      return `darwin-${arch}`;
    case 'linux':
      return `linux-${arch}-gnu`;
    default:
      return `${process.platform}-${arch}`;
  }
}

function rawLibraryName() {
  if (process.platform === 'win32') return 'rustpin_napi.dll';
  if (process.platform === 'darwin') return 'librustpin_napi.dylib';
  return 'librustpin_napi.so';
}

function candidates() {
  const suffix = artifactSuffix();
  const list = [];
  if (process.env.RUSTPIN_NATIVE_PATH) list.push(process.env.RUSTPIN_NATIVE_PATH);
  list.push(path.join(REPO_ROOT, 'artifacts', `rustpin.${suffix}.node`));
  list.push(path.join(REPO_ROOT, 'target', 'node-release', rawLibraryName()));
  list.push(path.join(__dirname, 'rustpin.node'));
  return list;
}

/**
 * 找不到当前架构产物时，提示已经存在的其他架构产物该怎么用。
 * 典型场景：只有 Intel Mac 或 CI 只出了 darwin-x64，而当前是 Apple Silicon。
 */
function buildHint() {
  const dir = path.join(REPO_ROOT, 'artifacts');
  if (!fs.existsSync(dir)) return '';
  const others = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('rustpin.') && f.endsWith('.node'))
    .filter((f) => f !== `rustpin.${artifactSuffix()}.node`);
  if (others.length === 0) return '';

  const lines = [`发现其他架构的产物：${others.join(', ')}`];
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    lines.push(
      '当前是 Apple Silicon（arm64），但只有 x64 产物。三种选择：',
      '  1) 用 x64 版 Electron（自动走 Rosetta）加载它：安装 Electron 时加 --x64；',
      '  2) 在任意 Apple Silicon Mac 上 npm run build:native 生成 darwin-arm64；',
      '  3) 租一台按小时的 macOS 云主机构建（见 docs/electron-addon.md「没有 Apple Silicon Mac 时」）。',
    );
  } else if (process.platform === 'darwin') {
    lines.push('当前是 Intel Mac（x64），但只有 arm64 产物，需要 x64 产物才能加载。');
  }
  return `\n${lines.join('\n')}`;
}

function loadNative() {
  const tried = [];
  for (const candidate of candidates()) {
    if (!fs.existsSync(candidate)) {
      tried.push(`${candidate} (missing)`);
      continue;
    }
    // cargo 直接产出的 dylib/so 与 `.node` 二进制等价，只是扩展名不同。
    if (candidate.endsWith('.node')) return require(candidate);
    const temp = path.join(
      path.dirname(candidate),
      `${path.basename(candidate)}.${process.pid}.node`,
    );
    if (!fs.existsSync(temp)) fs.copyFileSync(candidate, temp);
    return require(temp);
  }
  throw new Error(
    `未找到 RustPin 原生模块（${process.platform}-${process.arch}），请先执行 npm run build:native。` +
      `已尝试：\n  ${tried.join('\n  ')}${buildHint()}`,
  );
}

module.exports = { loadNative, artifactSuffix, REPO_ROOT };
