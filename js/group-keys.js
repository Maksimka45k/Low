import { db } from './firebase.js';
import { state } from './state.js';
import { rotatedKeys, mayWrap, KeyError } from './crypto.js';

// Ключ пора менять, если он остался у того, кого уже нет в группе, или выдан не участником.
export function needsRotation(chat) {
  if (chat?.type !== 'group' || !chat.keys) return false;
  return Object.entries(chat.keys).some(([uid, w]) => !chat.members?.[uid] || !mayWrap(chat, w.from));
}

const running = new Map();

export function rotateGroupKey(chat) {
  if (!running.has(chat.id)) running.set(chat.id, rotate(chat).finally(() => running.delete(chat.id)));
  return running.get(chat.id);
}

async function rotate(chat) {
  // Новый ключ получают только те участники, у кого уже был ключ.
  const uids = Object.keys(chat.keys || {}).filter(uid => chat.members?.[uid]);
  if (!uids.includes(state.me.uid)) throw new KeyError('nowrap', 'Нет доступа к ключу группы');
  const { keys, skipped } = await rotatedKeys(chat, uids);
  const update = {};
  for (const uid of Object.keys(chat.keys)) update[uid] = keys[uid] || null;
  await db.ref('chats/' + chat.id + '/keys').update(update);
  chat.keys = keys;
  return skipped;
}

// Перед отправкой: если кто-то вышел из группы, сначала меняем ключ.
export async function ensureGroupKeys(chat) {
  const snap = await db.ref('chats/' + chat.id).once('value');
  const fresh = snap.val();
  if (!fresh) return;
  Object.assign(chat, { members: fresh.members, keys: fresh.keys, ownerId: fresh.ownerId });
  if (!needsRotation(chat)) return;
  try {
    await rotateGroupKey(chat);
  } catch (e) {
    console.warn('rotate', e.message);
    throw new KeyError('stale', 'Состав группы изменился, а ключ обновить не удалось. Отправка остановлена: ключ обновится, когда чат откроет владелец.');
  }
}
