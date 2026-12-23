import { db, TS } from './firebase.js';
import { state } from './state.js';
import { COLORS, $, h, clear, avatar, avatarContent, getUser, toast, showModal, hideModal, colorFromNick, getCurrentTime, initials, safeColor, isSelf } from './util.js';
import { hasKeys, createGroupKeys, wrapGroupKeyFor, safetyNumber, chatKey, encryptJson, metaAad } from './crypto.js';
import { cachedChats, displayInfo, openChat, setTab, closeChat } from './chats.js';
import { ensureGroupKeys, rotateGroupKey } from './group-keys.js';

const cleanNick = value => value.trim().toLowerCase().replace('@', '');
const dmId = (a, b) => 'dm_' + [a, b].sort().join('_');

async function uidByNick(nick) {
  if (!/^[a-z0-9_]{3,20}$/.test(nick)) return null;
  const snap = await db.ref('nickToUid/' + nick).once('value');
  return snap.val();
}

async function findDm(uid) {
  const hit = cachedChats().find(c => c.type === 'dm' && c.participants?.[uid]);
  if (hit) return hit.id;
  const id = dmId(state.me.uid, uid);
  const own = await db.ref('userChats/' + state.me.uid + '/' + id).once('value');
  if (own.exists()) return id;
  try {
    const chat = await db.ref('chats/' + id).once('value');
    if (!chat.exists() || !chat.child('participants/' + state.me.uid).exists()) return null;
    await db.ref('userChats/' + state.me.uid + '/' + id).set(true);
    return id;
  } catch {
    return null;
  }
}

export async function sendRequest(uid) {
  if (!uid || uid === state.me.uid) {
    toast('Ошибка', 'Нельзя добавить себя', 'error');
    return false;
  }
  const existing = await findDm(uid);
  if (existing) {
    openChat(existing);
    return true;
  }
  await db.ref('friendRequests/' + uid + '/' + state.me.uid).set({
    fromUid: state.me.uid,
    fromNick: state.me.nick,
    fromName: state.me.name,
    createdAt: TS
  });
  toast('Запрос отправлен', 'Пользователь увидит его во вкладке запросов', 'success');
  return true;
}

export async function createDM() {
  const input = $('dm-nick');
  const error = $('dm-error');
  error.textContent = '';
  const nick = cleanNick(input.value);
  if (!nick) { error.textContent = 'Введите никнейм'; return; }
  if (nick === state.me.nick) { error.textContent = 'Нельзя создать чат с самим собой'; return; }
  try {
    const uid = await uidByNick(nick);
    if (!uid) { error.textContent = 'Пользователь не найден'; return; }
    if (await sendRequest(uid)) {
      input.value = '';
      hideModal('dm-modal');
    }
  } catch (e) {
    error.textContent = 'Ошибка: ' + e.message;
  }
}

export async function acceptRequest(fromUid) {
  try {
    let id = await findDm(fromUid);
    if (!id) {
      id = dmId(state.me.uid, fromUid);
      const user = await getUser(fromUid);
      await db.ref('chats/' + id).set({
        type: 'dm',
        participants: { [state.me.uid]: true, [fromUid]: true },
        color: colorFromNick(user.nick),
        createdAt: TS,
        lastAt: TS
      });
      await db.ref('userChats/' + state.me.uid + '/' + id).set(true);
      await db.ref('userChats/' + fromUid + '/' + id).set(true);
    }
    await db.ref('friendRequests/' + state.me.uid + '/' + fromUid).remove();
    toast('Запрос принят', 'Чат создан', 'success');
    setTab('chats');
    openChat(id);
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

export async function rejectRequest(fromUid) {
  await db.ref('friendRequests/' + state.me.uid + '/' + fromUid).remove();
  toast('Запрос отклонён', '', 'success');
}

export function setGroupType(type, el) {
  state.groupType = type;
  document.querySelectorAll('#group-modal .tab').forEach(t => t.classList.toggle('active', t === el));
  $('members-section').classList.toggle('hidden', type !== 'group');
  $('group-desc-field').classList.toggle('hidden', type === 'solo');
  $('group-solo-hint').classList.toggle('hidden', type !== 'solo');
  $('group-name').placeholder = type === 'solo' ? 'Например: Идеи, Работа, Пароли' : type === 'channel' ? 'Название канала' : 'Название группы';
}

function renderMembers() {
  clear($('members-list')).append(...state.members.map(m =>
    h('span', { class: 'member-chip' }, '@' + m.nick, h('span', { class: 'remove', 'data-act': 'removeMember', 'data-arg': m.uid, text: '✕' }))));
}

export function removeMember(uid) {
  state.members = state.members.filter(m => m.uid !== uid);
  renderMembers();
}

export async function addMember() {
  const input = $('member-nick');
  const error = $('group-error');
  error.textContent = '';
  const nick = cleanNick(input.value);
  if (!nick) return;
  const uid = await uidByNick(nick);
  if (!uid) { error.textContent = 'Пользователь не найден'; return; }
  if (uid === state.me.uid || state.members.some(m => m.uid === uid)) return;
  if (!(await hasKeys(uid))) { error.textContent = 'У пользователя ещё нет ключей шифрования: пусть зайдёт в аккаунт'; return; }
  state.members.push({ uid, nick });
  input.value = '';
  renderMembers();
}

// Личный чат: тип dm с единственным участником (как «Избранное»), но название тоже зашифровано.
async function createSolo(name) {
  const error = $('group-error');
  const id = db.ref('chats').push().key;
  const chat = { id, type: 'dm', solo: true };
  try {
    if (!state.privKey) throw new Error('Ключи шифрования не загружены');
    const key = await chatKey(chat);
    if (!key) throw new Error('Не удалось получить ваш ключ шифрования');
    await db.ref('chats/' + id).set({
      type: 'dm',
      solo: true,
      participants: { [state.me.uid]: true },
      nameEnc: await encryptJson(key, { name }, metaAad(id)),
      color: COLORS[Math.floor(Math.random() * COLORS.length)],
      createdAt: TS,
      lastAt: TS,
      lastMsg: '🔒 Личный чат создан',
      lastMsgTime: getCurrentTime()
    });
    await db.ref('userChats/' + state.me.uid + '/' + id).set(true);
  } catch (e) {
    error.textContent = e.message;
    return;
  }
  $('group-name').value = '';
  hideModal('group-modal');
  openChat(id);
}

export async function createGroup() {
  const error = $('group-error');
  error.textContent = '';
  const name = $('group-name').value.trim();
  if (!name) { error.textContent = 'Введите название'; return; }
  const type = state.groupType;
  if (type === 'solo') return createSolo(name);
  const uids = type === 'group' ? [state.me.uid, ...state.members.map(m => m.uid)] : [state.me.uid];
  const id = db.ref('chats').push().key;
  const data = {
    type,
    name,
    desc: $('group-desc').value.trim(),
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    members: Object.fromEntries(uids.map(uid => [uid, true])),
    ownerId: state.me.uid,
    createdAt: TS,
    lastAt: TS,
    lastMsg: type === 'channel' ? '📢 Канал создан' : '🔒 Группа создана',
    lastMsgTime: getCurrentTime()
  };
  try {
    if (type === 'group') {
      if (!state.privKey) throw new Error('Ключи шифрования не загружены');
      const made = await createGroupKeys(uids);
      data.keys = made.keys;
    }
    await db.ref('chats/' + id).set(data);
    await db.ref().update(Object.fromEntries(uids.map(uid => ['userChats/' + uid + '/' + id, true])));
  } catch (e) {
    error.textContent = e.message;
    return;
  }
  state.members = [];
  $('group-name').value = '';
  $('group-desc').value = '';
  clear($('members-list'));
  hideModal('group-modal');
  openChat(id);
}

export async function invite() {
  const chat = state.chat;
  const nick = cleanNick(prompt('Введите никнейм пользователя:') || '');
  if (!chat || !nick) return;
  try {
    const uid = await uidByNick(nick);
    if (!uid) { toast('Ошибка', 'Пользователь не найден', 'error'); return; }
    if (chat.members?.[uid]) { toast('Уже в группе', '', 'error'); return; }
    if (chat.bans?.[uid]) { toast('Пользователь забанен', 'Сначала снимите бан в списке участников', 'error'); return; }
    const updates = {
      ['chats/' + chat.id + '/members/' + uid]: true,
      ['userChats/' + uid + '/' + chat.id]: true
    };
    if (chat.keys) {
      await ensureGroupKeys(chat);
      if (!(await hasKeys(uid))) { toast('Ошибка', 'У пользователя нет ключей шифрования', 'error'); return; }
      updates['chats/' + chat.id + '/keys/' + uid] = await wrapGroupKeyFor(chat, uid);
    }
    await db.ref().update(updates);
    toast('Готово', 'Пользователь добавлен', 'success');
    hideModal('info-modal');
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

export async function leaveGroup() {
  const chat = state.chat;
  if (!chat || !confirm('Вы уверены, что хотите покинуть группу?')) return;
  await db.ref('chats/' + chat.id + '/members/' + state.me.uid).remove();
  await db.ref('userChats/' + state.me.uid + '/' + chat.id).remove();
  hideModal('info-modal');
  closeChat();
}

export function askDeleteChat() {
  if (state.chat?.type !== 'dm' || state.chat.saved || state.chat.solo) return;
  hideModal('info-modal');
  showModal('delete-modal');
}

export async function deleteChatSelf() {
  const chat = state.chat;
  if (chat?.type !== 'dm' || chat.saved || chat.solo) return;
  hideModal('delete-modal');
  closeChat();
  try {
    await db.ref().update({
      ['chats/' + chat.id + '/cleared/' + state.me.uid]: TS,
      ['chats/' + chat.id + '/unread/' + state.me.uid]: 0,
      ['userChats/' + state.me.uid + '/' + chat.id]: null
    });
    toast('Чат удалён', 'Он исчез только у вас', 'success');
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

export async function deleteChatBoth() {
  const chat = state.chat;
  if (chat?.type !== 'dm' || chat.saved || chat.solo) return;
  const other = Object.keys(chat.participants || {}).find(uid => uid !== state.me.uid);
  hideModal('delete-modal');
  closeChat();
  try {
    const update = {
      ['messages/' + chat.id]: null,
      ['chats/' + chat.id]: null,
      ['userChats/' + state.me.uid + '/' + chat.id]: null
    };
    if (other) update['userChats/' + other + '/' + chat.id] = null;
    await db.ref().update(update);
    toast('Чат удалён', 'Переписка стёрта у обоих', 'success');
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

const isOwner = chat => !!chat && chat.type !== 'dm' && !chat.saved && chat.ownerId === state.me.uid;
const isSolo = chat => !!chat?.solo && !!chat.participants?.[state.me.uid];
const canManage = chat => isOwner(chat) || isSolo(chat);

// ---------- Управление участниками (только владелец) ----------

async function dropMember(uid, ban) {
  const chat = state.chat;
  if (!isOwner(chat) || uid === state.me.uid || !chat.members?.[uid]) return;
  const user = await getUser(uid);
  const verb = ban ? 'забанить' : 'удалить из ' + (chat.type === 'channel' ? 'канала' : 'группы');
  const tail = ban ? ' Он не сможет вернуться, пока вы его не разбаните.' : ' Вернуться он сможет только по новому приглашению.';
  if (!confirm('Вы уверены, что хотите ' + verb + ' @' + user.nick + '?' + tail)) return;
  const base = 'chats/' + chat.id;
  const update = {
    [base + '/members/' + uid]: null,
    [base + '/unread/' + uid]: null,
    ['userChats/' + uid + '/' + chat.id]: null
  };
  if (ban) update[base + '/bans/' + uid] = true;
  try {
    await db.ref().update(update);
    delete chat.members[uid];
    if (ban) chat.bans = { ...chat.bans, [uid]: true };
    toast(ban ? 'Участник забанен' : 'Участник удалён', '@' + user.nick, 'success');
    // Отдельной записью: если ключ сменить не удастся, это повторится перед следующей отправкой.
    if (chat.keys) {
      try {
        const skipped = await rotateGroupKey(chat);
        if (skipped.length) toast('Ключ группы', 'Части участников новый ключ не выдан: проверьте предупреждения в чате', 'error');
      } catch (e) {
        toast('Ключ группы не обновлён', e.message, 'error');
      }
    }
    showChatInfo();
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

export const kickMember = uid => dropMember(uid, false);
export const banMember = uid => dropMember(uid, true);

export async function unbanMember(uid) {
  const chat = state.chat;
  if (!isOwner(chat) || !chat.bans?.[uid]) return;
  try {
    await db.ref('chats/' + chat.id + '/bans/' + uid).remove();
    delete chat.bans[uid];
    const user = await getUser(uid);
    toast('Бан снят', '@' + user.nick, 'success');
    showChatInfo();
  } catch (e) {
    toast('Ошибка', e.message, 'error');
  }
}

// ---------- Название, описание, цвет аватарки ----------

let editColor = COLORS[0];
const PALETTE = [...COLORS, '#e84393', '#00cec9', '#e17055', '#636e72'];

function paintPreview() {
  const preview = $('edit-chat-preview');
  const name = $('edit-chat-name').value.trim() || '?';
  preview.style.background = editColor;
  preview.textContent = initials(name);
  document.querySelectorAll('#edit-chat-colors .color-option').forEach(el => el.classList.toggle('active', el.dataset.arg === editColor));
  const custom = document.querySelector('#edit-chat-colors .color-custom');
  if (custom) {
    custom.classList.toggle('active', !PALETTE.includes(editColor));
    custom.value = editColor;
  }
}

function pickColor(color) {
  editColor = safeColor(color, editColor);
  paintPreview();
}

export async function editChat() {
  const chat = state.chat;
  if (!canManage(chat)) return;
  const solo = isSolo(chat);
  $('edit-chat-title').textContent = solo ? 'Настройки личного чата' : chat.type === 'channel' ? 'Настройки канала' : 'Настройки группы';
  $('edit-chat-name').value = solo ? (await displayInfo(chat)).name : chat.name || '';
  $('edit-chat-desc').value = chat.desc || '';
  $('edit-chat-desc-field').classList.toggle('hidden', solo);
  $('edit-chat-error').textContent = '';
  editColor = safeColor(chat.color, COLORS[0]).toLowerCase();
  const grid = clear($('edit-chat-colors'));
  for (const color of PALETTE) grid.append(h('div', { class: 'color-option', style: { background: color }, 'data-arg': color, onclick: () => pickColor(color) }));
  grid.append(h('input', { type: 'color', class: 'color-custom', title: 'Свой цвет', value: editColor, oninput: e => pickColor(e.target.value) }));
  $('edit-chat-name').oninput = paintPreview;
  paintPreview();
  hideModal('info-modal');
  showModal('edit-chat-modal');
}

export async function saveChatEdit() {
  const chat = state.chat;
  if (!canManage(chat)) return;
  const error = $('edit-chat-error');
  const name = $('edit-chat-name').value.trim();
  if (!name) { error.textContent = 'Введите название'; return; }
  const data = isSolo(chat) ? { color: safeColor(editColor) } : { name, desc: $('edit-chat-desc').value.trim(), color: safeColor(editColor) };
  try {
    if (isSolo(chat)) {
      const key = await chatKey(chat);
      if (!key) throw new Error('Нет ключа шифрования');
      data.nameEnc = await encryptJson(key, { name }, metaAad(chat.id));
    }
    await db.ref('chats/' + chat.id).update(data);
    Object.assign(chat, data);
    hideModal('edit-chat-modal');
    toast('Сохранено', '', 'success');
    showChatInfo();
  } catch (e) {
    error.textContent = e.message;
  }
}

// ---------- Удаление группы или канала ----------

export async function deleteGroup() {
  const chat = state.chat;
  if (!canManage(chat)) return;
  if (isSolo(chat)) {
    $('delete-group-title').textContent = 'Удалить личный чат';
    $('delete-group-text').textContent = '«' + (await displayInfo(chat)).name + '» и все его сообщения будут стёрты без возможности восстановления.';
    hideModal('info-modal');
    showModal('delete-group-modal');
    return;
  }
  const channel = chat.type === 'channel';
  $('delete-group-title').textContent = channel ? 'Удалить канал' : 'Удалить группу';
  $('delete-group-text').textContent = '«' + (chat.name || 'Без названия') + '» будет удалён у всех участников вместе со всеми сообщениями. Это нельзя отменить.';
  hideModal('info-modal');
  showModal('delete-group-modal');
}

export async function confirmDeleteGroup() {
  const chat = state.chat;
  if (!canManage(chat)) return;
  if (isSolo(chat)) {
    hideModal('delete-group-modal');
    closeChat();
    try {
      await db.ref().update({
        ['messages/' + chat.id]: null,
        ['chats/' + chat.id]: null,
        ['userChats/' + state.me.uid + '/' + chat.id]: null
      });
      toast('Личный чат удалён', '', 'success');
    } catch (e) {
      toast('Не удалось удалить', e.message, 'error');
    }
    return;
  }
  const what = chat.type === 'channel' ? 'Канал удалён' : 'Группа удалена';
  const update = { ['chats/' + chat.id]: null, ['messages/' + chat.id]: null, ['votes/' + chat.id]: null, ['activities/' + chat.id]: null };
  for (const uid of Object.keys(chat.members || {})) update['userChats/' + uid + '/' + chat.id] = null;
  hideModal('delete-group-modal');
  closeChat();
  try {
    await db.ref().update(update);
    toast(what, 'Всё содержимое стёрто у всех участников', 'success');
  } catch (e) {
    toast('Не удалось удалить', e.message, 'error');
  }
}

const channelLink = id => location.origin + location.pathname + '?channel=' + id;

export function copyChannelLink() {
  if (state.chat?.type !== 'channel') return;
  navigator.clipboard.writeText(channelLink(state.chat.id)).then(() => toast('Ссылка скопирована', '', 'success'), () => {});
}

export async function joinChannel(id) {
  if (!id || !state.me) return;
  try {
    const snap = await db.ref('chats/' + id).once('value');
    if (!snap.exists() || snap.val().type !== 'channel') {
      toast('Канал не найден', '', 'error');
      return;
    }
    if (snap.val().bans?.[state.me.uid]) {
      toast('Доступ закрыт', 'Владелец заблокировал вас в этом канале', 'error');
      return;
    }
    await db.ref().update({
      ['chats/' + id + '/members/' + state.me.uid]: true,
      ['userChats/' + state.me.uid + '/' + id]: true
    });
    toast('Вы подписались на канал', '', 'success');
    openChat(id);
  } catch {
    toast('Канал не найден', '', 'error');
  }
}

const head = (info, cls, nick, desc) => h('div', { class: 'info-head' },
  h('div', { class: 'avatar large ' + cls, style: { background: info.color } }, avatarContent(info)),
  h('div', { class: 'info-name', text: info.name }),
  nick ? h('div', { class: 'info-nick', text: nick }) : null,
  desc ? h('div', { class: 'info-sub', text: desc }) : null);

async function memberRow(uid, chat, banned = false) {
  const user = await getUser(uid);
  const iAmOwner = isOwner(chat);
  let tail = null;
  if (uid === state.me.uid) {
    tail = h('span', { class: 'tail', text: iAmOwner ? 'Вы (владелец)' : 'Вы' });
  } else if (banned) {
    tail = h('div', { class: 'member-actions' },
      h('button', { class: 'btn btn-secondary', 'data-act': 'unbanMember', 'data-arg': uid, text: 'Разбанить' }));
  } else if (iAmOwner) {
    tail = h('div', { class: 'member-actions' },
      chat.type === 'channel' ? h('button', { class: 'btn btn-secondary', text: '＋', title: 'В друзья', onclick: () => sendRequest(uid) }) : null,
      h('button', { class: 'btn btn-secondary', 'data-act': 'kickMember', 'data-arg': uid, text: 'Удалить' }),
      h('button', { class: 'btn btn-danger', 'data-act': 'banMember', 'data-arg': uid, text: 'Бан' }));
  } else if (uid === chat.ownerId) {
    tail = h('span', { class: 'tail muted', text: 'владелец' });
  }
  return h('div', { class: 'member-row' }, avatar(user, 'avatar small'),
    h('div', {}, h('div', { class: 'who', text: user.name }), h('div', { class: 'nick', text: '@' + user.nick })), tail);
}

export async function showChatInfo() {
  const chat = state.chat;
  if (!chat) return;
  const info = await displayInfo(chat);
  const box = clear($('info-content'));
  if (chat.saved) {
    box.append(head(info, '', '', 'Заметки, файлы и ссылки, которые видите только вы'));
    box.append(h('div', { class: 'divider' }), h('div', { class: 'section-title', text: 'Шифрование' }),
      h('div', { class: 'info-sub', text: state.encrypted ? 'Содержимое шифруется вашим ключом: прочитать его можете только вы.' : 'Ключи не загружены.' }));
  } else if (chat.solo) {
    box.append(head(info, '', '', 'Личный чат: сообщения видите только вы'));
    box.append(h('button', { class: 'btn btn-secondary mb16', 'data-act': 'editChat', text: '✎ Название и цвет' }));
    box.append(h('div', { class: 'divider' }), h('div', { class: 'section-title', text: 'Шифрование' }),
      h('div', { class: 'info-sub', text: state.encrypted
        ? 'Сообщения, вложения и название шифруются вашим личным ключом (AES-256) прямо на устройстве. На сервере хранится только шифртекст.'
        : 'Ключи не загружены: чат пока недоступен.' }));
    box.append(h('div', { class: 'divider' }),
      h('button', { class: 'btn btn-danger', 'data-act': 'deleteGroup', text: 'Удалить чат' }));
  } else if (chat.type === 'dm') {
    box.append(head(info, '', '@' + (info.user?.nick || ''), info.user?.status || ''));
    box.append(h('div', { class: 'divider' }), h('div', { class: 'section-title', text: 'Шифрование' }));
    if (state.encrypted) {
      box.append(h('div', { class: 'info-sub', text: 'Сверьте номер с собеседником по другому каналу:' }),
        h('div', { class: 'info-link', text: await safetyNumber(info.uid) }));
    } else {
      box.append(h('div', { class: 'info-sub', text: 'Отправка остановлена: проверьте предупреждение в чате.' }),
        h('div', { class: 'info-link', text: await safetyNumber(info.uid) }));
    }
    box.append(h('div', { class: 'divider' }),
      h('button', { class: 'btn btn-danger', 'data-act': 'deleteChat', text: 'Удалить чат' }));
  } else {
    const members = Object.keys(chat.members || {});
    const banned = Object.keys(chat.bans || {});
    const owner = isOwner(chat);
    const noun = chat.type === 'channel' ? 'канал' : 'группу';
    box.append(head(info, chat.type, '', chat.desc || ''));
    if (owner) box.append(h('button', { class: 'btn btn-secondary mb16', 'data-act': 'editChat', text: '✎ Название, описание и цвет' }));
    if (chat.type === 'channel') {
      box.append(h('div', { class: 'divider' }), h('div', { class: 'section-title', text: 'КАНАЛ' }));
      if (owner) {
        box.append(
          h('div', { class: 'info-sub', text: 'Поделитесь ссылкой, чтобы другие могли подписаться:' }),
          h('div', { class: 'info-link', text: channelLink(chat.id) }),
          h('button', { class: 'btn btn-secondary mb16', 'data-act': 'copyChannelLink', text: 'Скопировать ссылку' }));
      }
      box.append(h('div', { class: 'info-sub', text: '📢 Подписчиков: ' + members.length }));
      if (owner) {
        box.append(h('div', { class: 'section-title', text: 'ПОДПИСЧИКИ (' + members.length + ')' }));
        box.append(...await Promise.all(members.map(uid => memberRow(uid, chat))));
      }
    } else {
      box.append(h('div', { class: 'divider' }), h('div', { class: 'section-title', text: 'УЧАСТНИКИ (' + members.length + ')' }));
      box.append(...await Promise.all(members.map(uid => memberRow(uid, chat))));
    }
    if (owner && banned.length) {
      box.append(h('div', { class: 'section-title', text: 'ЗАБАНЕННЫЕ (' + banned.length + ')' }));
      box.append(...await Promise.all(banned.map(uid => memberRow(uid, chat, true))));
    }
    box.append(h('div', { class: 'divider' }));
    if (chat.type === 'group') box.append(h('button', { class: 'btn btn-secondary mb16', 'data-act': 'invite', text: '＋ Добавить участника' }));
    if (owner) box.append(h('button', { class: 'btn btn-danger', 'data-act': 'deleteGroup', text: 'Удалить ' + noun }));
    else if (chat.type === 'group') box.append(h('button', { class: 'btn btn-danger', 'data-act': 'leaveGroup', text: 'Покинуть группу' }));
  }
  showModal('info-modal');
}
