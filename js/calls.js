import { db, TS } from './firebase.js';
import { state } from './state.js';
import { ICE_SERVERS, LIMITS } from './config.js';
import { $, toast, getUser, initials, userColor, avatarContent } from './util.js';
import { otherUid } from './messages.js';
import { sendKey, encryptJson, decryptJson } from './crypto.js';
import {
  prefs, onPrefsChange, iceConfig, candidateAllowed, micConstraints, createAudioEngine, tuneOpusSdp,
  tuneAudioSender, applyCodecPreferences, screenConstraints, applyContentHint, tuneVideoSender, readVideoStats
} from './call-quality.js';

let incomingRef = null;
let incomingHandlers = null;

const callRef = call => db.ref('calls/' + call.calleeId + '/' + call.id);
const otherRole = call => (call.role === 'caller' ? 'callee' : 'caller');

// SDP (а в нём отпечаток DTLS-ключа) и ICE-кандидаты шифруются ключом чата: тот, кто управляет
// базой, не может их ни подменить, ни прочитать. Незашифрованное не принимается.
const SEALED = 'enc1:';
const callAad = (id, callerId, calleeId, part) => ['call', id, callerId, calleeId, part].join('|');
const aadFor = (call, part) => callAad(call.id, call.callerId, call.calleeId, part);
const seal = async (key, text, aad) => SEALED + JSON.stringify(await encryptJson(key, { t: text }, aad));
async function unseal(key, value, aad) {
  if (typeof value !== 'string' || !value.startsWith(SEALED)) return null;
  try {
    return (await decryptJson(key, JSON.parse(value.slice(SEALED.length)), aad))?.t ?? null;
  } catch {
    return null;
  }
}

function newCall(fields) {
  return {
    ...fields,
    pc: null,
    local: null,
    screen: null,
    camTrack: null,
    remote: new MediaStream(),
    iceQueue: [],
    listeners: [],
    timers: {},
    accepted: false,
    muted: false,
    cam: false,
    screenOn: false,
    peerVideo: false,
    minimized: false,
    meter: null,
    ended: false
  };
}

function listen(call, ref, event, fn) {
  ref.on(event, fn);
  call.listeners.push({ ref, event, fn });
}

async function openMedia(type) {
  const audio = micConstraints(prefs.denoise);
  const attempts = type === 'video'
    ? [{ audio, video: true }, { audio }, { audio: true }]
    : [{ audio }, { audio: true }];
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      console.warn('getUserMedia', e.name);
    }
  }
  return null;
}

function videoSender(call) {
  return call.pc.getTransceivers().find(t => t.receiver.track.kind === 'video')?.sender || null;
}

function audioSender(call) {
  return call.pc.getTransceivers().find(t => t.receiver.track.kind === 'audio')?.sender || null;
}

function syncLayout() {
  const call = state.call;
  if (!call) return;
  $('call-videos').classList.toggle('hidden', !(call.cam || call.screenOn || call.peerVideo));
  $('remote-video').classList.toggle('hidden', !call.peerVideo);
  $('remote-placeholder').classList.toggle('hidden', call.peerVideo);
  if (call.peerVideo) $('remote-video').play().catch(() => {});
  // Видео, раскрытое на весь экран, пропало (собеседник остановил показ): выходим из режима.
  if (document.querySelector('#call-overlay .video-box.max video.hidden')) exitVideoMax();
  syncDock();
}

function syncLocalPreview() {
  const call = state.call;
  if (!call) return;
  const track = call.screenOn ? call.screen?.getVideoTracks()[0] : call.cam ? call.camTrack : null;
  const video = $('local-video');
  video.srcObject = track ? new MediaStream([track]) : null;
  video.classList.toggle('hidden', !track);
  $('local-placeholder').classList.toggle('hidden', !!track);
  syncLayout();
}

function publishVideoState(call) {
  callRef(call).child('video_' + call.role).set(call.cam || call.screenOn).catch(() => {});
}

function setStatus(full, short = full) {
  $('call-status').textContent = full;
  $('dock-status').textContent = short;
}

/* ---------- свёрнутый звонок: плавающая плашка ---------- */
const DOCK_KEY = 'low:dockCorner';
const CORNERS = ['tl', 'tr', 'bl', 'br'];
let dockCorner = (() => {
  try { const c = localStorage.getItem(DOCK_KEY); return CORNERS.includes(c) ? c : 'bl'; } catch { return 'bl'; }
})();

function dockMargins() {
  const mobile = window.innerWidth <= 768;
  return { side: 16, top: mobile ? 64 : 72, bottom: mobile ? 84 : 88 };
}

function cornerPos(corner, dock) {
  const m = dockMargins();
  const w = dock.offsetWidth, h = dock.offsetHeight;
  return {
    left: corner[1] === 'l' ? m.side : Math.max(m.side, window.innerWidth - w - m.side),
    top: corner[0] === 't' ? m.top : Math.max(m.top, window.innerHeight - h - m.bottom)
  };
}

function placeDock(animate = false) {
  const dock = $('call-dock');
  if (dock.classList.contains('hidden') || dock.classList.contains('dragging')) return;
  dock.classList.toggle('snap', animate);
  const pos = cornerPos(dockCorner, dock);
  dock.style.left = pos.left + 'px';
  dock.style.top = pos.top + 'px';
}

function initDockDrag() {
  const dock = $('call-dock');
  const handle = $('dock-drag');
  let drag = null;
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const rect = dock.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    handle.setPointerCapture(e.pointerId);
    dock.classList.remove('snap');
    dock.classList.add('dragging');
    e.preventDefault();
  });
  handle.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = Math.min(Math.max(0, e.clientX - drag.dx), window.innerWidth - dock.offsetWidth);
    const y = Math.min(Math.max(0, e.clientY - drag.dy), window.innerHeight - dock.offsetHeight);
    dock.style.left = x + 'px';
    dock.style.top = y + 'px';
  });
  const finish = e => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    dock.classList.remove('dragging');
    const rect = dock.getBoundingClientRect();
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    dockCorner = (cy < window.innerHeight / 2 ? 't' : 'b') + (cx < window.innerWidth / 2 ? 'l' : 'r');
    try { localStorage.setItem(DOCK_KEY, dockCorner); } catch {}
    placeDock(true);
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
}
initDockDrag();
window.addEventListener('resize', () => placeDock(false));

function fillDockAvatar(el, user) {
  el.style.background = userColor(user);
  el.replaceChildren(user.img ? avatarContent(user) : initials(user.name));
}

// Единое место, где кнопки обоих окон (полного и плашки) узнают состояние звонка.
function syncControls() {
  const call = state.call;
  if (!call) return;
  const mic = call.muted ? '🔇' : '🎤';
  for (const id of ['mute-button', 'dock-mute']) {
    $(id).textContent = mic;
    $(id).classList.toggle('danger', call.muted);
  }
  const cam = call.cam && !call.screenOn;
  $('camera-button').classList.toggle('on', cam);
  $('dock-camera').classList.toggle('on', cam);
  $('screen-button').classList.toggle('on', call.screenOn);
  $('dock-screen').classList.toggle('on', call.screenOn);
}

function syncDock() {
  const call = state.call;
  if (!call) return;
  const showVideo = call.minimized && call.peerVideo;
  $('dock-video-box').classList.toggle('hidden', !showVideo);
  if (showVideo) {
    const v = $('dock-video');
    if (v.srcObject !== call.remote) v.srcObject = call.remote;
    v.play().catch(() => {});
  }
  placeDock(true);
}

/* ---------- Видео на весь экран ---------- */
let idleTimer = null;

function wakeControls() {
  const overlay = $('call-overlay');
  overlay.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => overlay.classList.add('idle'), 3000);
}

// Возвращает true, если режим был включён (чтобы Esc сначала выходил из него, а не сворачивал звонок).
export function exitVideoMax() {
  const overlay = $('call-overlay');
  if (!overlay.classList.contains('maxed')) return false;
  overlay.classList.remove('maxed', 'idle');
  overlay.querySelectorAll('.video-box.max').forEach(b => b.classList.remove('max'));
  overlay.removeEventListener('pointermove', wakeControls);
  clearTimeout(idleTimer);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  return true;
}

export function toggleVideoFullscreen(_arg, el) {
  if (!state.call || state.call.minimized) return;
  if (exitVideoMax()) return;
  const box = el.closest('.video-box');
  const overlay = $('call-overlay');
  box.classList.add('max');
  overlay.classList.add('maxed');
  overlay.addEventListener('pointermove', wakeControls);
  wakeControls();
  // Настоящий полноэкранный режим; если браузер не умеет (iOS), остаётся «во весь экран страницы».
  overlay.requestFullscreen?.().catch(() => {});
}

document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) exitVideoMax(); });
document.querySelectorAll('#call-videos .video-box').forEach(box =>
  box.addEventListener('dblclick', e => {
    if (e.target.closest('.video-fs') || box.querySelector('video.hidden')) return;
    toggleVideoFullscreen(null, box);
  }));

export function minimizeCall() {
  const call = state.call;
  if (!call || call.minimized) return;
  exitVideoMax();
  call.minimized = true;
  $('call-overlay').classList.add('hidden');
  $('call-dock').classList.remove('hidden');
  $('remote-audio').play().catch(() => {});
  syncControls();
  syncDock();
  placeDock(false);
}

export function expandCall() {
  const call = state.call;
  if (!call || !call.minimized) return;
  call.minimized = false;
  $('call-dock').classList.add('hidden');
  $('dock-video').srcObject = null;
  $('dock-video-box').classList.add('hidden');
  $('call-overlay').classList.remove('hidden');
  $('remote-audio').play().catch(() => {});
  syncLayout();
  syncControls();
}

/* Индикатор «говорит»: зелёное кольцо у аватарки, как в Discord. */
function startMeters(call) {
  if (call.meter) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  let ctx;
  try { ctx = new AC(); } catch { return; }
  const mk = (stream, el, muted) => ({ stream, el, muted, analyser: null, buf: null, until: 0 });
  const meters = [
    mk(call.remote, $('dock-peer'), () => false),
    mk(call.local, $('dock-me'), () => call.muted)
  ];
  const timer = setInterval(() => {
    if (!call.minimized) {
      meters.forEach(m => m.el.classList.remove('speaking'));
      return;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = Date.now();
    for (const m of meters) {
      if (!m.analyser && m.stream && m.stream.getAudioTracks().length) {
        try {
          m.analyser = ctx.createAnalyser();
          m.analyser.fftSize = 512;
          m.buf = new Uint8Array(m.analyser.fftSize);
          ctx.createMediaStreamSource(m.stream).connect(m.analyser);
        } catch { m.analyser = null; continue; }
      }
      if (!m.analyser) continue;
      let loud = false;
      if (!m.muted()) {
        m.analyser.getByteTimeDomainData(m.buf);
        let peak = 0;
        for (let i = 0; i < m.buf.length; i++) peak = Math.max(peak, Math.abs(m.buf[i] - 128));
        loud = peak > 6;
      }
      if (loud) m.until = now + 350;
      m.el.classList.toggle('speaking', now < m.until);
    }
  }, 120);
  call.meter = { ctx, timer };
}

function stopMeters(call) {
  if (!call.meter) return;
  clearInterval(call.meter.timer);
  call.meter.ctx.close().catch(() => {});
  call.meter = null;
  $('dock-peer').classList.remove('speaking');
  $('dock-me').classList.remove('speaking');
}

function startTimer(call) {
  if (call.timers.tick) return;
  clearTimeout(call.timers.ring);
  call.accepted = true;
  let seconds = 0;
  call.timers.tick = setInterval(() => {
    seconds++;
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
    const ss = String(seconds % 60).padStart(2, '0');
    setStatus((call.type === 'video' ? 'ВИДЕО' : 'ЗВОНОК') + ' • ' + mm + ':' + ss, mm + ':' + ss);
  }, 1000);
  startMeters(call);
}

function createPeer(call) {
  const pc = new RTCPeerConnection(iceConfig(ICE_SERVERS));
  pc.ontrack = e => call.remote.addTrack(e.track);
  pc.onconnectionstatechange = () => {
    if (state.call !== call) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(call.timers.drop);
      startTimer(call);
    } else if (s === 'failed') {
      toast('Звонок', prefs.udpOnly ? 'Нет соединения. Отключите «Строго UDP» в настройках звонков' : 'Нет соединения', 'error');
      endCall();
    } else if (s === 'disconnected') {
      call.timers.drop = setTimeout(() => {
        if (state.call === call && pc.connectionState === 'disconnected') endCall();
      }, 8000);
    }
  };
  call.pc = pc;
  return pc;
}

// Микрофон идёт через микшер (RNNoise + системный звук), наружу уходит один готовый аудиотрек.
async function attachLocal(call, stream) {
  call.rawMic = stream;
  call.camTrack = stream.getVideoTracks()[0] || null;
  call.cam = !!call.camTrack;
  call.audio = await createAudioEngine(stream, { denoise: prefs.denoise, level: prefs.denoiseLevel });
  const micTrack = stream.getAudioTracks()[0];
  if (!call.audio) {
    // Web Audio недоступен: шлём микрофон напрямую, шумоподавление оставляем браузеру.
    if (prefs.denoise) micTrack?.applyConstraints({ noiseSuppression: true }).catch(() => {});
  } else if (prefs.denoise && !call.audio.denoise) {
    micTrack?.applyConstraints({ noiseSuppression: true }).catch(() => {}); // RNNoise не загрузился
    toast('Звонок', 'RNNoise недоступен, включено шумоподавление браузера');
  }
  const tracks = [call.audio?.track || micTrack, ...(call.camTrack ? [call.camTrack] : [])];
  call.local = new MediaStream(tracks);
  tracks.forEach(t => call.pc.addTrack(t, call.local));
  tuneAudioSender(audioSender(call), false);
  syncControls();
}

async function pushIce(call, candidate) {
  if (!candidateAllowed(candidate)) return;
  const sealed = await seal(call.key, candidate.candidate, aadFor(call, 'ice_' + call.role));
  if (!call.ended) callRef(call).child('ice_' + call.role).push({ ...candidate, candidate: sealed }).catch(() => {});
}

async function addIce(call, raw) {
  const text = await unseal(call.key, raw?.candidate, aadFor(call, 'ice_' + otherRole(call)));
  if (text === null || call.ended) return;
  const candidate = { ...raw, candidate: text };
  if (!candidateAllowed(candidate)) return;
  if (call.pc.remoteDescription) call.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.warn);
  else call.iceQueue.push(candidate);
}

function flushIce(call) {
  while (call.iceQueue.length) call.pc.addIceCandidate(new RTCIceCandidate(call.iceQueue.shift())).catch(console.warn);
}

function showCallUI(call, user) {
  $('call-title').textContent = user.name;
  const wait = call.role === 'caller' ? 'ВЫЗОВ...' : 'СОЕДИНЕНИЕ...';
  setStatus(wait);
  $('dock-name').textContent = user.name;
  fillDockAvatar($('dock-peer'), user);
  fillDockAvatar($('dock-me'), state.me);
  $('call-dock').classList.add('hidden');
  $('remote-label').textContent = user.name;
  const rp = $('remote-placeholder');
  rp.style.background = userColor(user);
  rp.textContent = initials(user.name);
  const lp = $('local-placeholder');
  lp.style.background = userColor(state.me);
  lp.textContent = initials(state.me.name);
  $('remote-audio').srcObject = call.remote;
  $('remote-video').srcObject = call.remote;
  $('call-overlay').classList.remove('hidden');
  $('call-overlay').addEventListener('click', () => $('remote-audio').play().catch(() => {}), { once: true });
  syncLocalPreview();
  syncControls();
}

function watchCommon(call) {
  listen(call, callRef(call).child('video_' + otherRole(call)), 'value', snap => {
    call.peerVideo = !!snap.val();
    syncLayout();
  });
}

export async function startCall(type) {
  const chat = state.chat;
  if (!chat || chat.type !== 'dm' || state.incoming) return;
  if (state.call) {
    toast('Звонок', 'Сначала завершите текущий звонок');
    return;
  }
  const calleeId = otherUid(chat);
  if (!calleeId) return;
  let key;
  try {
    key = await sendKey(chat);
  } catch (e) {
    toast('Звонок', e.message, 'error');
    return;
  }
  if (state.call || state.incoming) return;
  const call = newCall({ id: db.ref('calls/' + calleeId).push().key, calleeId, callerId: state.me.uid, role: 'caller', type, key });
  state.call = call;
  showCallUI(call, await getUser(calleeId));
  const stream = await openMedia(type);
  if (state.call !== call) { stream?.getTracks().forEach(t => t.stop()); return; }
  if (!stream) {
    toast('Звонок', 'Нет доступа к микрофону', 'error');
    endCall();
    return;
  }
  const pc = createPeer(call);
  await attachLocal(call, stream);
  if (state.call !== call) { call.audio?.destroy(); stream.getTracks().forEach(t => t.stop()); return; }
  if (!call.camTrack) pc.addTransceiver('video', { direction: 'sendrecv' });
  const pending = [];
  let published = false;
  pc.onicecandidate = e => {
    if (!e.candidate) return;
    if (published) pushIce(call, e.candidate.toJSON());
    else pending.push(e.candidate.toJSON());
  };
  syncLocalPreview();
  try {
    await applyCodecPreferences(pc);
    const offer = await pc.createOffer();
    const sdp = tuneOpusSdp(offer.sdp);
    await pc.setLocalDescription({ type: offer.type, sdp });
    await callRef(call).set({
      type,
      callerId: state.me.uid,
      callerName: state.me.name,
      status: 'pending',
      offer: { sdp: await seal(call.key, sdp, aadFor(call, 'offer')), type: offer.type },
      createdAt: TS
    });
  } catch (e) {
    toast('Звонок', 'Не удалось начать звонок', 'error');
    endCall();
    return;
  }
  if (state.call !== call) return;
  published = true;
  pending.forEach(c => pushIce(call, c));
  publishVideoState(call);
  call.timers.ring = setTimeout(() => {
    if (state.call === call && !call.accepted) {
      toast('Звонок', 'Нет ответа');
      endCall();
    }
  }, LIMITS.ringSeconds * 1000);
  listen(call, callRef(call).child('status'), 'value', snap => {
    const s = snap.val();
    if (state.call !== call) return;
    if (s === 'rejected') {
      toast('Звонок', 'Отклонён');
      endCall();
    } else if (s === null || s === 'ended') {
      toast('Звонок', call.accepted ? 'Завершён' : 'Отменён');
      endCall();
    }
  });
  listen(call, callRef(call).child('answer'), 'value', async snap => {
    if (!snap.exists() || pc.signalingState !== 'have-local-offer') return;
    const answer = snap.val();
    const sdp = await unseal(call.key, answer.sdp, aadFor(call, 'answer'));
    if (state.call !== call || pc.signalingState !== 'have-local-offer') return;
    if (sdp === null) {
      toast('Звонок', 'Ответ не прошёл проверку подлинности, звонок прерван', 'error');
      endCall();
      return;
    }
    await pc.setRemoteDescription(new RTCSessionDescription({ type: answer.type, sdp }));
    flushIce(call);
  });
  listen(call, callRef(call).child('ice_callee'), 'child_added', snap => addIce(call, snap.val()));
  watchCommon(call);
}

export async function acceptCall() {
  const incoming = state.incoming;
  if (!incoming || state.call) return;
  clearTimeout(incoming.timeout);
  state.incoming = null;
  $('incoming-call').classList.add('hidden');
  const call = newCall({ id: incoming.id, calleeId: state.me.uid, callerId: incoming.callerId, role: 'callee', type: incoming.type, key: incoming.key });
  state.call = call;
  showCallUI(call, await getUser(incoming.callerId));
  const stream = await openMedia(incoming.type);
  if (state.call !== call) { stream?.getTracks().forEach(t => t.stop()); return; }
  if (!stream) {
    toast('Звонок', 'Нет доступа к микрофону', 'error');
    endCall();
    return;
  }
  const pc = createPeer(call);
  await attachLocal(call, stream);
  if (state.call !== call) { call.audio?.destroy(); stream.getTracks().forEach(t => t.stop()); return; }
  pc.onicecandidate = e => { if (e.candidate) pushIce(call, e.candidate.toJSON()); };
  listen(call, callRef(call).child('ice_caller'), 'child_added', snap => addIce(call, snap.val()));
  watchCommon(call);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription(incoming.offer));
    flushIce(call);
    pc.getTransceivers().forEach(t => {
      if (t.receiver.track.kind === 'video' && t.direction === 'recvonly') t.direction = 'sendrecv';
    });
    await applyCodecPreferences(pc);
    const answer = await pc.createAnswer();
    const sdp = tuneOpusSdp(answer.sdp);
    await pc.setLocalDescription({ type: answer.type, sdp });
    await callRef(call).child('answer').set({ sdp: await seal(call.key, sdp, aadFor(call, 'answer')), type: answer.type });
    await callRef(call).child('status').set('active');
  } catch (e) {
    toast('Звонок', 'Не удалось принять звонок', 'error');
    endCall();
    return;
  }
  publishVideoState(call);
  syncLocalPreview();
  listen(call, callRef(call).child('status'), 'value', snap => {
    const s = snap.val();
    if (state.call !== call || (s !== null && s !== 'ended')) return;
    toast('Звонок', 'Завершён');
    endCall();
  });
}

export function rejectCall() {
  const incoming = state.incoming;
  if (!incoming) return;
  clearTimeout(incoming.timeout);
  state.incoming = null;
  $('incoming-call').classList.add('hidden');
  const ref = db.ref('calls/' + state.me.uid + '/' + incoming.id);
  ref.child('status').set('rejected').then(() => setTimeout(() => ref.remove().catch(() => {}), 3000)).catch(() => {});
}

export function endCall() {
  const call = state.call;
  if (!call || call.ended) return;
  call.ended = true;
  state.call = null;
  exitVideoMax();
  Object.values(call.timers).forEach(t => { clearTimeout(t); clearInterval(t); });
  call.listeners.forEach(({ ref, event, fn }) => ref.off(event, fn));
  callRef(call).remove().catch(() => {});
  call.audio?.destroy();
  call.rawMic?.getTracks().forEach(t => t.stop());
  call.local?.getTracks().forEach(t => t.stop());
  call.screen?.getTracks().forEach(t => t.stop());
  call.camTrack?.stop();
  call.pc?.close();
  stopMeters(call);
  for (const id of ['remote-audio', 'remote-video', 'local-video', 'dock-video']) $(id).srcObject = null;
  $('call-dock').classList.add('hidden');
  $('dock-video-box').classList.add('hidden');
  $('remote-video').classList.add('hidden');
  $('local-video').classList.add('hidden');
  $('call-videos').classList.add('hidden');
  $('call-overlay').classList.add('hidden');
}

export function toggleMute() {
  const call = state.call;
  if (!call) return;
  call.muted = !call.muted;
  if (call.audio) call.audio.setMuted(call.muted);
  else call.local?.getAudioTracks().forEach(t => { t.enabled = !call.muted; });
  syncControls();
}

async function swapVideo(call) {
  const sender = videoSender(call);
  if (!sender) return;
  const track = call.screenOn ? call.screen.getVideoTracks()[0] : call.cam ? call.camTrack : null;
  await sender.replaceTrack(track);
  await tuneVideoSender(sender, call.screenOn);
  syncLocalPreview();
  syncControls();
  publishVideoState(call);
}

export async function toggleCamera() {
  const call = state.call;
  if (!call?.pc) return;
  if (call.cam) {
    call.cam = false;
    call.camTrack?.stop();
    call.camTrack = null;
  } else {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      if (state.call !== call) { stream.getTracks().forEach(t => t.stop()); return; }
      call.camTrack = stream.getVideoTracks()[0];
      call.cam = true;
    } catch {
      toast('Ошибка', 'Нет доступа к камере', 'error');
      return;
    }
  }
  await swapVideo(call);
}

export async function toggleScreen() {
  const call = state.call;
  if (!call?.pc) return;
  if (call.screenOn) {
    call.audio?.removeSystem();
    tuneAudioSender(audioSender(call), false);
    call.screen.getTracks().forEach(t => t.stop());
    call.screen = null;
    call.screenOn = false;
    await swapVideo(call);
    return;
  }
  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(screenConstraints());
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'AbortError') throw e;
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true }); // браузер не понял расширенные параметры
    }
    if (state.call !== call) { stream.getTracks().forEach(t => t.stop()); return; }
    const video = stream.getVideoTracks()[0];
    applyContentHint(video);
    call.screen = stream;
    call.screenOn = true;
    video.onended = () => {
      if (state.call === call && call.screenOn) toggleScreen();
    };
    const systemTrack = stream.getAudioTracks()[0];
    if (systemTrack && call.audio) {
      call.audio.addSystem(systemTrack);
      tuneAudioSender(audioSender(call), true);
    }
    await swapVideo(call);
    toast('Экран', systemTrack ? 'Демонстрация со звуком начата' : 'Демонстрация начата', 'success');
    reportScreenStats(call);
  } catch {
    toast('Ошибка', 'Нет доступа к экрану', 'error');
  }
}

// Через несколько секунд после старта показываем, что реально выбрал браузер.
function reportScreenStats(call) {
  setTimeout(async () => {
    if (state.call !== call || !call.screenOn) return;
    const s = await readVideoStats(call.pc);
    if (!s) return;
    console.info('[call] screen share', s);
    const where = s.hardware ? 'GPU' : 'CPU';
    toast('Экран', s.codec + ' • ' + where + ' • ' + s.width + '×' + s.height + ' • ' + s.fps + ' fps');
  }, 5000);
}

// Настройки можно менять прямо во время демонстрации.
onPrefsChange(key => {
  const call = state.call;
  if (!call?.pc || !call.screenOn) return;
  if (key === 'screenMode') applyContentHint(call.screen?.getVideoTracks()[0]);
  if (key === 'screenMode' || key === 'screenFps' || key === 'screenBitrate') {
    call.screen?.getVideoTracks()[0]?.applyConstraints({ frameRate: { ideal: prefs.screenFps, max: prefs.screenFps } }).catch(() => {});
    tuneVideoSender(videoSender(call), true);
  }
});

export function stopCalls() {
  if (incomingRef && incomingHandlers) {
    incomingRef.off('child_added', incomingHandlers.added);
    incomingRef.off('child_removed', incomingHandlers.removed);
  }
  incomingRef = null;
  incomingHandlers = null;
  if (state.incoming) clearTimeout(state.incoming.timeout);
  state.incoming = null;
  $('incoming-call').classList.add('hidden');
}

export function listenForCalls() {
  stopCalls();
  const uid = state.me.uid;
  db.ref('.info/serverTimeOffset').once('value', offset => {
    if (!state.me || state.me.uid !== uid || incomingRef) return;
    const since = Date.now() + (offset.val() || 0) - 30000;
    incomingRef = db.ref('calls/' + uid).orderByChild('createdAt').startAt(since);
    incomingHandlers = {
      added: async snap => {
        const call = snap.val();
        if (!call || call.status !== 'pending' || !call.offer) return;
        if (state.call || state.incoming) {
          snap.ref.child('status').set('rejected').catch(() => {});
          return;
        }
        const user = await getUser(call.callerId);
        let key = null, sdp = null;
        try {
          // ключ берётся тот же, что у личного чата с этим человеком
          key = await sendKey({ type: 'dm', id: 'call', participants: { [uid]: true, [call.callerId]: true } });
          sdp = await unseal(key, call.offer.sdp, callAad(snap.key, call.callerId, uid, 'offer'));
        } catch (e) {
          console.warn('call', e.message);
        }
        if (sdp === null) {
          toast('Звонок отклонён', 'Не удалось проверить подлинность: ' + user.name, 'error');
          snap.ref.child('status').set('rejected').catch(() => {});
          return;
        }
        if (!state.me || state.me.uid !== uid || state.call || state.incoming) return;
        state.incoming = { id: snap.key, callerId: call.callerId, type: call.type, offer: { type: call.offer.type, sdp }, key };
        $('incoming-name').textContent = user.name;
        $('incoming-type').textContent = call.type === 'video' ? '📹 Видеозвонок' : '📞 Аудиозвонок';
        $('incoming-call').classList.remove('hidden');
        state.incoming.timeout = setTimeout(() => {
          if (state.incoming?.id !== snap.key) return;
          snap.ref.remove().catch(() => {});
          state.incoming = null;
          $('incoming-call').classList.add('hidden');
        }, 30000);
      },
      removed: snap => {
        if (state.incoming?.id !== snap.key) return;
        clearTimeout(state.incoming.timeout);
        state.incoming = null;
        $('incoming-call').classList.add('hidden');
      }
    };
    incomingRef.on('child_added', incomingHandlers.added, () => {});
    incomingRef.on('child_removed', incomingHandlers.removed, () => {});
  });
}
