'use strict';

const preview = document.getElementById('preview');
const empty = document.getElementById('empty');
const sizeLabel = document.getElementById('size');
const displaysBox = document.getElementById('displays');
const infoLabel = document.getElementById('info');

/** 当前展示的截图，保留原始 BGRA 数据以便复制/保存时零重编码。 */
let current = null;

function show(payload) {
  current = payload;
  preview.src = payload.dataUrl;
  preview.style.display = 'block';
  empty.style.display = 'none';
  sizeLabel.textContent = `${payload.width} × ${payload.height} 物理像素 · 起点 (${payload.x}, ${payload.y}) · 缩放 ${payload.scaleFactor}×`;
}

async function refresh() {
  const info = await window.rustpin.info();
  infoLabel.textContent = `Electron ${info.electron} · Node ${info.node} · 后端 ${info.backend.name} (${info.backend.platform}/${info.backend.arch}) · N-API ${info.backend.napiVersion}`;
  const displays = await window.rustpin.displays();
  displaysBox.textContent = displays
    .map(
      (d) =>
        `#${d.index} ${d.name}\n  ${d.width}x${d.height} @ ${d.x},${d.y} · ${d.scaleFactor}×${d.isPrimary ? ' · 主屏' : ''}`,
    )
    .join('\n');
  if (!info.hasPermission) {
    empty.textContent = '未获得屏幕录制权限，请在系统设置中授权后重启应用';
  }
}

document.getElementById('btn-primary').addEventListener('click', async () => {
  const displays = await window.rustpin.displays();
  const primary = displays.find((d) => d.isPrimary) || displays[0];
  show(await window.rustpin.captureDisplay(primary.index));
});

document.getElementById('btn-all').addEventListener('click', async () => {
  show(await window.rustpin.captureAll());
});

document.getElementById('btn-region').addEventListener('click', async () => {
  try {
    const image = await window.rustpin.selectRegion();
    show(image);
  } catch (err) {
    // 用户按 Esc 取消属于正常路径。
    console.info('[rustpin] cancel region:', err.message);
  }
});

document.getElementById('btn-native').addEventListener('click', async () => {
  console.log('[renderer] btn-native clicked');
  try {
    const payload = await window.rustpin.captureNativeOverlay({});
    console.log('[renderer] got payload:', JSON.stringify({
      cancelled: payload.cancelled,
      color: payload.color,
      hasDataUrl: !!payload.dataUrl,
      dataUrlLen: payload.dataUrl ? payload.dataUrl.length : 0,
      width: payload.width,
      height: payload.height,
    }));
    if (payload.cancelled) {
      sizeLabel.textContent = '已取消';
      return;
    }
    if (payload.color) {
      sizeLabel.textContent = `取色：${payload.color}`;
      return;
    }
    console.log('[renderer] calling show()');
    show(payload);
    console.log('[renderer] show() done, preview src length:', preview.src.length);
  } catch (err) {
    console.error('[renderer] captureNativeOverlay error:', err);
    sizeLabel.textContent = `原生蒙层不可用：${err.message}`;
  }
});

document.getElementById('btn-copy').addEventListener('click', async () => {
  if (!current) return;
  if (current.png) await window.rustpin.copyPng(current);
  else await window.rustpin.copy(current);
  sizeLabel.textContent = '已复制到剪贴板';
});

document.getElementById('btn-save').addEventListener('click', async () => {
  if (!current) return;
  const saved = current.png
    ? await window.rustpin.savePng(current)
    : await window.rustpin.save(current);
  if (saved) sizeLabel.textContent = `已保存：${saved}`;
});

refresh().catch((err) => {
  infoLabel.textContent = `初始化失败：${err.message}`;
});
