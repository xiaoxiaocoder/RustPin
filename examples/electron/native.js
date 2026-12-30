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

/** cargo target triple → 本仓库用的架构名（`i686-pc-windows-msvc` → `ia32`）。 */
const TRIPLE_ARCH = {
  i686: 'ia32',
  x86_64: 'x64',
  aarch64: 'arm64',
  loongarch64: 'loong64',
  mips64el: 'mips64el',
  mips64: 'mips64el',
};

function archFromTriple(triple) {
  if (!triple) return null;
  const tripleArch = String(triple).split('-')[0];
  return TRIPLE_ARCH[tripleArch] || null;
}

function artifactSuffix(archOverride) {
  const arch = ARCH_ALIASES[archOverride || process.arch] || archOverride || process.arch;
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

/**
 * 当前平台/架构的产物目录：`artifacts/win32-ia32`、`artifacts/darwin-arm64`……
 *
 * 32 位与 64 位产物必须分目录存放：同一个 `artifacts/` 里既躺 `.node` 又躺
 * `rustpin.exe` 时，x64 的 exe 配 ia32 的 `.node` 会以「找不到入口点/无效的
 * Win32 应用程序」这类完全指不到根因的方式失败。
 */
function artifactDir(archOverride) {
  const arch = ARCH_ALIASES[archOverride || process.arch] || archOverride || process.arch;
  return path.join(REPO_ROOT, 'artifacts', `${process.platform}-${arch}`);
}

/** 与 `.node` 同架构配对的 `rustpin.exe` 路径（非 Windows 返回 `.node` 同名可执行占位）。 */
function artifactExe(archOverride) {
  const name = process.platform === 'win32' ? 'rustpin.exe' : 'rustpin';
  return path.join(artifactDir(archOverride), name);
}

const PE_MACHINE = { 0x014c: 'ia32', 0x8664: 'x64', 0xaa64: 'arm64', 0x01c4: 'arm' };
const ELF_MACHINE = { 3: 'ia32', 62: 'x64', 183: 'arm64', 243: 'riscv64', 258: 'loong64' };

/**
 * 读二进制头判断它到底是哪个架构。
 *
 * 存在的意义：`artifacts/` 里的文件名是人手/脚本拼出来的，可能和内容不一致——
 * 最典型的是用 x64 的 cargo 在 32 位 Node 下构建，产物被命名成 `win32-ia32-msvc`，
 * 加载时报一句 `is not a valid Win32 application`，完全看不出真正原因。
 *
 * @returns {'ia32'|'x64'|'arm64'|'loong64'|'mips64el'|'riscv64'|'unknown'|null}
 *          null 表示不是可执行格式（比如根本不是二进制）。
 */
function readBinaryArch(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, 4096, 0);

    // PE：MZ + e_lfanew + "PE\0\0" + machine
    if (n >= 64 && head[0] === 0x4d && head[1] === 0x5a) {
      const peOffset = head.readUInt32LE(0x3c);
      if (peOffset + 6 > n) return 'unknown';
      if (head.toString('latin1', peOffset, peOffset + 4) !== 'PE\0\0') return 'unknown';
      return PE_MACHINE[head.readUInt16LE(peOffset + 4)] || 'unknown';
    }

    // ELF：e_ident + e_machine（小端/大端看 EI_DATA）
    if (n >= 20 && head.toString('latin1', 0, 4) === '\x7fELF') {
      const is64 = head[4] === 2;
      const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
      if (machine === 8) return is64 && head[5] === 1 ? 'mips64el' : 'unknown';
      return ELF_MACHINE[machine] || 'unknown';
    }

    // Mach-O：64 位小端 magic，cputype 区分 x86_64 / arm64
    if (n >= 8 && head.readUInt32LE(0) === 0xfeedfacf) {
      const cpu = head.readUInt32LE(4);
      if (cpu === 0x01000007) return 'x64';
      if (cpu === 0x0100000c) return 'arm64';
      return 'unknown';
    }
    if (n >= 8 && head.readUInt32BE(0) === 0xcafebabe) return 'fat';

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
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
  // 首选：按架构分目录（新布局）
  list.push(path.join(artifactDir(), `rustpin.${suffix}.node`));
  // 兼容：老布局把产物平铺在 artifacts/ 根下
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
  const expected = `rustpin.${artifactSuffix()}.node`;
  const others = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const inner = path.join(dir, entry.name);
      for (const file of fs.readdirSync(inner)) {
        if (file.startsWith('rustpin.') && file.endsWith('.node') && file !== expected) {
          others.push(`${entry.name}/${file}`);
        }
      }
    } else if (
      entry.name.startsWith('rustpin.') &&
      entry.name.endsWith('.node') &&
      entry.name !== expected
    ) {
      others.push(entry.name);
    }
  }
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
  const mismatched = [];
  const expected = ARCH_ALIASES[process.arch] || process.arch;

  for (const candidate of candidates()) {
    if (!fs.existsSync(candidate)) {
      tried.push(`${candidate} (missing)`);
      continue;
    }

    // 文件名对不上内容时提前拦下：直接 require 只会得到
    // `is not a valid Win32 application`，看不出是产物架构错了。
    const actual = readBinaryArch(candidate);
    if (actual && actual !== 'fat' && actual !== 'unknown' && actual !== expected) {
      mismatched.push(`${candidate} 实际是 ${actual} 产物`);
      tried.push(`${candidate} (架构不符：${actual} ≠ ${expected})`);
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

  const mismatchHint =
    mismatched.length > 0
      ? `\n注意：以下文件的文件名骗人，内容不是 ${process.platform}-${expected} 的产物：\n  ` +
        `${mismatched.join('\n  ')}\n` +
        `  用对应架构的 cargo 重新构建（例如 32 位：rustup target add i686-pc-windows-msvc，` +
        `然后 CARGO_BUILD_TARGET=i686-pc-windows-msvc npm run build:native），` +
        `或者把 Electron/Node 换回与产物一致的位数。`
      : '';

  throw new Error(
    `未找到 RustPin 原生模块（${process.platform}-${process.arch}），请先执行 npm run build:native。` +
      `已尝试：\n  ${tried.join('\n  ')}${buildHint()}${mismatchHint}`,
  );
}

module.exports = {
  loadNative,
  artifactSuffix,
  artifactDir,
  artifactExe,
  archFromTriple,
  readBinaryArch,
  REPO_ROOT,
};
