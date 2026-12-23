/*
 * Удаление метаданных (в том числе геолокации) перед любой загрузкой. Тип определяется по содержимому,
 * а не по расширению. Если очистить фото не получается, оно НЕ загружается.
 */
const MAX_PIXELS = 16e6;  // предел холста на iOS
const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (ascii(b, 1, 3) === 'PNG') return 'image/png';
  if (ascii(b, 0, 4) === 'GIF8') return 'image/gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'image/webp';
  if (ascii(b, 4, 4) === 'ftyp') return /^(hei|hev|mif|msf|avi)/.test(ascii(b, 8, 4)) ? 'image/heic' : 'video/mp4';
  if (['moov', 'mdat', 'wide'].includes(ascii(b, 4, 4))) return 'video/mp4';
  return '';
}

async function redraw(file, type) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  // Большие фото с камеры заодно уменьшаются, как и раньше.
  const big = type === 'image/jpeg' && file.size >= 1048576;
  let scale = big ? Math.min(1, 1920 / Math.max(bmp.width, bmp.height)) : 1;
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (bmp.width * bmp.height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bmp.width * scale));
  canvas.height = Math.max(1, Math.round(bmp.height * scale));
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  const out = ['image/jpeg', 'image/png', 'image/webp'].includes(type) ? type : 'image/jpeg';
  const blob = await new Promise(resolve => canvas.toBlob(resolve, out, big ? 0.82 : 0.92));
  if (!blob) throw new Error('canvas');
  return blob;
}

const join = (parts, type) => new Blob(parts, { type });

// Анимации через canvas превратились бы в один кадр, поэтому из них вырезаются только блоки метаданных.
function stripPng(b) {
  const parts = [b.subarray(0, 8)];
  for (let at = 8; at + 12 <= b.length;) {
    const len = new DataView(b.buffer, b.byteOffset + at).getUint32(0);
    const name = ascii(b, at + 4, 4);
    if (!['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'].includes(name)) parts.push(b.subarray(at, at + 12 + len));
    at += 12 + len;
    if (name === 'IEND') break;
  }
  return join(parts, 'image/png');
}

function stripWebp(b) {
  const parts = [];
  for (let at = 12; at + 8 <= b.length;) {
    const len = new DataView(b.buffer, b.byteOffset + at).getUint32(4, true);
    const size = 8 + len + (len & 1);
    const name = ascii(b, at, 4);
    if (name !== 'EXIF' && name !== 'XMP ') {
      const chunk = b.slice(at, at + size);
      if (name === 'VP8X') chunk[8] &= ~0x0c; // снять флаги EXIF и XMP
      parts.push(chunk);
    }
    at += size;
  }
  const head = b.slice(0, 12);
  new DataView(head.buffer).setUint32(4, 4 + parts.reduce((n, p) => n + p.length, 0), true);
  return join([head, ...parts], 'image/webp');
}

function stripGif(b) {
  const table = flags => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const blocksEnd = at => { while (at < b.length && b[at]) at += b[at] + 1; return at + 1; };
  let at = 13 + table(b[10]);
  const parts = [b.subarray(0, at)];
  while (at < b.length && b[at] !== 0x3b) {
    const start = at;
    let keep = true;
    if (b[at] === 0x21) {
      const label = b[at + 1];
      // Комментарии и прикладные блоки (XMP и т. п.) удаляются; остаются повтор анимации и тайминги.
      if (label === 0xfe || (label === 0xff && !/^(NETSCAPE|ANIMEXTS)/.test(ascii(b, at + 3, 8)))) keep = false;
      at = blocksEnd(at + 2);
    } else if (b[at] === 0x2c) {
      at = blocksEnd(at + 10 + table(b[at + 9]) + 1);
    } else {
      throw new Error('bad gif');
    }
    if (keep) parts.push(b.subarray(start, at));
  }
  parts.push(new Uint8Array([0x3b]));
  return join(parts, 'image/gif');
}

// MP4/MOV: блоки udta, meta и uuid (там лежат координаты съёмки) превращаются в пустые "free".
// Размеры и смещения не меняются, поэтому видео остаётся рабочим.
async function stripMp4(file) {
  const edits = [];
  const header = async (at, end) => {
    const b = new Uint8Array(await file.slice(at, at + 16).arrayBuffer());
    const view = new DataView(b.buffer);
    let size = view.getUint32(0), head = 8;
    if (size === 1) { size = Number(view.getBigUint64(8)); head = 16; }
    else if (size === 0) size = end - at;
    if (size < head || at + size > end) throw new Error('bad mp4');
    return { size, head, name: ascii(b, 4, 4) };
  };
  const walk = async (from, end) => {
    for (let at = from; at + 8 <= end;) {
      const box = await header(at, end);
      if (['udta', 'meta', 'uuid'].includes(box.name)) edits.push({ at, ...box });
      else if (['moov', 'trak', 'mdia', 'moof', 'traf'].includes(box.name)) await walk(at + box.head, at + box.size);
      at += box.size;
    }
  };
  await walk(0, file.size);
  const parts = [];
  let last = 0;
  for (const e of edits) {
    parts.push(file.slice(last, e.at + 4), 'free', file.slice(e.at + 8, e.at + e.head), new Uint8Array(e.size - e.head));
    last = e.at + e.size;
  }
  parts.push(file.slice(last));
  return join(parts, file.type || 'video/mp4');
}

export async function cleanMedia(file) {
  const type = sniff(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
  const claimsImage = /^image\//.test(file.type) || /\.(jpe?g|png|webp|gif|hei[cf]|tiff?|avif|bmp)$/i.test(file.name);
  if (!type && !claimsImage) return file;
  const wrap = blob => new File([blob], file.name, { type: blob.type });
  try {
    if (type === 'video/mp4') return wrap(await stripMp4(file));
    if (type === 'image/gif') return wrap(stripGif(new Uint8Array(await file.arrayBuffer())));
    if (type === 'image/png' || type === 'image/webp') {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const head = ascii(bytes, 0, Math.min(bytes.length, 4096));
      if (type === 'image/png' && head.includes('acTL')) return wrap(stripPng(bytes));
      if (type === 'image/webp' && head.includes('ANIM')) return wrap(stripWebp(bytes));
    }
    return wrap(await redraw(file, type));
  } catch (e) {
    console.warn('sanitize', e);
    throw new Error('Не удалось удалить метаданные из «' + file.name + '». Файл не отправлен: сохраните фото как JPEG или PNG.');
  }
}
