/**
 * Email images: work out the type and size, and remove metadata before an image is stored and served publicly
 * (EXIF can hold the camera, the date and the GPS location; text chunks can hold names and software details).
 */
export type ImageInfo = { type: 'image/png' | 'image/jpeg' | 'image/gif'; width: number; height: number; data: Uint8Array };

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// Ancillary PNG chunks that carry text, EXIF or timestamps. Everything else (pixels, palette, colour) is kept.
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);

function png(b: Uint8Array): ImageInfo | null {
  if (b.length < 33 || !PNG_SIG.every((x, i) => b[i] === x)) return null;
  const keep: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8, width = 0, height = 0, ended = false;
  while (i + 12 <= b.length) {
    const len = u32be(b, i), type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const end = i + 12 + len;
    if (end > b.length) return null;
    if (type === 'IHDR') { width = u32be(b, i + 8); height = u32be(b, i + 12); }
    if (!PNG_DROP.has(type)) keep.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') { ended = true; break; }
  }
  if (!ended || !width || !height) return null;
  return { type: 'image/png', width, height, data: concat(keep) };
}

function jpeg(b: Uint8Array): ImageInfo | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const keep: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2, width = 0, height = 0;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda) { keep.push(b.subarray(i)); break; } // start of scan: the rest is image data
    if (marker === 0xd9) { keep.push(b.subarray(i, i + 2)); break; }
    if (marker >= 0xd0 && marker <= 0xd7) { keep.push(b.subarray(i, i + 2)); i += 2; continue; }
    const len = u16be(b, i + 2), end = i + 2 + len;
    if (len < 2 || end > b.length) return null;
    // Frame headers (SOF0–SOF15, except DHT/JPG/DAC) carry the size.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) { height = u16be(b, i + 5); width = u16be(b, i + 7); }
    // Drop APP1 (EXIF, XMP), APP3–APP13 (including IPTC) and APP15 and comments; keep APP0 (JFIF), APP2 (colour profile), APP14 (Adobe).
    const drop = (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee) || marker === 0xfe;
    if (!drop) keep.push(b.subarray(i, end));
    i = end;
  }
  if (!width || !height) return null;
  return { type: 'image/jpeg', width, height, data: concat(keep) };
}

function gif(b: Uint8Array): ImageInfo | null {
  const sig = String.fromCharCode(...b.subarray(0, 6));
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = b[6] | (b[7] << 8), height = b[8] | (b[9] << 8);
  return width && height ? { type: 'image/gif', width, height, data: b } : null;
}

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** The image with its metadata removed, or null if it isn't a PNG, JPEG or GIF this can read. */
export function readImage(b: Uint8Array): ImageInfo | null {
  return png(b) ?? jpeg(b) ?? gif(b);
}
