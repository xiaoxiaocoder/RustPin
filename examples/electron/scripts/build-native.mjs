#!/usr/bin/env node

/**
 * 构建当前平台的 `.node` 并复制到 `artifacts/<平台>-<架构>/rustpin.<suffix>.node`。
 *
 * 产物按架构分目录（`artifacts/win32-ia32/`、`artifacts/win32-x64/`）：同一个目录里
 * 同时躺 x64 与 ia32 的 `.node`/`.exe` 时，配对错了只会得到「找不到入口点」这类
 * 指不到根因的报错。加 `--app` 会把同架构的 `rustpin.exe` 一起构建进该目录。
 *
 * 之所以不依赖 `@napi-rs/cli`：这个仓库的 `.node` 还要为 Win7 用 1.77.2 工具链、
 * 为 mips64el 用 nightly + build-std 构建，直接用 cargo 更可控。
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// native.js 是 CommonJS，用 createRequire 取它的导出
const { artifactSuffix, artifactDir, archFromTriple, readBinaryArch } = require('../native.js');

// macOS 最低支持 12（Monterey），与 CI 的 MACOSX_DEPLOYMENT_TARGET 保持一致；
// 不设置的话 aarch64 默认 11.0、x86_64 默认 10.12，产物会在老系统上白屏/加载失败。
if (process.platform === 'darwin' && !process.env.MACOSX_DEPLOYMENT_TARGET) {
  process.env.MACOSX_DEPLOYMENT_TARGET = '12.0';
}

/**
 * 产物该叫哪个名字，取决于**编译目标**而不是当前 Node 的位数。
 *
 * 踩过的坑：32 位 Node 里跑 `npm run build:native`，`process.arch` 是 ia32，
 * 但 cargo 用的是 x64 工具链，产出的 dll 其实是 x64。旧版脚本只看 `process.arch`，
 * 于是把 x64 的字节命名成 `rustpin.win32-ia32-msvc.node`，加载时只报
 * `is not a valid Win32 application`，排查成本极高。
 *
 * 现在的策略：先看显式参数（`--arch` / `CARGO_BUILD_TARGET`），
 * 没有就用 `rustc -vV` 读出工具链宿主三元组，和 `process.arch` 一比——
 * 不一致就自动 `--target` 交叉编译，并先确认对应 target 已安装。
 */

/** 本仓库支持的「平台 + 架构」→ cargo target triple。 */
const TRIPLE_BY_PLATFORM_ARCH = {
  'win32-ia32': 'i686-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-loong64': 'loongarch64-unknown-linux-gnu',
  'linux-mips64el': 'mips64el-unknown-linux-gnuabi64',
};

function tripleFor(platform, arch) {
  return TRIPLE_BY_PLATFORM_ARCH[`${platform}-${arch}`] || null;
}

/** cargo 工具链的宿主三元组（`rustc -vV` 里的 `host:`）。 */
function hostTriple() {
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return null;
  const match = /^host:\s*(\S+)/m.exec(result.stdout);
  return match ? match[1] : null;
}

function installedTargets() {
  const result = spawnSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return null;
  return new Set(
    result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

function cliArch() {
  const index = process.argv.indexOf('--arch');
  if (index === -1) return null;
  const value = process.argv[index + 1];
  if (!value) {
    console.error('[build-native] --arch 后面要跟架构名，例如 --arch ia32');
    process.exit(1);
  }
  return value;
}

function resolveTargetArch() {
  // 1) 显式指定优先级最高
  const explicitArch = cliArch();
  const explicitTriple = process.env.CARGO_BUILD_TARGET;
  if (explicitArch || explicitTriple) {
    const triple = explicitTriple || tripleFor(process.platform, explicitArch);
    const arch = explicitArch || archFromTriple(triple);
    if (!arch || !triple) {
      console.error(
        `[build-native] 无法确定目标：arch=${explicitArch || '(未指定)'} triple=${triple || '(无对应三元组)'}`,
      );
      process.exit(1);
    }
    return { arch, triple, reason: '显式指定' };
  }

  // 2) 自动判断：Node 位数 vs cargo 工具链宿主
  const host = hostTriple();
  const hostArch = archFromTriple(host);
  if (!host || !hostArch) {
    // 拿不到 rustc 信息就不猜，按宿主行为走，落盘前还有架构校验兜底
    return { arch: process.arch, triple: null, reason: '未探测到 rustc 宿主，按 Node 位数' };
  }
  if (hostArch === process.arch) {
    return { arch: process.arch, triple: null, reason: `与工具链宿主一致（${host}）` };
  }

  const triple = tripleFor(process.platform, process.arch);
  if (!triple) {
    console.error(
      `[build-native] 当前 Node 是 ${process.arch}，但 cargo 工具链宿主是 ${host}（${hostArch}），` +
        `而 ${process.platform}-${process.arch} 没有登记 target triple。\n` +
        `  请用 CARGO_BUILD_TARGET 显式指定要构建的目标。`,
    );
    process.exit(1);
  }

  const targets = installedTargets();
  if (targets && !targets.has(triple)) {
    const isWindows = process.platform === 'win32';
    console.error(
      `[build-native] 当前 Node 是 ${process.arch}，cargo 工具链宿主是 ${hostArch}，` +
        `需要交叉编译到 ${triple}，但该目标还没安装。\n\n` +
        `执行（官方源在国内常见 TLS 握手失败，用镜像更稳）：\n` +
        (isWindows
          ? `  $env:RUSTUP_DIST_SERVER='https://rsproxy.cn'; rustup target add ${triple}\n`
          : `  RUSTUP_DIST_SERVER=https://rsproxy.cn rustup target add ${triple}\n`) +
        `\n然后重新执行 npm run build:native 即可（脚本会自动带上 --target ${triple}）。`,
    );
    process.exit(1);
  }

  return { arch: process.arch, triple, reason: `自动交叉编译（工具链宿主 ${hostArch}）` };
}

function main() {
  const { arch, triple, reason } = resolveTargetArch();
  const args = ['build', '--profile', 'node-release', '-p', 'rustpin-napi'];
  if (triple) args.push('--target', triple);

  console.log(`[build-native] 目标架构：${arch}（${reason}）`);
  console.log(`[build-native] cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);

  const outDir = path.join(
    REPO_ROOT,
    'target',
    triple || '',
    'node-release',
  );
  const rawName =
    process.platform === 'win32'
      ? 'rustpin_napi.dll'
      : process.platform === 'darwin'
        ? 'librustpin_napi.dylib'
        : 'librustpin_napi.so';
  const source = path.join(outDir, rawName);
  if (!fs.existsSync(source)) {
    console.error(`[build-native] 没找到产物：${source}`);
    process.exit(1);
  }

  // 落盘前先核对真实架构：文件名是拼出来的，只有二进制头不会说谎。
  const actual = readBinaryArch(source);
  if (actual && actual !== 'unknown' && actual !== 'fat' && actual !== arch) {
    const needTriple = tripleFor(process.platform, arch) || '<target triple>';
    console.error(
      `[build-native] 产物架构不对：cargo 给出的是 ${actual}，但目标架构是 ${arch}。\n` +
        `  成功编译了但产物是别的位数，通常意味着 --target 没生效（多架构共用缓存目录时最容易出现）。\n` +
        `  请显式指定目标后重来：\n` +
        `    npm run build:native -- --arch ${arch}\n` +
        `  或：CARGO_BUILD_TARGET=${needTriple} npm run build:native\n` +
        `  （若提示该 target 未安装：rustup target add ${needTriple}）\n` +
        `  已放弃写入 artifacts/（不会产出名不副实的文件）。`,
    );
    process.exit(1);
  }

  const artifactsDir = artifactDir(arch);
  fs.mkdirSync(artifactsDir, { recursive: true });
  const output = path.join(artifactsDir, `rustpin.${artifactSuffix(arch)}.node`);
  fs.copyFileSync(source, output);

  const hash = crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex');
  fs.writeFileSync(`${output}.sha256`, `${hash}  ${path.basename(output)}\n`);
  console.log(`[build-native] ${output}`);
  console.log(`[build-native] arch=${actual || 'unknown'} sha256=${hash}`);

  if (process.argv.includes('--app')) {
    buildApp(arch, triple, artifactsDir);
  }

  // 顺手提醒位数不匹配：Electron 与 .node 必须同架构
  const electronArch = detectElectronArch();
  if (electronArch && electronArch !== arch) {
    console.warn(
      `[build-native] 注意：node_modules 里的 Electron 是 ${electronArch}，` +
        `与刚产出的 ${arch} 不一致，加载会失败。\n` +
        `  要么换 ${arch} 版 Electron（npm i -D electron@22.3.27 --arch=${arch} 后重装），` +
        `要么用 npm run build:native -- --arch ${electronArch} 产出对应版本。`,
    );
  }
}

/**
 * 构建同架构的 `rustpin.exe` 并放进该架构的产物目录。
 *
 * 原生蒙层是「Electron → spawn 可执行文件」的模式，宿主位数与子进程位数可以不同，
 * 但两者按架构配对更省心：在同一个目录里拿到 `.node` 和 exe，调用方就不用猜。
 */
function buildApp(arch, triple, artifactsDir) {
  const args = ['build', '--release', '-p', 'rustpin-app'];
  if (triple) args.push('--target', triple);
  console.log(`[build-native] cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error('[build-native] rustpin-app 构建失败，未复制 exe（.node 已产出）');
    return;
  }

  const binName = process.platform === 'win32' ? 'rustpin.exe' : 'rustpin';
  const source = path.join(REPO_ROOT, 'target', triple || '', 'release', binName);
  if (!fs.existsSync(source)) {
    console.error(`[build-native] 没找到可执行文件：${source}`);
    return;
  }
  const actualExe = readBinaryArch(source);
  if (actualExe && actualExe !== 'unknown' && actualExe !== 'fat' && actualExe !== arch) {
    console.error(
      `[build-native] exe 架构不对：cargo 给出的是 ${actualExe}，目标是 ${arch}，已放弃复制。`,
    );
    return;
  }
  const output = path.join(artifactsDir, binName);
  fs.copyFileSync(source, output);
  console.log(`[build-native] ${output}（arch=${actualExe || 'unknown'}）`);
}

/** 读 node_modules/electron/dist 里的 electron 可执行文件架构；读不到返回 null。 */
function detectElectronArch() {
  const candidates =
    process.platform === 'win32'
      ? ['electron.exe']
      : process.platform === 'darwin'
        ? ['Electron.app/Contents/MacOS/Electron']
        : ['electron'];
  for (const rel of candidates) {
    const file = path.join(REPO_ROOT, 'examples', 'electron', 'node_modules', 'electron', 'dist', rel);
    if (!fs.existsSync(file)) continue;
    const arch = readBinaryArch(file);
    if (arch && arch !== 'unknown' && arch !== 'fat') return arch;
  }
  return null;
}

main();
