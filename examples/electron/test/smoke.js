#!/usr/bin/env node
'use strict';

/**
 * 纯 Node 冒烟测试（不需要 Electron），可在 CI 的 `xvfb-run` 下直接跑。
 *
 * 覆盖：后端探测、显示器枚举、整屏/区域/窗口截图尺寸与像素格式、
 * PNG 落盘、裁剪、异步接口。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadNative } = require('../native');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertImage(image, label) {
  assert.ok(image && typeof image === 'object', `${label}: 返回值不是对象`);
  assert.ok(image.width > 0 && image.height > 0, `${label}: 尺寸非法`);
  assert.strictEqual(image.format, 'bgra', `${label}: format 应为 bgra`);
  assert.strictEqual(
    image.data.length,
    image.width * image.height * 4,
    `${label}: 像素缓冲长度与尺寸不匹配`,
  );
  assert.ok(image.scaleFactor >= 1, `${label}: scaleFactor 非法`);
}

async function main() {
  const native = loadNative();

  const version = native.version();
  const backend = native.backend();
  console.log('[smoke] version =', version);
  console.log('[smoke] backend =', JSON.stringify(backend));
  assert.ok(version.length > 0);
  assert.strictEqual(backend.napiVersion, 8, 'N-API 版本必须是 8（Electron 22 上限）');

  const displays = native.displays();
  console.log(
    '[smoke] displays =',
    displays.map((d) => `${d.name} ${d.width}x${d.height}@${d.x},${d.y} x${d.scaleFactor}`),
  );
  assert.ok(displays.length > 0, '至少应枚举到一个显示器');

  const primary = displays.find((d) => d.isPrimary) || displays[0];
  const image = native.captureDisplay(primary.index);
  assertImage(image, 'captureDisplay');
  console.log('[smoke] captureDisplay:', image.width, 'x', image.height);

  const full = native.captureAll();
  assertImage(full, 'captureAll');
  console.log('[smoke] captureAll:', full.width, 'x', full.height);

  const w = Math.max(1, Math.min(64, Math.floor(image.width / 2)));
  const h = Math.max(1, Math.min(64, Math.floor(image.height / 2)));
  const region = native.captureRegion(image.x + 1, image.y + 1, w, h);
  assertImage(region, 'captureRegion');
  assert.strictEqual(region.width, w);
  assert.strictEqual(region.height, h);

  const cropped = native.crop(image, image.x, image.y, w, h);
  assertImage(cropped, 'crop');
  assert.deepStrictEqual(
    cropped.data.subarray(0, 16),
    image.data.subarray(0, 16),
    'crop 左上角像素应与原图一致',
  );

  const pngPath = path.join(os.tmpdir(), `rustpin-smoke-${process.pid}.png`);
  native.savePng(region, pngPath);
  const png = fs.readFileSync(pngPath);
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), 'savePng 产物不是合法 PNG');
  console.log('[smoke] savePng ok:', pngPath, `${png.length}B`);

  const inlinePng = native.encodePng(region);
  assert.ok(Buffer.from(inlinePng).subarray(0, 8).equals(PNG_SIGNATURE));

  const asyncImage = await native.captureRegionAsync(image.x, image.y, w, h);
  assertImage(asyncImage, 'captureRegionAsync');

  // 可选的像素断言：CI 会先弹一个纯色窗口，再指定采样点应得到的 BGRA 值。
  // 这样能真正验证通道顺序（BGRA 而不是 RGBA/ARGB），而不只是尺寸。
  // 刚起的 Xvfb 里窗口可能还没完成 expose/绘制，所以这里带重试（最多 8s）。
  if (process.env.RUSTPIN_SMOKE_SAMPLE && process.env.RUSTPIN_SMOKE_EXPECT_BGRA) {
    const [sx, sy] = process.env.RUSTPIN_SMOKE_SAMPLE.split(',').map(Number);
    const expected = Buffer.from(process.env.RUSTPIN_SMOKE_EXPECT_BGRA.split(',').map(Number));
    const deadline = Date.now() + 8000;
    let actual;
    for (;;) {
      const shot = await native.captureRegionAsync(sx, sy, 1, 1);
      actual = Buffer.from(shot.data);
      // 允许只给 RGB 三元组（不写 alpha），按给定位数比较
      if (actual.subarray(0, expected.length).equals(expected)) break;
      if (Date.now() > deadline) {
        throw new Error(
          `采样点 (${sx},${sy}) 期望 BGRA ${Array.from(expected)}，实际 ${Array.from(actual)}（已重试 8s）`,
        );
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    console.log('[smoke] pixel check ok:', Array.from(actual));
  }

  if (backend.supportsWindow) {
    // 窗口截图需要真实窗口句柄，冒烟阶段只验证「非法 id 会明确报错」而不是崩溃。
    let threw = false;
    try {
      native.captureWindow(-1);
    } catch (err) {
      threw = true;
      assert.ok(String(err.message).length > 0);
    }
    assert.ok(threw, '非法窗口 id 应抛出异常');
  }

  console.log('\n[smoke] ✅ 全部通过');
}

main().catch((err) => {
  console.error('[smoke] ❌', err);
  process.exit(1);
});
