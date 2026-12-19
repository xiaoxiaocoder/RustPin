'use strict';

/**
 * 蒙层 UI 的离屏预览工具（开发用，不参与打包）。
 *
 * 在没有真实桌面的环境（CI / Xvfb）里把 `renderer/overlay.html` 渲染出来并逐阶段截图，
 * 用来肉眼检查选框、工具栏、放大镜、标注的排版是否正确。
 *
 * 做法：先造一个"假桌面"窗口 → capturePage 拿到背景图 → 以它为背景打开蒙层 →
 * 用 sendInputEvent 模拟拖拽出选区、切工具、画一条箭头 → 把每一步存成 PNG。
 *
 *   xvfb-run -a npx electron --no-sandbox test/overlay-preview.js [输出目录]
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

// electron 会把主脚本路径也塞进 argv，别把它当输出目录。
const outArg = process.argv
  .slice(1)
  .find((arg) => !arg.startsWith('-') && path.resolve(arg) !== __filename);
const OUT_DIR = outArg
  ? path.resolve(outArg)
  : path.join(__dirname, '..', 'artifacts', 'preview');
const W = 1280;
const H = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DESKTOP_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#e9edf5}
  body{background:
     radial-gradient(900px 500px at 15% 10%, #2b4a86 0%, transparent 60%),
     radial-gradient(700px 500px at 85% 20%, #6b2f6f 0%, transparent 55%),
     linear-gradient(160deg,#11151d 0%, #0b0e13 55%, #131a24 100%);}
  .win{position:absolute;left:120px;top:150px;width:620px;border-radius:10px;
       background:rgba(20,24,32,.92);border:1px solid rgba(255,255,255,.09);box-shadow:0 24px 60px rgba(0,0,0,.55);overflow:hidden}
  .bar{display:flex;gap:6px;padding:9px 12px;border-bottom:1px solid rgba(255,255,255,.07)}
  .dot{width:9px;height:9px;border-radius:50%}
  .body{padding:18px 20px 22px}
  h1{font-size:17px;margin:0 0 6px}
  p{color:#9aa6b8;margin:0 0 14px}
  li{color:#c3cbd9;margin:4px 0}
  .card{position:absolute;right:150px;top:230px;width:280px;padding:16px 18px;border-radius:12px;
        background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1)}
  .tag{display:inline-block;padding:2px 8px;border-radius:999px;background:#2f7cf6;color:#fff;font-size:11px}
</style></head><body>
  <div class="win">
    <div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span></div>
    <div class="body">
      <h1>Agent 工作台</h1>
      <p>轻松应对复杂项目，把重复的事交给它。</p>
      <ul>
        <li>擅长项目迭代、问题追踪</li>
        <li>智能任务规划，确认后执行</li>
        <li>自主编排智能体，AI 专注做事</li>
      </ul>
    </div>
  </div>
  <div class="card"><span class="tag">截图</span><p style="margin:10px 0 0">拖拽框选任意区域，标注后一键复制。</p></div>
</body></html>`;

async function captureDesktop() {
  const win = new BrowserWindow({
    width: W,
    height: H,
    show: true,
    frame: false,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DESKTOP_HTML)}`);
  await sleep(900);
  const image = await win.webContents.capturePage();
  win.hide();
  return { dataUrl: image.toDataURL(), win };
}

async function shoot(win, name) {
  const image = await win.webContents.capturePage();
  const file = path.join(OUT_DIR, `${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  console.log(`[overlay-preview] ${file} ${size.width}x${size.height}`);
}

async function state(win, tag) {
  const info = await win.webContents.executeJavaScript(
    `JSON.stringify({ tag: ${JSON.stringify(tag)}, innerWidth, innerHeight, dpr: devicePixelRatio,
      masks: [...document.querySelectorAll('.mask')].map((m) => m.style.cssText),
      debug: typeof window.__rustpinDebug === 'function' ? window.__rustpinDebug() : null })`,
    true,
  );
  console.log(`[state] ${info}`);
}

async function main() {
  const desktop = await captureDesktop();
  if (!desktop.dataUrl || desktop.dataUrl === 'data:image/png;base64,') {
    throw new Error('假桌面截图失败');
  }

  const overlay = new BrowserWindow({
    width: W,
    height: H,
    show: true,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  overlay.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log(`[renderer] ${message}`);
  });
  overlay.webContents.on('render-process-gone', (_e, details) =>
    console.log(`[renderer-gone] ${JSON.stringify(details)}`),
  );

  await overlay.loadFile(path.join(__dirname, '..', 'renderer', 'overlay.html'));
  overlay.webContents.send('overlay:init', {
    display: { index: 0, x: 0, y: 0, width: W, height: H, scaleFactor: 1, isPrimary: true },
    screenshot: desktop.dataUrl,
  });
  await sleep(900);
  await shoot(overlay, '01-idle');

  const send = (event) => overlay.webContents.sendInputEvent(event);
  // 拖拽出一个选区；中途停一下拍放大镜
  send({ type: 'mouseDown', x: 150, y: 180, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i += 1) {
    send({ type: 'mouseMove', x: 150 + i * 45, y: 180 + i * 25, button: 'left' });
  }
  await sleep(300);
  await shoot(overlay, '02-dragging');
  for (let i = 7; i <= 12; i += 1) {
    send({ type: 'mouseMove', x: 150 + i * 45, y: 180 + i * 25, button: 'left' });
  }
  send({ type: 'mouseUp', x: 690, y: 480, button: 'left', clickCount: 1 });
  await sleep(400);
  await state(overlay, 'after-select');
  await shoot(overlay, '03-selected');

  // 切到矩形工具，在选区内画一个框
  send({ type: 'keyDown', keyCode: 'r' });
  send({ type: 'keyUp', keyCode: 'r' });
  await sleep(200);
  send({ type: 'mouseDown', x: 330, y: 300, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i += 1) {
    send({ type: 'mouseMove', x: 330 + i * 23, y: 300 + i * 16, button: 'left' });
  }
  send({ type: 'mouseUp', x: 470, y: 400, button: 'left', clickCount: 1 });
  await sleep(300);
  await state(overlay, 'after-draw');
  await shoot(overlay, '04-annotated');

  overlay.hide();
  desktop.win.destroy();
  overlay.destroy();
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  try {
    await main();
    app.exit(0);
  } catch (err) {
    console.error('[overlay-preview] 失败：', err);
    app.exit(1);
  }
});
