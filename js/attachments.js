import { state } from './state.js';
import { $, h, clear, toast } from './util.js';
import { mediaKind } from './media.js';

// Вложения, которые собраны в поле ввода, но ещё не отправлены: до MAX штук,
// с миниатюрами, крупным просмотром (тап по миниатюре) и удалением по одному.
export const MAX_FILES = 10;

state.files = [];
const urls = new Map(); // File -> blob URL, чтобы не создавать заново и корректно освобождать

const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
const sizeText = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return n + ' ' + (m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many);
};

const urlOf = file => {
  if (!urls.has(file)) urls.set(file, URL.createObjectURL(file));
  return urls.get(file);
};

function render() {
  const box = clear($('file-preview'));
  const files = state.files;
  box.classList.toggle('hidden', !files.length);
  $('file-options').classList.toggle('hidden', !files.length);
  if (!files.length) return;
  const strip = h('div', { class: 'file-strip' });
  files.forEach((file, i) => {
    const kind = mediaKind(file);
    const thumb = h('div', { class: 'file-thumb', title: file.name, onclick: () => openViewer(i) });
    if (kind === 'image') thumb.append(h('img', { src: urlOf(file), alt: '' }));
    else if (kind === 'video') thumb.append(h('video', { src: urlOf(file) + '#t=0.1', preload: 'metadata', muted: true, playsinline: true }), h('span', { class: 'file-thumb-badge', text: '▶' }));
    else thumb.append(h('div', { class: 'file-thumb-icon' }, h('span', { text: kind === 'audio' ? '🎵' : '📄' }), h('small', { text: file.name.split('.').pop().slice(0, 5).toUpperCase() })));
    thumb.append(h('button', {
      class: 'file-thumb-remove', type: 'button', title: 'Убрать',
      onclick: e => { e.stopPropagation(); removeFileAt(i); }
    }, '✕'));
    strip.append(thumb);
  });
  if (files.length < MAX_FILES) {
    strip.append(h('button', { class: 'file-thumb file-thumb-add', type: 'button', title: 'Добавить ещё', onclick: () => $('photo-input').click() }, '＋'));
  }
  const total = files.reduce((s, f) => s + f.size, 0);
  box.append(strip, h('div', { class: 'file-strip-info', text: plural(files.length, 'файл', 'файла', 'файлов') + ' · ' + sizeText(total) + ' · нажмите для просмотра' }));
}

export function addFiles(list) {
  const incoming = [...(list || [])].filter(Boolean);
  if (!incoming.length) return;
  let skipped = 0;
  for (const file of incoming) {
    if (state.files.some(f => sameFile(f, file))) continue;
    if (state.files.length >= MAX_FILES) { skipped++; continue; }
    state.files.push(file);
  }
  if (skipped) toast('Вложения', 'Можно прикрепить не больше ' + MAX_FILES + ' файлов');
  render();
}

export function removeFileAt(i) {
  const [file] = state.files.splice(i, 1);
  if (file && urls.has(file)) { URL.revokeObjectURL(urls.get(file)); urls.delete(file); }
  render();
  if (viewer && !viewer.hidden) {
    if (!state.files.length) closeViewer();
    else showAt(Math.min(index, state.files.length - 1));
  }
}

export function resetFile() {
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  state.files = [];
  closeViewer();
  render();
  for (const id of ['file-input', 'photo-input']) { const el = $(id); if (el) el.value = ''; }
}

/* ---------- Крупный просмотр перед отправкой ---------- */
let viewer = null, stage = null, counter = null, caption = null, index = 0;

function buildViewer() {
  stage = h('div', { class: 'av-stage' });
  counter = h('div', { class: 'av-counter' });
  caption = h('div', { class: 'av-caption' });
  const prev = h('button', { class: 'av-nav av-prev', type: 'button', title: 'Назад', onclick: () => step(-1) }, '‹');
  const next = h('button', { class: 'av-nav av-next', type: 'button', title: 'Вперёд', onclick: () => step(1) }, '›');
  viewer = h('div', { class: 'attach-viewer', hidden: true },
    h('div', { class: 'av-top' }, counter,
      h('button', { class: 'av-btn danger', type: 'button', onclick: () => removeFileAt(index) }, '🗑 Убрать'),
      h('button', { class: 'av-btn', type: 'button', onclick: closeViewer }, '✕')),
    stage, prev, next, caption);
  viewer.addEventListener('click', e => { if (e.target === viewer || e.target === stage) closeViewer(); });
  // свайп влево/вправо на телефоне
  let x0 = null;
  stage.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  stage.addEventListener('touchend', e => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
  });
  document.addEventListener('keydown', e => {
    if (viewer.hidden) return;
    if (e.key === 'Escape') { e.stopImmediatePropagation(); closeViewer(); }
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  }, true);
  document.body.append(viewer);
}

function showAt(i) {
  const files = state.files;
  if (!files.length) return closeViewer();
  index = (i + files.length) % files.length;
  const file = files[index];
  const kind = mediaKind(file);
  const src = urlOf(file);
  clear(stage);
  if (kind === 'image') stage.append(h('img', { src, alt: file.name }));
  else if (kind === 'video') stage.append(h('video', { src, controls: true, playsinline: true }));
  else if (kind === 'audio') stage.append(h('audio', { src, controls: true }));
  else stage.append(h('div', { class: 'av-file' }, h('div', { class: 'av-file-icon', text: '📄' }), h('div', { text: file.name })));
  counter.textContent = (index + 1) + ' / ' + files.length;
  caption.textContent = file.name + ' · ' + sizeText(file.size);
  viewer.classList.toggle('single', files.length < 2);
}

const step = d => { if (state.files.length > 1) showAt(index + d); };

export function openViewer(i) {
  if (!state.files.length) return;
  if (!viewer) buildViewer();
  viewer.hidden = false;
  showAt(i);
}

export function closeViewer() {
  if (!viewer || viewer.hidden) return;
  viewer.hidden = true;
  clear(stage);
}
