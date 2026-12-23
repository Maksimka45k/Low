import { db } from './firebase.js';
import { state } from './state.js';
import { isSelf } from './util.js';

const te = new TextEncoder();
const td = new TextDecoder();
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const AES = { name: 'AES-GCM', length: 256 };
const SAFE_TYPES = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|ogg)|audio\/(mpeg|ogg|wav|webm|mp4|aac|x-m4a)|application\/pdf|text\/plain)$/;

export const cryptoAvailable = !!globalThis.crypto?.subtle;

const rand = n => crypto.getRandomValues(new Uint8Array(n));

export function toB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

function openStore() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('low-keys', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function runStore(mode, fn) {
  const database = await openStore();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('keys', mode);
    const req = fn(tx.objectStore('keys'));
    tx.oncomplete = () => { database.close(); resolve(req.result); };
    tx.onerror = () => { database.close(); reject(tx.error); };
  });
}

const withStore = (mode, fn) => Promise.race([
  runStore(mode, fn),
  new Promise((_, reject) => setTimeout(() => reject(new Error('indexedDB timeout')), 3000))
]);

export const forgetKeys = uid => withStore('readwrite', s => s.delete(uid)).catch(() => {});

const importPrivate = jwk => crypto.subtle.importKey('jwk', jwk, ECDH, false, ['deriveKey']);
const publicOf = jwk => ({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true, key_ops: [] });
const samePub = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;

/* ---------- пароль → два независимых секрета ---------- */

// Из пароля на устройстве выводится мастер-секрет, а из него через HKDF — два разных значения:
// authPassword уходит в Firebase вместо пароля, ключ резервной копии не покидает устройство.
export async function deriveSecrets(nick, password) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = te.encode('low:kdf:v2:' + nick.toLowerCase());
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, base, 256);
  const master = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const auth = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: te.encode('low:auth') }, master, 256);
  return { master, authPassword: 'v2.' + toB64(auth) };
}

const backupKey = (master, salt) => crypto.subtle.deriveKey(
  { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('low:key-backup') }, master, AES, false, ['encrypt', 'decrypt']);

// Старый формат копии: ключ выводился прямо из пароля. Нужен только для переноса старых аккаунтов.
async function legacyBackupKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, base, AES, false, ['decrypt']);
}

async function writeBackup(uid, privJwk, secrets) {
  const salt = rand(16);
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await backupKey(secrets.master, salt), te.encode(JSON.stringify(privJwk)));
  await db.ref('keyBackups/' + uid).set({ salt: toB64(salt), iv: toB64(iv), ct: toB64(ct) });
}

async function readBackup(uid, box, password, secrets) {
  const salt = fromB64(box.salt);
  const open = key => crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, key, fromB64(box.ct));
  try {
    return JSON.parse(td.decode(await open(await backupKey(secrets.master, salt))));
  } catch (e) {
    if (e.name !== 'OperationError') throw e;
  }
  const jwk = JSON.parse(td.decode(await open(await legacyBackupKey(password, salt))));
  await writeBackup(uid, jwk, secrets);
  return jwk;
}

export async function unlockKeys(uid, password, secrets) {
  const [backup, pubSnap] = await Promise.all([
    db.ref('keyBackups/' + uid).once('value'),
    db.ref('users/' + uid + '/pubKey').once('value')
  ]);
  let jwk;
  if (backup.exists() && pubSnap.exists()) {
    jwk = await readBackup(uid, backup.val(), password, secrets);
  } else {
    const pair = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
    jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    await writeBackup(uid, jwk, secrets);
  }
  // Настоящий открытый ключ берём из приватного: подмену users/{uid}/pubKey в базе это исправляет.
  const pub = publicOf(jwk);
  if (!samePub(pub, pubSnap.val())) await db.ref('users/' + uid + '/pubKey').set(pub);
  const key = await importPrivate(jwk);
  await withStore('readwrite', s => s.put({ key, pub }, uid)).catch(() => {});
  state.privKey = key;
  state.myPub = pub;
  state.me.pubKey = pub;
  return key;
}

export async function restoreKeys(uid) {
  const saved = await withStore('readonly', s => s.get(uid)).catch(() => null);
  if (!saved?.key || !samePub(saved.pub, state.me.pubKey)) return false;
  state.privKey = saved.key;
  state.myPub = saved.pub;
  return true;
}

/* ---------- ключи собеседников: запоминаются при первом контакте ---------- */

export class KeyError extends Error {
  constructor(code, message, uid) {
    super(message);
    this.code = code;
    this.uid = uid;
  }
}

const serverKeys = new Map();  // uid -> последний прочитанный из базы pubKey
const pins = new Map();        // uid -> { cur, old[] }
const derived = new Map();     // x собеседника -> общий ключ
const chatKeys = new Map();    // chatId -> { tag, key }
const rings = new WeakMap();   // текущий ключ -> [текущий, ...прежние], чтобы читать старые сообщения

export function resetCrypto() {
  serverKeys.clear();
  pins.clear();
  derived.clear();
  chatKeys.clear();
  state.privKey = null;
  state.myPub = null;
}

const pinId = uid => 'pin:' + state.me.uid + ':' + uid;

async function loadPin(uid) {
  if (pins.has(uid)) return pins.get(uid);
  const pin = await withStore('readonly', s => s.get(pinId(uid))).catch(() => null);
  if (pin) pins.set(uid, pin);
  return pin || null;
}

async function savePin(uid, pin) {
  pins.set(uid, pin);
  await withStore('readwrite', s => s.put(pin, pinId(uid))).catch(e => console.warn('pin', e.message));
}

// status: ok — ключ совпадает с запомненным; changed — в базе другой ключ; missing — ключа в базе нет.
export async function inspectPeer(uid, fresh = false) {
  if (uid === state.me.uid) return { status: state.myPub ? 'ok' : 'missing', current: state.myPub, pin: { cur: state.myPub, old: [] } };
  if (fresh || !serverKeys.has(uid)) serverKeys.set(uid, (await db.ref('users/' + uid + '/pubKey').once('value')).val());
  const current = serverKeys.get(uid);
  let pin = await loadPin(uid);
  if (!pin && current) {
    pin = { cur: { x: current.x, y: current.y }, old: [] };
    await savePin(uid, pin);
  }
  const status = !current ? 'missing' : samePub(current, pin.cur) ? 'ok' : 'changed';
  return { status, current, pin };
}

// Пользователь явно согласился доверять новому ключу. seen — тот ключ, номер которого ему показали.
export async function trustKey(uid, seen) {
  const { current, pin } = await inspectPeer(uid, true);
  if (!samePub(current, seen)) throw new Error('Ключ снова изменился. Проверьте номер ещё раз.');
  if (samePub(current, pin.cur)) return;
  await savePin(uid, { cur: { x: current.x, y: current.y }, old: [pin.cur, ...pin.old].slice(0, 10) });
  chatKeys.clear();
}

export const hasKeys = async uid => !!(await inspectPeer(uid, true)).current;

async function ecdh(pub) {
  if (!derived.has(pub.x)) {
    const peer = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y }, ECDH, false, []);
    derived.set(pub.x, await crypto.subtle.deriveKey({ name: 'ECDH', public: peer }, state.privKey, AES, false, ['encrypt', 'decrypt']));
  }
  return derived.get(pub.x);
}

const ring = keys => {
  if (keys[0]) rings.set(keys[0], keys);
  return keys[0] || null;
};

// Ключи для ЧТЕНИЯ: только запомненные (новый неподтверждённый ключ сюда не попадает).
async function readKeys(uid) {
  if (!state.privKey) return [];
  const { pin } = await inspectPeer(uid);
  if (!pin?.cur) return [];
  return Promise.all([pin.cur, ...pin.old].map(ecdh));
}

// Ключ для ОТПРАВКИ: только если ключ в базе прямо сейчас совпадает с запомненным.
async function writeKey(uid) {
  if (!state.privKey) throw new KeyError('nokeys', 'Ключи не загружены. Войдите заново.', uid);
  const { status, pin } = await inspectPeer(uid, true);
  if (status === 'missing') throw new KeyError('missing', 'У собеседника нет ключа шифрования. Отправка остановлена.', uid);
  if (status === 'changed') throw new KeyError('changed', 'Ключ шифрования собеседника изменился. Отправка остановлена, пока вы его не подтвердите.', uid);
  return ecdh(pin.cur);
}

export const dmPeer = chat => (isSelf(chat) ? state.me.uid : Object.keys(chat.participants || {}).find(uid => uid !== state.me.uid));

// wrapped.from должен быть владельцем или участником группы.
export const mayWrap = (chat, from) => from === chat.ownerId || !!chat.members?.[from];

const importRing = async raw => {
  if (!raw.length || raw.length % 32) throw new Error('bad keyring');
  const keys = [];
  for (let i = 0; i < raw.length; i += 32) keys.push(await crypto.subtle.importKey('raw', raw.slice(i, i + 32), AES, true, ['encrypt', 'decrypt']));
  return ring(keys);
};

// Ключ чата для чтения. Прежние версии лежат в связке рядом с ним (см. decryptJson).
export async function chatKey(chat) {
  if (!chat || chat.type === 'channel' || !state.privKey) return null;
  if (chat.type === 'dm') {
    const other = dmPeer(chat);
    return other ? ring(await readKeys(other)) : null;
  }
  const wrapped = chat.keys?.[state.me.uid];
  if (!wrapped || !mayWrap(chat, wrapped.from)) return null;
  const cached = chatKeys.get(chat.id);
  if (cached?.tag === wrapped.ct) return cached.key;
  for (const wrapper of await readKeys(wrapped.from)) {
    try {
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(wrapped.iv) }, wrapper, fromB64(wrapped.ct));
      const key = await importRing(new Uint8Array(raw));
      chatKeys.set(chat.id, { tag: wrapped.ct, key });
      return key;
    } catch (e) {
      if (e.name !== 'OperationError') throw e;
    }
  }
  return null;
}

// Ключ чата для отправки; при любой проблеме бросает KeyError с понятным текстом.
export async function sendKey(chat) {
  if (chat.type === 'dm') {
    const other = dmPeer(chat);
    if (!other) throw new KeyError('missing', 'Не найден собеседник');
    const key = await writeKey(other);
    await chatKey(chat); // регистрирует прежние ключи для чтения
    return key;
  }
  if (!chat.keys) throw new KeyError('nogroupkeys', 'У группы нет ключа шифрования. Отправка остановлена.');
  const key = await chatKey(chat);
  if (!key) throw new KeyError('nowrap', 'Нет доступа к ключу группы. Попросите владельца добавить вас заново.');
  return key;
}

/* ---------- групповой ключ ----------
 * В keys/{uid} лежит зашифрованная связка: 32 байта текущего ключа и за ними прежние. Формат записи
 * в базе тот же, что раньше ({from, iv, ct}), поэтому старые группы читаются без изменений. */

async function wrapRaw(raw, uid) {
  const wrapper = await writeKey(uid);
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapper, raw);
  return { from: state.me.uid, iv: toB64(iv), ct: toB64(ct) };
}

async function rawRing(key) {
  const keys = rings.get(key) || [key];
  const parts = await Promise.all(keys.map(k => crypto.subtle.exportKey('raw', k)));
  const out = new Uint8Array(parts.length * 32);
  parts.forEach((p, i) => out.set(new Uint8Array(p), i * 32));
  return out;
}

export async function createGroupKeys(uids) {
  const key = await crypto.subtle.generateKey(AES, true, ['encrypt', 'decrypt']);
  const raw = await rawRing(key);
  const keys = {};
  for (const uid of uids) keys[uid] = await wrapRaw(raw, uid);
  return { key, keys };
}

export async function wrapGroupKeyFor(chat, uid) {
  const key = await chatKey(chat);
  if (!key) throw new Error('Нет ключа группы');
  return wrapRaw(await rawRing(key), uid);
}

// Новая версия ключа для списка uids. Тех, чей ключ изменился или пропал, пропускаем: им ничего не выдаётся.
export async function rotatedKeys(chat, uids) {
  const old = await chatKey(chat);
  if (!old) throw new Error('Нет ключа группы');
  const fresh = await crypto.subtle.generateKey(AES, true, ['encrypt', 'decrypt']);
  const all = [fresh, ...(rings.get(old) || [old])].slice(0, 100);
  ring(all);
  const raw = await rawRing(fresh);
  const keys = {}, skipped = [];
  for (const uid of uids) {
    try {
      keys[uid] = await wrapRaw(raw, uid);
    } catch (e) {
      if (!(e instanceof KeyError) || uid === state.me.uid) throw e;
      skipped.push(uid);
    }
  }
  return { keys, skipped };
}

// Контекст для шифрования служебных данных чата (название личного чата), отличается от контекста сообщений.
export const metaAad = chatId => chatId + '|meta';

export const messageAad = (chatId, from) => chatId + '|' + from;

export async function encryptJson(key, obj, aad) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, te.encode(JSON.stringify(obj)));
  return { iv: toB64(iv), ct: toB64(ct) };
}

export async function decryptJson(key, box, aad) {
  for (const k of rings.get(key) || [key]) {
    try {
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv), additionalData: te.encode(aad) }, k, fromB64(box.ct));
      return JSON.parse(td.decode(raw));
    } catch {}
  }
  return null;
}

export async function encryptFile(file) {
  const key = await crypto.subtle.generateKey(AES, true, ['encrypt']);
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await file.arrayBuffer());
  return {
    blob: new Blob([ct], { type: 'application/octet-stream' }),
    enc: { key: toB64(await crypto.subtle.exportKey('raw', key)), iv: toB64(iv) }
  };
}

export async function decryptFile(url, enc, type) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Файл недоступен');
  const key = await crypto.subtle.importKey('raw', fromB64(enc.key), AES, false, ['decrypt']);
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(enc.iv) }, key, await res.arrayBuffer());
  return new Blob([raw], { type: SAFE_TYPES.test(type) ? type : 'application/octet-stream' });
}

export async function safetyNumber(otherUid) {
  const theirKey = (await inspectPeer(otherUid, true)).current;
  const mine = state.myPub ? state.myPub.x + state.myPub.y : '';
  const theirs = theirKey ? theirKey.x + theirKey.y : '';
  const joined = state.me.uid < otherUid ? mine + theirs : theirs + mine;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(joined)));
  return Array.from(digest.slice(0, 15), x => x.toString(16).padStart(2, '0')).join('').match(/.{1,5}/g).join(' ');
}
