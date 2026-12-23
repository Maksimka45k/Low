import { db, TS } from './firebase.js';
import { state } from './state.js';
import { $, h, clear, getUser, toast } from './util.js';
import { inspectPeer, trustKey, safetyNumber, dmPeer, wrapGroupKeyFor, createGroupKeys } from './crypto.js';

/*
 * Предупреждения в открытом чате: ключ собеседника изменился или пропал, администратор сбрасывал пароль,
 * у группы нет ключа. Главная защита — запомненный на устройстве ключ (его админ изменить не может);
 * журнал keyResets нужен тем, у кого ключ ещё не был запомнен (новое устройство).
 */
let refs = [];
let token = 0;
let onTrusted = () => {};
let allChats = () => [];

export async function recordReset(uid) {
  try {
    await db.ref('keyResets/' + uid).push(TS);
  } catch (e) {
    console.warn('keyResets: добавьте правило в базу', e.message);
  }
}

const ackId = uid => 'low:resetAck:' + state.me.uid + ':' + uid;
const acked = uid => { try { return Number(localStorage.getItem(ackId(uid))) || 0; } catch { return 0; } };
const ack = (uid, at) => { try { localStorage.setItem(ackId(uid), String(at)); } catch {} };

async function lastReset(uid) {
  try {
    const val = (await db.ref('keyResets/' + uid).once('value')).val() || {};
    return Math.max(0, ...Object.values(val).filter(Number.isFinite));
  } catch {
    return 0;
  }
}

const peersOf = chat => {
  if (chat.type === 'channel' || chat.saved || chat.solo) return [];
  if (chat.type === 'dm') return [dmPeer(chat)].filter(Boolean);
  return Object.keys(chat.members || {}).filter(uid => uid !== state.me.uid).slice(0, 100);
};

const item = (text, danger, ...extra) => h('div', { class: 'sec-item' + (danger ? ' danger' : '') }, h('div', { text }), extra);

async function peerItems(chat, uid) {
  const out = [];
  const [info, reset, user] = await Promise.all([inspectPeer(uid, true), lastReset(uid), getUser(uid)]);
  const name = user.name + ' (@' + user.nick + ')';
  if (reset > (chat.createdAt || 0) && reset > acked(uid)) {
    out.push(item('⚠ Администратор сбрасывал пароль: ' + name + ', ' + new Date(reset).toLocaleString('ru') +
      '. За аккаунтом может быть другой человек. Проверьте личность по другому каналу связи.', true,
      h('button', { class: 'btn btn-secondary', text: 'Понятно', onclick: () => { ack(uid, reset); refreshSecurity(); } })));
  }
  if (info.status === 'changed') {
    const number = await safetyNumber(uid);
    out.push(item('⚠ Ключ шифрования изменился: ' + name + '. Так бывает после сброса пароля, но так же выглядит и подмена ключа. ' +
      (chat.type === 'dm' ? 'Отправка остановлена. ' : '') + 'Сверьте новый номер с собеседником по другому каналу:', true,
      h('code', { text: number }),
      h('button', {
        class: 'btn btn-danger', text: 'Номер совпадает, доверять',
        onclick: async () => {
          try {
            await trustKey(uid, info.current);
            await shareGroupKeys(uid);
            refreshSecurity();
            onTrusted(chat);
          } catch (e) {
            toast('Ключи', e.message, 'error');
          }
        }
      })));
  } else if (info.status === 'missing') {
    out.push(item('⚠ У пользователя ' + name + ' нет ключа шифрования.' + (chat.type === 'dm' ? ' Отправка остановлена, пока он не войдёт в аккаунт.' : ''), true));
  }
  return out;
}

async function enableGroupEncryption(chat) {
  try {
    const { keys } = await createGroupKeys(Object.keys(chat.members || {}));
    await db.ref('chats/' + chat.id + '/keys').update(keys); // по одной записи: так разрешают правила
    chat.keys = keys;
    refreshSecurity();
    onTrusted(chat);
  } catch (e) {
    toast('Шифрование', e.message, 'error');
  }
}

// Во всех общих группах заново выдаём ключ группы под новый ключ пользователя (иначе он их не откроет).
async function shareGroupKeys(uid) {
  for (const group of allChats()) {
    if (group.type !== 'group' || !group.members?.[uid] || !group.keys) continue;
    try {
      const wrapped = await wrapGroupKeyFor(group, uid);
      await db.ref('chats/' + group.id + '/keys/' + uid).set(wrapped);
    } catch (e) {
      console.warn('share group key', e.message);
    }
  }
}

export async function refreshSecurity() {
  const chat = state.chat;
  const run = ++token;
  const box = $('sec-banner');
  if (!chat) { clear(box).classList.add('hidden'); return; }
  const items = [];
  if (chat.type === 'group' && !chat.keys) {
    items.push(item('⚠ У этой группы нет ключа шифрования. Отправка остановлена.', true,
      chat.ownerId === state.me.uid
        ? h('button', { class: 'btn btn-secondary', text: 'Включить шифрование', onclick: () => enableGroupEncryption(chat) })
        : h('div', { text: 'Включить шифрование может владелец.' })));
  }
  for (const list of await Promise.all(peersOf(chat).map(uid => peerItems(chat, uid).catch(() => [])))) items.push(...list);
  if (run !== token || state.chat !== chat) return;
  clear(box).append(...items);
  box.classList.toggle('hidden', !items.length);
}

export function stopSecurity() {
  token++;
  refs.forEach(({ ref, fn }) => ref.off('value', fn));
  refs = [];
  clear($('sec-banner')).classList.add('hidden');
}

export function watchSecurity(chat, trusted, chats) {
  stopSecurity();
  onTrusted = trusted;
  allChats = chats;
  if (chat.type === 'dm') {
    for (const uid of peersOf(chat)) {
      for (const path of ['users/' + uid + '/pubKey', 'keyResets/' + uid]) {
        const ref = db.ref(path);
        const fn = () => refreshSecurity();
        ref.on('value', fn, () => {});
        refs.push({ ref, fn });
      }
    }
  }
  refreshSecurity();
}
