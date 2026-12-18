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
    `未找到 RustPin 原生模块，请先执行 npm run build:native。已尝试：\n  ${tried.join('\n  ')}`,
  );
}

module.exports = { loadNative, artifactSuffix, REPO_ROOT };
