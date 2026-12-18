#!/usr/bin/env node
'use strict';

/**
 * CI 打包脚本：把 cargo 产物改名为 napi-rs 约定名 `rustpin.<platform>-<arch>.node`，
 * 并生成 sha256 校验文件。
 *
 * 用法：node scripts/package-native.mjs --target <rust target> --suffix <napi suffix> [--lib <文件名>]
 * 例：  node scripts/package-native.mjs --target x86_64-pc-windows-msvc --suffix win32-x64-msvc
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const target = args.target;
const suffix = args.suffix;
if (!target || !suffix) {
  console.error('usage: package-native.mjs --target <triple> --suffix <napi-suffix>');
  process.exit(2);
}

const defaultLib =
  target.includes('windows')
    ? 'rustpin_napi.dll'
    : target.includes('darwin')
      ? 'librustpin_napi.dylib'
      : 'librustpin_napi.so';

const source = path.join('target', target, 'node-release', args.lib || defaultLib);
if (!fs.existsSync(source)) {
  console.error(`[package] 找不到产物: ${source}`);
  process.exit(1);
}

const outDir = path.join('artifacts');
fs.mkdirSync(outDir, { recursive: true });
const output = path.join(outDir, `rustpin.${suffix}.node`);
fs.copyFileSync(source, output);

const bytes = fs.readFileSync(output);
const hash = crypto.createHash('sha256').update(bytes).digest('hex');
fs.writeFileSync(`${output}.sha256`, `${hash}  ${path.basename(output)}\n`);

console.log(`[package] ${output} ${(bytes.length / 1024).toFixed(1)} KiB`);
console.log(`[package] sha256 ${hash}`);
