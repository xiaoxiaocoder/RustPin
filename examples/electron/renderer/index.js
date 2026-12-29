'use strict';

const preview = document.getElementById('preview');
const empty = document.getElementById('empty');
const sizeLabel = document.getElementById('size');
const displaysBox = document.getElementById('displays');
const infoLabel = document.getElementById('info');
const pluginLabel = document.getElementById('plugin');
const pluginButton = document.getElementById('btn-plugin');
const hideMainCheckbox = document.getElementById('chk-hide-main');

/** 当前展示的截图，保留原始 BGRA 数据以便复制/保存时零重编码。 */
let current = null;
let pluginInfo = null;

function show(payload) {
  current = payload;
  preview.src = payload.dataUrl;
  preview.style.display = 'block';
  empty.style.display = 'none';
  sizeLabel.textContent = `${payload.width} × ${payload.height} 物理像素 · 起点 (${payload.x}, ${payload.y}) · 缩放 ${payload.scaleFactor}×`;
}

/** 插件按 Electron 版本 + 平台 + 架构编译，这里把「缺哪份产物」直接显示出来。 */
async function refreshPlugin() {
  try {
    pluginInfo = await window.rustpinScreenshot.info();
  } catch (err) {
    pluginLabel.textContent = `截图插件状态：读取失败（${err.message}）`;
    pluginButton.disabled = true;
    return;
  }
  if (pluginInfo.available) {
    pluginLabel.textContent = `截图插件状态：可用（${pluginInfo.folderName}）`;
    return;
  }
  pluginButton.disabled = true;
  pluginLabel.textContent = `截图插件状态：本机没有 ${pluginInfo.folderName}/screencapture.node；仓库里现有 ${pluginInfo.bundles.join(' / ') || '(空)'}`;
}

async function refresh() {
  try {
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
  } catch (err) {
    // 常见原因：换了 Electron 位数（x64/ia32），原生产物架构对不上。
    infoLabel.textContent = `RustPin 原生模块不可用：${err.message}`;
    displaysBox.textContent = String(err.message);
    document.getElementById('btn-primary').disabled = true;
    document.getElementById('btn-all').disabled = true;
    document.getElementById('btn-native').disabled = true;
    document.getElementById('btn-copy').disabled = true;
    document.getElementById('btn-save').disabled = true;
  }
  // 插件和 RustPin 原生模块互相独立，单独探测，不因另一个失败而不跑。
  await refreshPlugin();
}

document.getElementById('btn-primary').addEventListener('click', async () => {
  const displays = await window.rustpin.displays();
  const primary = displays.find((d) => d.isPrimary) || displays[0];
  show(await window.rustpin.captureDisplay(primary.index));
});

document.getElementById('btn-all').addEventListener('click', async () => {
  show(await window.rustpin.captureAll());
});

document.getElementById('btn-plugin').addEventListener('click', async () => {
  sizeLabel.textContent = '已调起截图插件窗口…（若没看到窗口，看下面一行插件状态）';
  try {
    const payload = await window.rustpinScreenshot.capture({});
    if (payload.cancelled) {
      sizeLabel.textContent = '已取消';
      return;
    }
    show(payload);
    sizeLabel.textContent += ` · 插件耗时 ${payload.elapsedMs}ms`;
  } catch (err) {
    console.error('[renderer] screenshot plugin error:', err);
    const [first] = String(err.message).split('\n');
    sizeLabel.textContent = `${first}（可改用「框选截图（原生蒙层）」）`;
  }
});

document.getElementById('btn-native').addEventListener('click', async () => {
  console.log('[renderer] btn-native clicked');
  try {
    // hideMainWindow：截图期间是否把示例窗口藏起来，避免它出现在自己的截图里。
    const payload = await window.rustpin.captureNativeOverlay({
      hideMainWindow: hideMainCheckbox ? hideMainCheckbox.checked : true,
    });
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
