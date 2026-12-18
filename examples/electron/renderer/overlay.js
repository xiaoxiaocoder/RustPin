'use strict';

const shot = document.getElementById('shot');
const dim = document.getElementById('dim');
const sel = document.getElementById('sel');
const hint = document.getElementById('hint');
const sizeTag = document.getElementById('size');

let display = null;
let origin = null;
let current = null;

window.rustpinOverlay.onInit((payload) => {
  display = payload.display;
  shot.src = payload.screenshot;
});

function rectFrom(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

function render(rect) {
  sel.style.display = rect && rect.width > 0 && rect.height > 0 ? 'block' : 'none';
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    sizeTag.style.display = 'none';
    return;
  }
  sel.style.left = `${rect.x}px`;
  sel.style.top = `${rect.y}px`;
  sel.style.width = `${rect.width}px`;
  sel.style.height = `${rect.height}px`;

  const scale = display?.scaleFactor || 1;
  sizeTag.style.display = 'block';
  sizeTag.textContent = `${Math.round(rect.width * scale)} × ${Math.round(rect.height * scale)}`;
  sizeTag.style.left = `${rect.x}px`;
  sizeTag.style.top = `${Math.max(0, rect.y - 22)}px`;
}

window.addEventListener('mousedown', (event) => {
  if (event.button !== 0) return;
  origin = { x: event.clientX, y: event.clientY };
  current = { x: origin.x, y: origin.y, width: 0, height: 0 };
  dim.style.display = 'none';
  hint.style.display = 'none';
  render(current);
});

window.addEventListener('mousemove', (event) => {
  if (!origin) return;
  current = rectFrom(origin, { x: event.clientX, y: event.clientY });
  render(current);
});

window.addEventListener('mouseup', async (event) => {
  if (!origin) return;
  const rect = rectFrom(origin, { x: event.clientX, y: event.clientY });
  origin = null;
  if (rect.width < 2 || rect.height < 2) {
    dim.style.display = 'block';
    hint.style.display = 'block';
    render(null);
    return;
  }
  await window.rustpinOverlay.select({ display, rect });
});

window.addEventListener('keydown', async (event) => {
  if (event.key === 'Escape') {
    await window.rustpinOverlay.cancel();
  }
  if (event.key === 'Enter' && current && current.width > 1) {
    await window.rustpinOverlay.select({ display, rect: current });
  }
});
