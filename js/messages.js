import { db, TS } from './firebase.js';
import { state } from './state.js';
import { LIMITS } from './config.js';
import { $, h, clear, avatar, getUser, linkify, toast, formatTime, getCurrentTime, isSelf } from './util.js';
import { chatKey, sendKey, dmPeer, encryptJson, decryptJson, encryptFile, messageAad } from './crypto.js';
import { ensureGroupKeys } from './group-keys.js';
import { refreshSecurity } from './security.js';
import { cleanMedia } from './sanitize.js';
import { uploadFile, attachmentNode, galleryNode, safeMediaUrl } from './media.js';
import { openForward } from './forward.js';
import { canSaveGif, saveGifFav } from './gif.js';
import { activityNode } from './activities.js';
import { resetFile, addFiles } from './attachments.js';

export { resetFile, addFiles };

const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return n + ' ' + (m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many);
};

// Подпись вложений для превью чата и ответа: «📎 name», «🖼 3 фото», «📎 4 файла».
function attachLabel(payload) {
  const files = payload.files;
  if (files?.length) {
    const images = files.every(f => /^image\//.test(f.type || ''));
    return images ? '🖼 ' + files.length + ' фото' : '📎 ' + plural(files.length, 'файл', 'файла', 'файлов');
  }
  return payload.file ? '📎 ' + (payload.file.name || 'файл') : '';
}

let query = null;
let handlers = null;

export const otherUid = dmPeer;

// Открытый текст отправляется только в каналы. Во всех остальных чатах — шифрование или отказ с причиной.
export async function resolveMode(chat) {
  if (chat.type === 'channel') return { mode: 'plain' };
  try {
    if (chat.type === 'group') await ensureGroupKeys(chat);
    return { mode: 'enc', key: await sendKey(chat) };
  } catch (e) {
    console.warn('send blocked', e.message);
    return { mode: 'blocked', reason: e.message || 'Шифрование недоступно', code: e.code };
  }
}

export function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

export function handleKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
}

function scrollBottom() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
}

// Картинки, GIF и расшифрованные файлы подгружаются позже и раздвигают переписку.
// Пока идёт подгрузка (до 8 секунд) и пользователь сам не прокручивает, держим чат внизу.
let stick = false, stickTimer = 0, pinReady = false;

function ensurePin() {
  if (pinReady) return;
  pinReady = true;
  const box = $('messages');
  const onMedia = () => { if (stick) scrollBottom(); };
  box.addEventListener('load', onMedia, true);
  box.addEventListener('loadedmetadata', onMedia, true);
  for (const ev of ['wheel', 'touchmove', 'keydown', 'mousedown']) box.addEventListener(ev, () => { stick = false; }, { passive: true });
}

function pinBottom() {
  ensurePin();
  stick = true;
  clearTimeout(stickTimer);
  stickTimer = setTimeout(() => { stick = false; }, 8000);
  scrollBottom();
}

function findNode(id) {
  return $('messages').querySelector('[data-id="' + CSS.escape(id) + '"]');
}

async function decode(chat, msg) {
  if (msg.v !== 2) {
    const plain = { text: msg.text || '', file: msg.file || null, replyTo: msg.replyTo || null, fwd: msg.fwd || null, act: msg.act || null };
    if (chat.type === 'channel') return plain;
    // Незашифрованное сообщение в зашифрованном чате мог записать кто угодно с доступом к базе:
    // помечаем его и не запускаем из него активности.
    return { ...plain, act: null, unverified: true };
  }
  const open = async () => {
    const key = await chatKey(chat);
    return key && msg.enc ? decryptJson(key, msg.enc, messageAad(chat.id, msg.from)) : null;
  };
  let data = await open();
  if (!data && chat.type === 'group') {
    // Ключ группы мог только что смениться, а локальная копия чата — отстать.
    const keys = (await db.ref('chats/' + chat.id + '/keys').once('value')).val();
    if (keys) {
      chat.keys = keys;
      data = await open();
    }
  }
  return data || { text: '🔒 не удалось расшифровать', failed: true };
}

async function replyNode(reply) {
  const user = await getUser(reply.from);
  return h('div', { class: 'reply-to', onclick: () => jumpTo(reply.id) },
    h('div', { class: 'reply-to-title', text: 'В ответ ' + user.name }),
    h('div', { class: 'reply-to-text', text: String(reply.text || '') }));
}

async function buildNode(chat, msg, payload) {
  const isMe = msg.from === state.me.uid;
  const user = isMe ? state.me : await getUser(msg.from);
  const bubble = h('div', { class: 'message-bubble' });
  if (!isMe && chat.type !== 'dm') bubble.append(h('div', { class: 'message-sender', text: user.name }));
  if (payload.unverified) bubble.append(h('div', { class: 'unverified-mark', text: '⚠ Не зашифровано: отправитель не подтверждён' }));
  if (payload.fwd?.name) bubble.append(h('div', { class: 'forwarded', text: '↪ Переслано от ' + String(payload.fwd.name).slice(0, 40) }));
  if (payload.replyTo) bubble.append(await replyNode(payload.replyTo));
  if (payload.act) {
    bubble.append(activityNode(payload, msg));
  } else {
    if (payload.text) bubble.append(h('div', { class: 'message-text' }, linkify(String(payload.text))));
    if (payload.files?.length) bubble.append(galleryNode(payload.files));
    else if (payload.file?.url) bubble.append(attachmentNode(payload.file));
  }
  if (msg.edited) bubble.append(h('span', { class: 'edited-mark', text: '(изменено)' }));
  bubble.append(h('div', { class: 'message-time', text: formatTime(msg.at) + (isMe ? ' ✓✓' : '') }));
  return h('div', {
    class: 'message-wrapper ' + (isMe ? 'out' : 'in') + (payload.unverified ? ' unverified' : ''),
    'data-id': msg.id,
    'data-at': String(msg.at || 0),
    oncontextmenu: e => { e.preventDefault(); showContextMenu(e, msg.id); }
  }, isMe ? null : avatar(user, 'message-avatar'), h('div', {}, bubble), isMe ? avatar(state.me, 'message-avatar') : null);
}

async function addMessage(chat, msg, live) {
  if (state.chat !== chat || findNode(msg.id)) return;
  const payload = await decode(chat, msg);
  const node = await buildNode(chat, msg, payload);
  if (state.chat !== chat || findNode(msg.id)) return;
  state.messages.set(msg.id, { msg, payload });
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  let before = null;
  for (let i = box.children.length - 1; i >= 0; i--) {
    const at = box.children[i].dataset.at;
    if (at && Number(at) > msg.at) before = box.children[i];
    else break;
  }
  box.insertBefore(node, before);
  if (live && (msg.from === state.me.uid || nearBottom)) pinBottom();
  if (live && msg.from !== state.me.uid && document.visibilityState === 'visible') {
    db.ref('chats/' + chat.id + '/unread/' + state.me.uid).set(0);
  }
}

async function updateMessage(chat, msg) {
  const old = findNode(msg.id);
  if (state.chat !== chat || !old) return;
  const payload = await decode(chat, msg);
  const node = await buildNode(chat, msg, payload);
  state.messages.set(msg.id, { msg, payload });
  old.replaceWith(node);
}

function removeMessage(id) {
  findNode(id)?.remove();
  state.messages.delete(id);
}

export function jumpTo(id) {
  const el = findNode(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1000);
}

export function stopMessages() {
  if (query && handlers) {
    query.off('child_added', handlers.added);
    query.off('child_changed', handlers.changed);
    query.off('child_removed', handlers.removed);
  }
  query = null;
  handlers = null;
  state.messages.clear();
}

function messageQuery(chat) {
  const base = db.ref('messages/' + chat.id).orderByChild('at');
  const cleared = chat.cleared?.[state.me.uid] || 0;
  return cleared ? base.startAt(cleared + 1) : base;
}

export function startMessages() {
  stopMessages();
  const chat = state.chat;
  clear($('messages'));
  query = messageQuery(chat).limitToLast(LIMITS.page);
  let chain = Promise.resolve();
  let ready = false;
  const enqueue = fn => { chain = chain.then(fn).catch(console.error); };
  const item = snap => ({ id: snap.key, ...snap.val() });
  handlers = {
    added: snap => enqueue(() => addMessage(chat, item(snap), ready)),
    changed: snap => enqueue(() => updateMessage(chat, item(snap))),
    removed: snap => enqueue(() => removeMessage(snap.key))
  };
  const fail = err => console.warn(err.message);
  query.on('child_added', handlers.added, fail);
  query.on('child_changed', handlers.changed, fail);
  query.on('child_removed', handlers.removed, fail);
  query.once('value', snap => enqueue(() => {
    ready = true;
    pinBottom();
    if (snap.numChildren() >= LIMITS.page) addOlderButton(chat);
  }), fail);
}

function addOlderButton(chat) {
  $('messages').prepend(h('button', {
    class: 'btn btn-secondary load-older', 'data-older': '1', text: 'Загрузить ранее',
    onclick: e => loadOlder(chat, e.currentTarget)
  }));
}

async function loadOlder(chat, button) {
  const first = $('messages').querySelector('.message-wrapper');
  if (!first) return;
  button.disabled = true;
  const snap = await messageQuery(chat).endAt(Number(first.dataset.at) - 1).limitToLast(LIMITS.page).once('value');
  const items = [];
  snap.forEach(child => { items.push({ id: child.key, ...child.val() }); });
  const box = $('messages');
  const before = box.scrollHeight;
  for (const msg of items) await addMessage(chat, msg, false);
  box.scrollTop += box.scrollHeight - before;
  if (items.length < LIMITS.page) button.remove();
  else button.disabled = false;
}

function hideContextMenu() {
  $('context-menu').classList.remove('show');
}

export { hideContextMenu };

function showContextMenu(e, id) {
  const entry = state.messages.get(id);
  if (!entry) return;
  const { msg, payload } = entry;
  const mine = msg.from === state.me.uid;
  const items = [{ icon: '↩️', label: 'Ответить', run: () => setReply(entry) }];
  if (!payload.failed && !payload.act) items.push({ icon: '↪️', label: 'Переслать', run: () => openForward(entry) });
  if (canSaveGif(payload.file)) items.push({ icon: '⭐', label: 'В избранные GIF', run: () => saveGifFav(payload.file) });
  if (mine && payload.text && !payload.failed && !payload.unverified) items.push({ icon: '✎', label: 'Редактировать', run: () => startEditing(entry) });
  if (payload.text) items.push({ icon: '📋', label: 'Копировать', run: () => copyText(payload.text) });
  if (mine) items.push({ icon: '🗑', label: 'Удалить', danger: true, run: () => deleteMessage(state.chat, id, payload) });
  const menu = clear($('context-menu'));
  for (const it of items) {
    menu.append(h('div', { class: 'context-item' + (it.danger ? ' danger' : ''), text: it.icon + ' ' + it.label, onclick: () => { it.run(); hideContextMenu(); } }));
  }
  menu.style.left = Math.min(e.clientX, window.innerWidth - 180) + 'px';
  menu.style.top = Math.min(e.clientY, window.innerHeight - (items.length * 44 + 20)) + 'px';
  menu.classList.add('show');
}

// Хранилища файлов (анонимные загрузки) не дают удалить файл, об этом честно предупреждаем.
function deleteMessage(chat, id, payload) {
  const files = [payload.file, ...(payload.files || [])].filter(f => f && safeMediaUrl(f.url));
  if (files.some(f => !f.enc && !/klipy\.com/.test(f.url)) &&
    !confirm('Сообщение удалится, но сам файл останется в хранилище и будет доступен по прямой ссылке. Удалить сообщение?')) return;
  db.ref('messages/' + chat.id + '/' + id).remove().catch(e => toast('Ошибка', e.message, 'error'));
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast('Скопировано', '', 'success'), () => {});
}

async function setReply({ msg, payload }) {
  state.editing = null;
  state.replyTo = { id: msg.id, from: msg.from, text: String(payload.text || attachLabel(payload)).slice(0, 120) };
  const box = $('reply-preview');
  const user = await getUser(msg.from);
  clear(box).append(h('div', { class: 'reply-preview-content' },
    h('span', { class: 'reply-preview-close', 'data-act': 'cancelReply', text: '✕' }),
    h('div', { class: 'reply-preview-title', text: 'Ответ ' + user.name }),
    h('div', { class: 'reply-preview-text', text: state.replyTo.text })));
  box.classList.remove('hidden');
}

export function cancelReply() {
  state.replyTo = null;
  clear($('reply-preview')).classList.add('hidden');
}

function startEditing(entry) {
  cancelReply();
  state.editing = entry;
  const input = $('message-input');
  input.value = entry.payload.text;
  input.focus();
  autoResize(input);
  $('cancel-edit-btn').classList.remove('hidden');
  $('send-btn').textContent = '✔';
}

export function cancelEditing() {
  state.editing = null;
  const input = $('message-input');
  input.value = '';
  autoResize(input);
  $('cancel-edit-btn').classList.add('hidden');
  $('send-btn').textContent = '➤';
}

export function resetComposer() {
  cancelReply();
  resetFile();
  if (state.editing) cancelEditing();
  const input = $('message-input');
  input.value = '';
  autoResize(input);
}

export async function uploadAttachment(file, encrypted) {
  file = await cleanMedia(file);
  const limit = encrypted ? LIMITS.encryptedFile : LIMITS.plainFile;
  if (file.size > limit) throw new Error('Файл больше ' + limit / 1048576 + ' MB');
  const permanent = !$('temp-file-checkbox').checked;
  const meta = { name: file.name.slice(0, 120), size: file.size, type: file.type };
  if (encrypted) {
    const { blob, enc } = await encryptFile(file);
    meta.url = await uploadFile(new File([blob], 'data.bin'), permanent);
    meta.enc = enc;
  } else {
    meta.url = await uploadFile(file, permanent);
  }
  return meta;
}

async function touchChat(chat, mode, payload) {
  let preview = '🔒 Сообщение';
  if (mode !== 'enc') {
    const text = payload.text ? payload.text.slice(0, 45) + (payload.text.length > 45 ? '...' : '')
      : payload.act?.type === 'poll' ? '📊 ' + String(payload.act.q).slice(0, 40) : (attachLabel(payload) || '📎 файл');
    preview = state.me.name + ': ' + text;
  }
  await db.ref('chats/' + chat.id).update({ lastMsg: preview, lastMsgTime: getCurrentTime(), lastAt: TS });
  if (chat.type === 'dm') {
    const other = otherUid(chat);
    if (other) db.ref('userChats/' + other + '/' + chat.id).set(true).catch(() => {});
  }
  for (const uid of Object.keys(chat.participants || chat.members || {})) {
    if (uid !== state.me.uid) db.ref('chats/' + chat.id + '/unread/' + uid).transaction(v => (v || 0) + 1);
  }
}

async function commitEdit(chat, text) {
  const entry = state.editing;
  cancelEditing();
  if (!text) return;
  const update = { edited: true, editedAt: TS };
  if (entry.msg.v === 2) {
    const { mode, key, reason } = await resolveMode(chat);
    if (mode !== 'enc') {
      toast('Шифрование', reason, 'error');
      return;
    }
    const { failed, ...clean } = entry.payload;
    update.enc = await encryptJson(key, { ...clean, text }, messageAad(chat.id, state.me.uid));
  } else if (chat.type === 'channel') {
    update.text = text;
  } else {
    return;
  }
  await db.ref('messages/' + chat.id + '/' + entry.msg.id).update(update);
}

function setSending(on) {
  state.sending = on;
  $('send-btn').disabled = on;
  if (!state.editing) $('send-btn').textContent = on ? '⏳' : '➤';
}

// Один push сообщения. В открытых чатах (каналах) несколько файлов уходят отдельными сообщениями:
// так формат совпадает со старыми клиентами и правилами базы. В шифрованных — одним сообщением-альбомом.
async function pushPayload(chat, mode, key, payload) {
  if (mode === 'plain' && payload.files?.length) {
    const { files, ...rest } = payload;
    for (const [i, file] of files.entries()) await pushPayload(chat, mode, key, i === 0 ? { ...rest, file } : { file });
    return;
  }
  const msg = { from: state.me.uid, at: TS };
  if (mode === 'enc') {
    msg.v = 2;
    msg.enc = await encryptJson(key, payload, messageAad(chat.id, state.me.uid));
  } else {
    Object.assign(msg, payload);
  }
  await db.ref('messages/' + chat.id).push(msg);
}

export async function sendPayload(chat, payload) {
  const { mode, key, reason } = await resolveMode(chat);
  if (mode === 'blocked') throw new Error(reason);
  if (mode === 'plain' && (payload.file?.enc || payload.files?.some(f => f.enc))) throw new Error('Зашифрованный файл нельзя переслать в канал');
  await pushPayload(chat, mode, key, payload);
  await touchChat(chat, mode, payload);
}

export async function sendGif(file) {
  const chat = state.chat;
  if (!chat || state.sending || state.editing) return;
  setSending(true);
  try {
    const { mode, key, reason } = await resolveMode(chat);
    if (mode === 'blocked') {
      toast('Шифрование', reason, 'error');
      refreshSecurity();
      return;
    }
    const payload = { file };
    if (state.replyTo) payload.replyTo = { ...state.replyTo };
    const msg = { from: state.me.uid, at: TS };
    if (mode === 'enc') {
      msg.v = 2;
      msg.enc = await encryptJson(key, payload, messageAad(chat.id, state.me.uid));
    } else {
      Object.assign(msg, payload);
    }
    await db.ref('messages/' + chat.id).push(msg);
    cancelReply();
    await touchChat(chat, mode, payload);
  } catch (e) {
    toast('Ошибка', e.message || 'Не удалось отправить', 'error');
  } finally {
    setSending(false);
  }
}

// Загружаем до трёх файлов одновременно; на кнопке отправки видно «выгружено/всего».
async function uploadMany(files, encrypted) {
  const out = new Array(files.length);
  let next = 0, done = 0;
  const label = () => { if (files.length > 1) $('send-btn').textContent = done + '/' + files.length; };
  label();
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      out[i] = await uploadAttachment(files[i], encrypted);
      done++;
      label();
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
  return out;
}

export async function sendMessage() {
  const chat = state.chat;
  if (!chat || state.sending) return;
  const input = $('message-input');
  const text = input.value.trim();
  setSending(true);
  try {
    if (state.editing) {
      await commitEdit(chat, text);
      return;
    }
    const files = [...state.files];
    if (!text && !files.length) return;
    const { mode, key, reason } = await resolveMode(chat);
    if (mode === 'blocked') {
      toast('Шифрование', reason, 'error');
      refreshSecurity();
      return;
    }
    const payload = {};
    if (text) payload.text = text;
    if (state.replyTo) payload.replyTo = { ...state.replyTo };
    if (files.length) {
      const metas = await uploadMany(files, mode === 'enc');
      if (metas.length === 1) payload.file = metas[0];
      else payload.files = metas;
    }
    await pushPayload(chat, mode, key, payload);
    input.value = '';
    autoResize(input);
    cancelReply();
    resetFile();
    await touchChat(chat, mode, payload);
  } catch (e) {
    toast('Ошибка', e.message || 'Не удалось отправить', 'error');
  } finally {
    setSending(false);
  }
}
