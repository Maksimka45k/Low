/*
 * Качество звонков: шумоподавление (RNNoise в AudioWorklet), микшер звука,
 * настройка видео-отправителя для демонстрации экрана, выбор кодека и режим «только UDP».
 *
 * Важно: браузер не даёт «принудительно» включить GPU-кодирование или UDP — мы лишь
 * выбираем кодек, который браузер сам считает аппаратным (MediaCapabilities.powerEfficient),
 * и отфильтровываем TCP/TLS-маршруты. Всё остальное — потолки и подсказки для WebRTC.
 */

const STORE = 'low:callQuality';

export const DEFAULTS = {
  denoise: true,        // RNNoise для микрофона
  denoiseLevel: 'strong', // 'standard' — RNNoise; 'strong' — + фильтр низов и шумовой гейт (клавиши, хлопки)
  relayOnly: false,     // true: только TURN-relay, собеседник не видит ваш IP
  udpOnly: false,       // false: UDP пробуется первым, TCP/TLS — запасной путь. true: TCP/TLS запрещены совсем
  screenMode: 'motion', // 'motion' (игры, видео) | 'detail' (текст, код)
  screenFps: 60,
  screenBitrate: 5000,  // кбит/с, 4000–6000
  preferHwCodec: true,  // выбирать кодек с аппаратным кодированием (AV1 / H.264)
  systemAudio: true     // передавать звук системы/вкладки вместе с экраном
};

export const prefs = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE)) || {};
    // v2: «только UDP» больше не включено по умолчанию; старое сохранённое значение сбрасываем.
    if (saved.v !== 2) { delete saved.udpOnly; saved.v = 2; }
    return { ...DEFAULTS, ...saved };
  } catch { return { ...DEFAULTS }; }
})();

const listeners = new Set();
export const onPrefsChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };

export function setPref(key, value) {
  prefs[key] = value;
  try { localStorage.setItem(STORE, JSON.stringify({ ...prefs, v: 2 })); } catch {}
  listeners.forEach(fn => { try { fn(key, value); } catch (e) { console.warn(e); } });
}

/* Привязка элементов экрана настроек (см. index.html, вкладка «Звонки»). */
export function initCallSettings() {
  const bind = (id, key, read, write) => {
    const el = document.getElementById(id);
    if (!el) return;
    write(el, prefs[key]);
    el.addEventListener('change', () => setPref(key, read(el)));
  };
  const check = [el => el.checked, (el, v) => { el.checked = !!v; }];
  const num = [el => Number(el.value), (el, v) => { el.value = String(v); }];
  const str = [el => el.value, (el, v) => { el.value = String(v); }];
  bind('cq-denoise', 'denoise', ...check);
  bind('cq-udp', 'udpOnly', ...check);
  bind('cq-relay', 'relayOnly', ...check);
  bind('cq-hw', 'preferHwCodec', ...check);
  bind('cq-sysaudio', 'systemAudio', ...check);
  bind('cq-mode', 'screenMode', ...str);
  bind('cq-level', 'denoiseLevel', ...str);
  bind('cq-fps', 'screenFps', ...num);
  bind('cq-bitrate', 'screenBitrate', ...num);
}

/* ---------- UDP ---------- */

// Убираем TURN по TCP и TLS (turns:, ?transport=tcp). STUN и turn: по UDP остаются.
export function iceConfig(config) {
  const base = prefs.relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config;
  if (!prefs.udpOnly) return base;
  const iceServers = (base.iceServers || [])
    .map(s => ({ ...s, urls: [].concat(s.urls).filter(u => !/^turns:/i.test(u) && !/transport=tcp/i.test(u)) }))
    .filter(s => s.urls.length);
  return { ...base, iceServers };
}

// Кандидат вида "candidate:123 1 udp 2122 ..." — третье поле это протокол.
// Фильтруем и свои, и чужие кандидаты, чтобы пара TCP не могла выбраться ни с одной стороны.
export function candidateAllowed(candidate) {
  if (!prefs.udpOnly) return true;
  const line = candidate?.candidate;
  if (!line) return true;
  return (line.split(' ')[2] || '').toLowerCase() !== 'tcp';
}

/* ---------- Звук: микрофон → RNNoise → микшер ← системный звук ---------- */

export function micConstraints(denoise) {
  // Если шумы режет RNNoise, встроенное шумоподавление браузера выключаем: двойная обработка портит голос.
  return {
    echoCancellation: true,
    noiseSuppression: !denoise,
    autoGainControl: true,
    channelCount: 1,
    sampleRate: 48000
  };
}

let rnnoiseBinary = null;

async function createDenoiseNode(ctx) {
  const base = new URL('./vendor/rnnoise/', import.meta.url);
  // Динамический импорт: сам файл расширяет AudioWorkletNode, а его нет в небезопасном контексте.
  const lib = await import('./vendor/rnnoise/index.js');
  if (!rnnoiseBinary) {
    rnnoiseBinary = await lib.loadRnnoise({
      url: new URL('rnnoise.wasm', base).href,
      simdUrl: new URL('rnnoise_simd.wasm', base).href
    });
  }
  await ctx.audioWorklet.addModule(new URL('workletProcessor.js', base).href);
  return new lib.RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: rnnoiseBinary });
}

/**
 * Собирает граф: микрофон (+RNNoise) и системный звук (без каких-либо фильтров) → лимитер → один исходящий трек.
 * Исходящий трек один и тот же всё время звонка, поэтому replaceTrack для звука не нужен.
 * Если RNNoise не загрузился, возвращает engine.denoise === false, а решать, как быть, — вызывающему.
 */
async function createGateNode(ctx) {
  const base = new URL('./vendor/rnnoise/', import.meta.url);
  const lib = await import('./vendor/rnnoise/index.js');
  await ctx.audioWorklet.addModule(new URL('noiseGateWorklet.js', base).href);
  // Порог в дБ: ниже -54 дБ гейт закрывается, выше -48 открывается; 200 мс удержания, чтобы не рубить концы слов.
  return new lib.NoiseGateWorkletNode(ctx, { openThreshold: -48, closeThreshold: -54, holdMs: 200, maxChannels: 1 });
}

async function createTransientNode(ctx) {
  await ctx.audioWorklet.addModule(new URL('./transient-worklet.js', import.meta.url).href);
  return new AudioWorkletNode(ctx, 'low-transient-suppressor', {
    channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
    processorOptions: { ratio: 5, duckGain: 0.12 }
  });
}

export async function createAudioEngine(micStream, { denoise, level = 'standard' }) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  let ctx;
  try { ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); } catch { return null; }
  ctx.resume().catch(() => {});

  const nodes = [];
  let denoiseNode = null;
  let gateNode = null;
  let transientNode = null;
  let denoiseOk = false;
  try {
    const mic = ctx.createMediaStreamSource(micStream);
    const micGain = ctx.createGain();
    const bus = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor(); // мягкий лимитер: голос + игра не должны клиповать
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;

    if (denoise) {
      try {
        denoiseNode = await createDenoiseNode(ctx);
        // Фильтр низов перед RNNoise: убирает гул и «бум» от ударов по столу и хлопков.
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = 90;
        mic.connect(hpf);
        hpf.connect(denoiseNode);
        nodes.push(hpf);
        let tail = denoiseNode;
        if (level === 'strong') {
          try {
            transientNode = await createTransientNode(ctx);
            tail.connect(transientNode);
            tail = transientNode;
          } catch (e) { console.warn('подавитель щелчков недоступен', e); }
          try {
            gateNode = await createGateNode(ctx);
            tail.connect(gateNode);
            tail = gateNode;
          } catch (e) { console.warn('шумовой гейт недоступен', e); }
        }
        tail.connect(micGain);
        denoiseOk = true;
      } catch (e) {
        console.warn('RNNoise недоступен', e);
        denoiseNode = null;
      }
    }
    if (!denoiseOk) mic.connect(micGain);
    micGain.connect(bus);
    bus.connect(limiter);
    limiter.connect(dest);
    nodes.push(mic, micGain, bus, limiter, dest);

    let system = null; // { source, gain, track }

    const engine = {
      ctx,
      track: dest.stream.getAudioTracks()[0],
      denoise: denoiseOk,
      get hasSystem() { return !!system; },
      setMuted(muted) {
        micGain.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, 0.01);
      },
      addSystem(track) {
        engine.removeSystem();
        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        const gain = ctx.createGain();
        source.connect(gain);
        gain.connect(bus); // минуя RNNoise, эхоподавление и АРУ: звук системы идёт как есть
        system = { source, gain, track };
      },
      removeSystem() {
        if (!system) return;
        try { system.source.disconnect(); system.gain.disconnect(); } catch {}
        system.track.stop();
        system = null;
      },
      destroy() {
        engine.removeSystem();
        try { denoiseNode?.destroy(); denoiseNode?.disconnect(); gateNode?.disconnect(); transientNode?.disconnect(); } catch {}
        nodes.forEach(n => { try { n.disconnect(); } catch {} });
        engine.track.stop();
        ctx.close().catch(() => {});
      }
    };
    return engine;
  } catch (e) {
    console.warn('audio engine', e);
    ctx.close().catch(() => {});
    return null;
  }
}

// Включаем стерео в Opus (иначе звук игры/музыки сводится в моно). Меняем обе стороны: offer и answer.
export function tuneOpusSdp(sdp) {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!m) return sdp;
  const pt = m[1];
  const extra = 'stereo=1;sprop-stereo=1';
  const re = new RegExp('(a=fmtp:' + pt + ' )([^\\r\\n]*)');
  if (re.test(sdp)) {
    return sdp.replace(re, (all, head, params) =>
      /stereo=/.test(params) ? all : head + params + ';' + extra);
  }
  return sdp.replace(m[0], m[0] + '\r\na=fmtp:' + pt + ' ' + extra);
}

export async function tuneAudioSender(sender, withSystemAudio) {
  if (!sender) return;
  try {
    const p = sender.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    // Голос — компактно, звук системы — с запасом по качеству.
    p.encodings[0].maxBitrate = withSystemAudio ? 128000 : 48000;
    await sender.setParameters(p);
  } catch (e) { console.warn('audio sender', e); }
}

/* ---------- Видео: кодек, битрейт, частота кадров ---------- */

const FAMILY_HW_ORDER = ['video/AV1', 'video/H264', 'video/VP9'];
const FAMILY_SW_ORDER = ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1'];
let codecPlan = null;

async function planCodecs() {
  if (codecPlan) return codecPlan;
  const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs || [];
  const byFamily = new Map();
  for (const c of caps) {
    const key = c.mimeType;
    if (!byFamily.has(key)) byFamily.set(key, []);
    byFamily.get(key).push(c);
  }
  const hw = new Set();
  if (navigator.mediaCapabilities?.encodingInfo) {
    for (const family of FAMILY_HW_ORDER) {
      const sample = byFamily.get(family)?.[0];
      if (!sample) continue;
      try {
        const info = await navigator.mediaCapabilities.encodingInfo({
          type: 'webrtc',
          video: {
            contentType: sample.mimeType + (sample.sdpFmtpLine ? ';' + sample.sdpFmtpLine : ''),
            width: 1920, height: 1080, bitrate: prefs.screenBitrate * 1000, framerate: prefs.screenFps
          }
        });
        if (info.supported && info.powerEfficient) hw.add(family);
      } catch { /* кодек не поддерживается этим вызовом */ }
    }
  }
  const order = hw.size ? FAMILY_HW_ORDER.filter(f => hw.has(f)).concat(FAMILY_SW_ORDER) : FAMILY_SW_ORDER;
  const picked = [];
  for (const family of order) {
    for (const c of byFamily.get(family) || []) if (!picked.includes(c)) picked.push(c);
  }
  const service = caps.filter(c => !picked.includes(c)); // rtx, red, ulpfec — в конец
  codecPlan = { codecs: picked.concat(service), hw: [...hw] };
  return codecPlan;
}

export async function applyCodecPreferences(pc) {
  if (!prefs.preferHwCodec || !window.RTCRtpTransceiver?.prototype.setCodecPreferences) return null;
  try {
    const plan = await planCodecs();
    if (!plan.codecs.length) return null;
    for (const t of pc.getTransceivers()) {
      if (t.receiver.track.kind === 'video') t.setCodecPreferences(plan.codecs);
    }
    return plan;
  } catch (e) {
    console.warn('codec preferences', e);
    return null;
  }
}

export function screenConstraints() {
  const audio = prefs.systemAudio && {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 2,
    sampleRate: 48000,
    suppressLocalAudioPlayback: true, // не отправлять обратно то, что играет у нас (голос собеседника)
    restrictOwnAudio: true
  };
  return {
    video: {
      frameRate: { ideal: prefs.screenFps, max: prefs.screenFps },
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      cursor: 'always'
    },
    audio: audio || false,
    systemAudio: prefs.systemAudio ? 'include' : 'exclude'
  };
}

export function applyContentHint(track) {
  if (!track) return;
  // motion — игры и видео, detail — текст и код
  try { track.contentHint = prefs.screenMode === 'detail' ? 'detail' : 'motion'; } catch {}
}

export async function tuneVideoSender(sender, screen) {
  if (!sender) return;
  try {
    const p = sender.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    const e = p.encodings[0];
    if (screen) {
      e.maxBitrate = prefs.screenBitrate * 1000;
      e.maxFramerate = prefs.screenFps;
      e.scaleResolutionDownBy = 1;
      e.priority = 'high';
      e.networkPriority = 'high';
      // При просадке сети падает разрешение, а не плавность.
      p.degradationPreference = 'maintain-framerate';
    } else {
      e.maxBitrate = 2500000;
      e.maxFramerate = 30;
      delete e.scaleResolutionDownBy;
      e.priority = 'low';
      e.networkPriority = 'low';
      p.degradationPreference = 'balanced';
    }
    await sender.setParameters(p);
  } catch (err) {
    console.warn('video sender', err);
  }
}

// Что реально выбрал браузер: кодек, кодировщик, GPU или нет, fps.
export async function readVideoStats(pc) {
  try {
    const stats = await pc.getStats();
    for (const r of stats.values()) {
      if (r.type === 'outbound-rtp' && r.kind === 'video' && r.bytesSent > 0) {
        return {
          codec: (stats.get(r.codecId)?.mimeType || '').replace('video/', ''),
          encoder: r.encoderImplementation || '',
          hardware: r.powerEfficientEncoder === true,
          fps: Math.round(r.framesPerSecond || 0),
          width: r.frameWidth,
          height: r.frameHeight
        };
      }
    }
  } catch {}
  return null;
}
