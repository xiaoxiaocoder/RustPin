'use strict';

/**
 * 框选蒙层的交互层。
 *
 * 坐标约定：页面里的 DOM / 鼠标坐标都是 **CSS 像素**（= 物理像素 ÷ scaleFactor）；
 * 背景图按显示器物理分辨率铺满窗口，所以
 *   物理像素 = CSS 像素 × ratio，ratio = shot.naturalWidth / shot.clientWidth。
 * 这样多屏不同缩放、HiDPI 都不用特判。
 */

const shot = document.getElementById('shot');
const annot = document.getElementById('annot');
const sel = document.getElementById('sel');
const hint = document.getElementById('hint');
const sizeTag = document.getElementById('size');
const mag = document.getElementById('mag');
const magCanvas = document.getElementById('mag-canvas');
const magChip = document.getElementById('mag-chip');
const magHex = document.getElementById('mag-hex');
const magPos = document.getElementById('mag-pos');
const toolbar = document.getElementById('toolbar');
const textInput = document.getElementById('text-input');
const masks = {
  t: document.getElementById('mask-t'),
  b: document.getElementById('mask-b'),
  l: document.getElementById('mask-l'),
  r: document.getElementById('mask-r'),
};
const crossH = document.getElementById('cross-h');
const crossV = document.getElementById('cross-v');

const annotCtx = annot.getContext('2d');
const magCtx = magCanvas.getContext('2d');

const STYLE = { color: '#ff4d4f', width: 3, font: 20 };
const MAG_ZOOM = 8;

let display = null;
let ratio = 1;
let rect = null;
let ops = [];
let tool = null;
/** idle | creating | selected | moving | resizing | drawing | text */
let mode = 'idle';
let dragStart = null;
let dragOrigin = null;
let activeDir = null;
let draft = null;
let committing = false;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function rectFromDrag(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

const hasRect = () => !!rect && rect.width >= 2 && rect.height >= 2;

/* ------------------------------------------------------------------ 布局 */

function layout() {
  const dpr = window.devicePixelRatio || 1;
  annot.width = Math.round(window.innerWidth * dpr);
  annot.height = Math.round(window.innerHeight * dpr);
  annot.style.width = `${window.innerWidth}px`;
  annot.style.height = `${window.innerHeight}px`;
  annotCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redraw();
}

/** 四块遮罩围出选区，选区本身保持原亮度 */
function applyMask() {
  if (!hasRect()) {
    masks.t.style.display = 'block';
    masks.t.style.cssText = 'left:0;right:0;top:0;bottom:0';
    masks.b.style.display = 'none';
    masks.l.style.display = 'none';
    masks.r.style.display = 'none';
    return;
  }
  masks.t.style.display = 'block';
  masks.b.style.display = 'block';
  masks.l.style.display = 'block';
  masks.r.style.display = 'block';
  masks.t.style.cssText = `left:0;right:0;top:0;height:${rect.y}px`;
  masks.b.style.cssText = `left:0;right:0;top:${rect.y + rect.height}px;bottom:0`;
  masks.l.style.cssText = `left:0;top:${rect.y}px;width:${rect.x}px;height:${rect.height}px`;
  masks.r.style.cssText = `left:${rect.x + rect.width}px;top:${rect.y}px;right:0;height:${rect.height}px`;
}

function renderSelection() {
  const visible = hasRect();
  sel.style.display = visible ? 'block' : 'none';
  if (!visible) {
    sizeTag.style.display = 'none';
    applyMask();
    return;
  }
  sel.style.left = `${rect.x}px`;
  sel.style.top = `${rect.y}px`;
  sel.style.width = `${rect.width}px`;
  sel.style.height = `${rect.height}px`;
  sel.classList.toggle('ready', mode !== 'creating');

  sizeTag.style.display = 'block';
  sizeTag.textContent = `${Math.round(rect.width * ratio)} × ${Math.round(rect.height * ratio)}`;
  const above = rect.y > 24;
  sizeTag.style.left = `${rect.x}px`;
  sizeTag.style.top = `${above ? rect.y - 22 : rect.y + rect.height + 6}px`;

  applyMask();
}

/* ---------------------------------------------------------------- 标注 */

function drawShape(ctx, op) {
  ctx.save();
  ctx.strokeStyle = op.color;
  ctx.fillStyle = op.color;
  ctx.lineWidth = op.stroke || 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  switch (op.tool) {
    case 'rect':
      ctx.strokeRect(op.x, op.y, op.width, op.height);
      break;
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(
        op.x + op.width / 2,
        op.y + op.height / 2,
        Math.abs(op.width / 2),
        Math.abs(op.height / 2),
        0,
        0,
        Math.PI * 2,
      );
      ctx.stroke();
      break;
    case 'arrow': {
      const x2 = op.x + op.width;
      const y2 = op.y + op.height;
      ctx.beginPath();
      ctx.moveTo(op.x, op.y);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const angle = Math.atan2(y2 - op.y, x2 - op.x);
      const head = 14;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 7), y2 - head * Math.sin(angle - Math.PI / 7));
      ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 7), y2 - head * Math.sin(angle + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'pen':
      ctx.beginPath();
      ctx.moveTo(op.points[0].x, op.points[0].y);
      for (const p of op.points.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.stroke();
      break;
    case 'text':
      ctx.font = `600 ${op.size}px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(op.text, op.x, op.y);
      break;
    case 'mosaic':
      drawMosaic(ctx, op);
      break;
    default:
      break;
  }
  ctx.restore();
}

/** 马赛克：把背景图对应区域缩小再放大（关掉插值）得到色块 */
function drawMosaic(ctx, op) {
  const block = 10;
  const sw = Math.max(1, Math.round(op.width));
  const sh = Math.max(1, Math.round(op.height));
  const cols = Math.max(1, Math.ceil(sw / block));
  const rows = Math.max(1, Math.ceil(sh / block));
  const tmp = document.createElement('canvas');
  tmp.width = cols;
  tmp.height = rows;
  const tctx = tmp.getContext('2d');
  tctx.drawImage(shot, op.x * ratio, op.y * ratio, sw * ratio, sh * ratio, 0, 0, cols, rows);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, op.x, op.y, sw, sh);
  ctx.restore();
}

function redraw() {
  const dpr = window.devicePixelRatio || 1;
  annotCtx.clearRect(0, 0, annot.width / dpr, annot.height / dpr);
  if (!hasRect()) return;
  annotCtx.save();
  annotCtx.beginPath();
  annotCtx.rect(rect.x, rect.y, rect.width, rect.height);
  annotCtx.clip();
  for (const op of ops) drawShape(annotCtx, op);
  if (draft) drawShape(annotCtx, draft);
  annotCtx.restore();
}

/* ------------------------------------------------------------ 放大镜/取色 */

function updateMagnifier(x, y) {
  if (!shot.complete || !shot.naturalWidth) return;
  const cw = magCanvas.width;
  const ch = magCanvas.height;
  const sw = cw / MAG_ZOOM;
  const sh = ch / MAG_ZOOM;
  magCtx.imageSmoothingEnabled = false;
  magCtx.clearRect(0, 0, cw, ch);
  magCtx.drawImage(shot, (x - sw / 2) * ratio, (y - sh / 2) * ratio, sw * ratio, sh * ratio, 0, 0, cw, ch);

  const probe = document.createElement('canvas');
  probe.width = 1;
  probe.height = 1;
  const pctx = probe.getContext('2d');
  pctx.drawImage(shot, Math.round(x * ratio), Math.round(y * ratio), 1, 1, 0, 0, 1, 1);
  const [r, g, b] = pctx.getImageData(0, 0, 1, 1).data;
  const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  magChip.style.background = hex;
  magHex.textContent = hex;
  magPos.textContent = `${Math.round(x * ratio)},${Math.round(y * ratio)}`;

  const flipX = x + 24 + 132 > window.innerWidth;
  const flipY = y + 24 + 120 > window.innerHeight;
  mag.style.left = `${Math.max(0, flipX ? x - 24 - 132 : x + 24)}px`;
  mag.style.top = `${Math.max(0, flipY ? y - 24 - 120 : y + 24)}px`;
  mag.style.display = 'block';
}

const hideMagnifier = () => {
  mag.style.display = 'none';
};

/* ---------------------------------------------------------------- 工具栏 */

function positionToolbar() {
  if (!hasRect()) {
    toolbar.style.display = 'none';
    return;
  }
  toolbar.style.display = 'flex';
  const tw = toolbar.offsetWidth || 340;
  const th = toolbar.offsetHeight || 40;
  let top = rect.y + rect.height + 8;
  if (top + th > window.innerHeight) top = rect.y - th - 8;
  if (top < 4) top = clamp(rect.y + 8, 4, window.innerHeight - th - 4);
  const left = clamp(rect.x + rect.width - tw, 8, Math.max(8, window.innerWidth - tw - 8));
  toolbar.style.left = `${left}px`;
  toolbar.style.top = `${top}px`;
}

function syncToolButtons() {
  for (const btn of toolbar.querySelectorAll('button[data-tool]')) {
    btn.classList.toggle('on', btn.dataset.tool === tool);
  }
  document.getElementById('btn-undo').disabled = ops.length === 0;
}

function setTool(next) {
  tool = next;
  syncToolButtons();
  sel.style.cursor = next ? 'crosshair' : 'move';
  hideMagnifier();
}

/* ------------------------------------------------------------ 提交 / 取消 */

/** 背景图选区 + 标注 合成为物理分辨率的 PNG */
function compose() {
  const outW = Math.max(1, Math.round(rect.width * ratio));
  const outH = Math.max(1, Math.round(rect.height * ratio));
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(shot, rect.x * ratio, rect.y * ratio, outW, outH, 0, 0, outW, outH);
  ctx.drawImage(
    annot,
    Math.round(rect.x * dpr),
    Math.round(rect.y * dpr),
    Math.round(rect.width * dpr),
    Math.round(rect.height * dpr),
    0,
    0,
    outW,
    outH,
  );
  return canvas.toDataURL('image/png');
}

async function commit(action) {
  if (!hasRect() || committing) return;
  committing = true;
  try {
    await window.rustpinOverlay.commit({
      action,
      png: compose(),
      display,
      width: Math.round(rect.width * ratio),
      height: Math.round(rect.height * ratio),
      x: Math.round(rect.x * ratio),
      y: Math.round(rect.y * ratio),
    });
  } finally {
    committing = false;
  }
}

const cancel = () => window.rustpinOverlay.cancel();

/* ------------------------------------------------------------------ 事件 */

shot.addEventListener('load', () => {
  ratio = shot.naturalWidth / Math.max(1, shot.clientWidth);
  renderSelection();
});

window.addEventListener('resize', layout);

window.addEventListener('mousemove', (event) => {
  const x = event.clientX;
  const y = event.clientY;

  if (mode === 'idle') {
    crossH.style.display = 'block';
    crossV.style.display = 'block';
    crossH.style.top = `${y}px`;
    crossV.style.left = `${x}px`;
    return;
  }

  if (mode === 'creating') {
    rect = rectFromDrag(dragStart, { x, y });
    renderSelection();
    updateMagnifier(x, y);
    return;
  }

  if (mode === 'moving') {
    const dx = x - dragStart.x;
    const dy = y - dragStart.y;
    rect = {
      ...dragOrigin,
      x: clamp(dragOrigin.x + dx, 0, window.innerWidth - dragOrigin.width),
      y: clamp(dragOrigin.y + dy, 0, window.innerHeight - dragOrigin.height),
    };
    renderSelection();
    positionToolbar();
    return;
  }

  if (mode === 'resizing') {
    const next = { ...dragOrigin };
    if (activeDir.includes('w')) {
      const right = dragOrigin.x + dragOrigin.width;
      next.x = clamp(x, 0, right - 4);
      next.width = right - next.x;
    }
    if (activeDir.includes('e')) {
      next.width = clamp(x - dragOrigin.x, 4, window.innerWidth - dragOrigin.x);
    }
    if (activeDir.includes('n')) {
      const bottom = dragOrigin.y + dragOrigin.height;
      next.y = clamp(y, 0, bottom - 4);
      next.height = bottom - next.y;
    }
    if (activeDir.includes('s')) {
      next.height = clamp(y - dragOrigin.y, 4, window.innerHeight - dragOrigin.y);
    }
    rect = next;
    renderSelection();
    positionToolbar();
    return;
  }

  if (mode === 'drawing' && draft) {
    if (draft.tool === 'pen') {
      draft.points.push({ x, y });
    } else {
      const r = rectFromDrag(dragStart, { x, y });
      Object.assign(draft, { x: r.x, y: r.y, width: r.width, height: r.height });
    }
    redraw();
  }
});

window.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  const x = event.clientX;
  const y = event.clientY;
  if (event.target.closest('#toolbar')) return;

  if (mode === 'idle') {
    mode = 'creating';
    dragStart = { x, y };
    rect = { x, y, width: 0, height: 0 };
    hint.style.display = 'none';
    crossH.style.display = 'none';
    crossV.style.display = 'none';
    renderSelection();
    return;
  }

  if (!hasRect()) return;

  if (tool && x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
    dragStart = { x, y };
    if (tool === 'text') {
      mode = 'text';
      startText(x, y);
      return;
    }
    mode = 'drawing';
    draft =
      tool === 'pen'
        ? { tool, color: STYLE.color, stroke: STYLE.width, points: [{ x, y }] }
        : { tool, color: STYLE.color, stroke: STYLE.width, x, y, width: 0, height: 0 };
    return;
  }

  // 未选工具：拖动整个选区
  mode = 'moving';
  dragStart = { x, y };
  dragOrigin = { ...rect };
});

window.addEventListener('mouseup', (event) => {
  if (event.button !== 0) return;

  if (mode === 'creating') {
    const r = rectFromDrag(dragStart, { x: event.clientX, y: event.clientY });
    if (r.width < 4 || r.height < 4) {
      rect = null;
      mode = 'idle';
      hint.style.display = 'block';
      renderSelection();
      positionToolbar();
      return;
    }
    rect = r;
    mode = 'selected';
    renderSelection();
    positionToolbar();
    syncToolButtons();
    hideMagnifier();
    return;
  }

  if (mode === 'moving' || mode === 'resizing') {
    mode = 'selected';
    renderSelection();
    positionToolbar();
    return;
  }

  if (mode === 'drawing' && draft) {
    const meaningful =
      draft.tool === 'pen'
        ? draft.points.length > 1
        : Math.abs(draft.width) > 2 || Math.abs(draft.height) > 2;
    if (meaningful) ops.push(draft);
    draft = null;
    mode = 'selected';
    redraw();
    syncToolButtons();
    positionToolbar();
  }
});

for (const handle of sel.querySelectorAll('.handle')) {
  handle.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    mode = 'resizing';
    activeDir = handle.dataset.dir;
    dragStart = { x: event.clientX, y: event.clientY };
    dragOrigin = { ...rect };
    hideMagnifier();
  });
}

/* ------------------------------------------------------------------ 文字 */

function startText(x, y) {
  textInput.style.display = 'block';
  textInput.style.left = `${x}px`;
  textInput.style.top = `${y}px`;
  textInput.value = '';
  textInput.dataset.x = String(x);
  textInput.dataset.y = String(y);
  textInput.focus();
}

function commitText() {
  const text = textInput.value.trim();
  if (text) {
    ops.push({
      tool: 'text',
      color: STYLE.color,
      stroke: 1,
      size: STYLE.font,
      x: Number(textInput.dataset.x),
      y: Number(textInput.dataset.y),
      text,
    });
    redraw();
    syncToolButtons();
  }
  textInput.style.display = 'none';
  textInput.value = '';
  mode = 'selected';
}

textInput.addEventListener('keydown', (event) => {
  event.stopPropagation();
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    commitText();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    textInput.value = '';
    textInput.style.display = 'none';
    mode = 'selected';
  }
});
textInput.addEventListener('blur', () => {
  if (mode === 'text') commitText();
});

/* ------------------------------------------------------------------ 键盘 */

window.addEventListener('keydown', (event) => {
  if (mode === 'text') return;

  if (event.key === 'Escape') {
    event.preventDefault();
    cancel();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    commit('copy');
    return;
  }
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && key === 's') {
    event.preventDefault();
    commit('save');
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === 'z') {
    event.preventDefault();
    ops.pop();
    redraw();
    syncToolButtons();
    return;
  }
  if (mode === 'selected' && hasRect()) {
    const step = event.shiftKey ? 10 : 1;
    const moves = {
      arrowleft: [-step, 0],
      arrowright: [step, 0],
      arrowup: [0, -step],
      arrowdown: [0, step],
    };
    const move = moves[key];
    if (move) {
      rect = {
        ...rect,
        x: clamp(rect.x + move[0], 0, window.innerWidth - rect.width),
        y: clamp(rect.y + move[1], 0, window.innerHeight - rect.height),
      };
      renderSelection();
      positionToolbar();
      return;
    }
  }
  const shortcuts = { r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen', t: 'text', m: 'mosaic' };
  if (mode === 'selected' && shortcuts[key]) {
    setTool(tool === shortcuts[key] ? null : shortcuts[key]);
  }
});

/* ------------------------------------------------------------------ 工具栏 */

for (const btn of toolbar.querySelectorAll('button[data-tool]')) {
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    setTool(tool === btn.dataset.tool ? null : btn.dataset.tool);
  });
}
document.getElementById('btn-undo').addEventListener('click', () => {
  ops.pop();
  redraw();
  syncToolButtons();
});
document.getElementById('btn-cancel').addEventListener('click', cancel);
document.getElementById('btn-copy').addEventListener('click', () => commit('copy'));
document.getElementById('btn-save').addEventListener('click', () => commit('save'));
toolbar.addEventListener('mousedown', (event) => event.stopPropagation());

/* ---------------------------------------------------------------- 初始化 */

window.rustpinOverlay.onInit((payload) => {
  display = payload.display;
  shot.src = payload.screenshot;
  layout();
  applyMask();
});

layout();
applyMask();

// 只读调试出口：离屏预览脚本（test/overlay-preview.js）用它核对几何与操作栈。
window.__rustpinDebug = () => ({
  mode,
  tool,
  ratio,
  rect,
  ops: ops.map((op) => ({ tool: op.tool, x: op.x, y: op.y, width: op.width, height: op.height })),
});
