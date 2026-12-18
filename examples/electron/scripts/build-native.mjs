#!/usr/bin/env node
'use strict';

/**
 * 构建当前平台的 `.node` 并复制到 `artifacts/rustpin.<platform>-<arch>.node`。
 *
 * 之所以不依赖 `@napi-rs/cli`：这个仓库的 `.node` 还要为 Win7 用 1.77.2 工具链、
 * 为 mips64el 用 nightly + build-std 构建，直接用 cargo 更可控。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { artifactSuffix } = require('../native.js');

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
