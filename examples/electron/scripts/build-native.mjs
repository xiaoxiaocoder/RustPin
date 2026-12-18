#!/usr/bin/env node

/**
 * 构建当前平台的 `.node` 并复制到 `artifacts/rustpin.<platform>-<arch>.node`。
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
// native.js 是 CommonJS，用 createRequire 取它的 artifactSuffix
const { artifactSuffix } = require('../native.js');

// macOS 最低支持 12（Monterey），与 CI 的 MACOSX_DEPLOYMENT_TARGET 保持一致；
// 不设置的话 aarch64 默认 11.0、x86_64 默认 10.12，产物会在老系统上白屏/加载失败。
if (process.platform === 'darwin' && !process.env.MACOSX_DEPLOYMENT_TARGET) {
  process.env.MACOSX_DEPLOYMENT_TARGET = '12.0';
}

function main() {
  const args = ['build', '--profile', 'node-release', '-p', 'rustpin-napi'];
  const target = process.env.CARGO_BUILD_TARGET;
  if (target) args.push('--target', target);

  console.log(`[build-native] cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);

  const outDir = path.join(
    REPO_ROOT,
    'target',
    target || '',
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

  const artifactsDir = path.join(REPO_ROOT, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const output = path.join(artifactsDir, `rustpin.${artifactSuffix()}.node`);
  fs.copyFileSync(source, output);

  const hash = crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex');
  fs.writeFileSync(`${output}.sha256`, `${hash}  ${path.basename(output)}\n`);
  console.log(`[build-native] ${output}\n[build-native] sha256=${hash}`);
}

main();
