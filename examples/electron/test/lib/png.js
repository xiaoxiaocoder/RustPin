'use strict';

/** PNG / BGRA 图像断言工具，原生套件与 Electron 套件共用。 */

const assert = require('assert');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);
}

/** 只读 IHDR，足够验证「编码出来的尺寸就是截图尺寸」，不必引 PNG 解码库。 */
function readIhdr(buffer) {
  assert.ok(isPng(buffer), '不是合法 PNG（签名不匹配）');
  assert.ok(buffer.length >= 24, 'PNG 头不足 24 字节，读不到 IHDR');
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return { width, height };
}

/**
 * 校验原生 `ImageData`：BGRA8888、行紧密排布、数据长度与尺寸严格匹配。
 * expected 传入时校验坐标 / 尺寸 / scaleFactor。
 */
function assertBgraImage(image, label, expected) {
  const exp = expected || {};
  assert.ok(image && typeof image === 'object', `${label}: 返回值不是对象`);
  assert.strictEqual(image.format, 'bgra', `${label}: format 应为 bgra，实际 ${image.format}`);
  assert.ok(Number.isInteger(image.width) && image.width > 0, `${label}: width 非法 (${image.width})`);
  assert.ok(Number.isInteger(image.height) && image.height > 0, `${label}: height 非法 (${image.height})`);
  assert.strictEqual(
    image.data.length,
    image.width * image.height * 4,
    `${label}: 像素缓冲 ${image.data.length}B 与 ${image.width}x${image.height} 不匹配`,
  );
  assert.ok(image.scaleFactor >= 1, `${label}: scaleFactor 非法 (${image.scaleFactor})`);
  if (exp.width !== undefined) assert.strictEqual(image.width, exp.width, `${label}: width 不符`);
  if (exp.height !== undefined) assert.strictEqual(image.height, exp.height, `${label}: height 不符`);
  if (exp.x !== undefined) assert.strictEqual(image.x, exp.x, `${label}: x 不符`);
  if (exp.y !== undefined) assert.strictEqual(image.y, exp.y, `${label}: y 不符`);
  if (exp.scaleFactor !== undefined) {
    assert.ok(
      Math.abs(image.scaleFactor - exp.scaleFactor) < 0.01,
      `${label}: scaleFactor ${image.scaleFactor} 与期望 ${exp.scaleFactor} 不符`,
    );
  }
  return image;
}

/** 取 BGRA 图像里某个全局物理像素。 */
function pixelAt(image, x, y) {
  const ox = x - image.x;
  const oy = y - image.y;
  if (ox < 0 || oy < 0 || ox >= image.width || oy >= image.height) {
    throw new Error(`像素 (${x},${y}) 不在图像 ${image.x},${image.y} ${image.width}x${image.height} 范围内`);
  }
  const offset = (oy * image.width + ox) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
}

module.exports = { PNG_SIGNATURE, isPng, readIhdr, assertBgraImage, pixelAt };
