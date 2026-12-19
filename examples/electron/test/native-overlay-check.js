'use strict';

/**
 * `captureNativeOverlay` 的契约自检（不需要 Electron，纯 Node 跑）。
 *
 *   node test/native-overlay-check.js          # 只校验接口与降级行为
 *   RUSTPIN_NATIVE_OVERLAY_E2E=1 node test/native-overlay-check.js
 *                                              # Windows + 有桌面时真的拉起一次蒙层
 *
 * E2E 模式会真的全屏冻结一次桌面：跑之前先确认当前不是远程共享/录屏场景。
 */

const assert = require('assert');
const { loadNative } = require('../native');

const api = loadNative();

assert.strictEqual(
  typeof api.captureNativeOverlayAsync,
  'function',
  '当前 .node 没有 captureNativeOverlayAsync：请用最新产物',
);
assert.strictEqual(typeof api.captureNativeOverlay, 'function');

if (process.platform !== 'win32') {
  // 非 Windows 必须明确拒绝，而不是静默返回空结果。
  assert.throws(
    () => api.captureNativeOverlay({}),
    /只在 Windows 上可用/,
    '非 Windows 平台应当抛出"只在 Windows 上可用"',
  );
  console.log('[native-overlay] 非 Windows：降级行为符合预期');
  process.exit(0);
}

if (process.env.RUSTPIN_NATIVE_OVERLAY_E2E !== '1') {
  console.log('[native-overlay] 接口存在；设置 RUSTPIN_NATIVE_OVERLAY_E2E=1 可做一次真实框选');
  process.exit(0);
}

api
  .captureNativeOverlayAsync({ timeoutMs: 120000 })
  .then((result) => {
    console.log('[native-overlay] 结果：', JSON.stringify(result));
    assert.strictEqual(result.exitCode === 0 || result.exitCode === 2 || result.exitCode === 5, true);
    if (result.exitCode === 0) {
      assert.ok(result.path, '成功时必须给出 PNG 路径');
      assert.ok(result.width > 0 && result.height > 0, 'PNG 尺寸应当可读');
    }
    console.log('[native-overlay] E2E 通过');
  })
  .catch((err) => {
    console.error('[native-overlay] E2E 失败：', err);
    process.exit(1);
  });
