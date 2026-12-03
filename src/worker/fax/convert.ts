import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import UTIF from 'utif';
import type { Env } from '../env';
import { fail } from '../util';

/**
 * Turning other file types into fax-ready PDFs:
 * - TIFF (including multi-page and fax-resolution 204×98 TIFFs) is decoded here and each page placed at its real size.
 * - Word, Excel, PowerPoint, OpenDocument, RTF and plain text go through LibreOffice on the server (installed in the
 *   Docker image). Macros never run: LibreOffice's headless conversion doesn't execute them.
 */

export const MAX_PAGES = 350;

/* ---------------- TIFF ---------------- */
const num = (v: unknown): number => {
  if (Array.isArray(v)) return v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'number' && v[1] > 1 ? v[0] / v[1] : num(v[0]);
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
};

/** A minimal PNG encoder (grayscale when the image has no colour, otherwise RGB). */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
export function encodePng(rgba: Uint8Array, w: number, h: number) {
  let gray = true;
  for (let i = 0; i < rgba.length && gray; i += 4) if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) gray = false;
  const ch = gray ? 1 : 3, row = w * ch + 1, raw = new Uint8Array(row * h);
  for (let y = 0; y < h; y++) {
    raw[y * row] = 0;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4, d = y * row + 1 + x * ch;
      // Transparent pixels become white paper.
      const a = rgba[s + 3] / 255, mix = (v: number) => Math.round(v * a + 255 * (1 - a));
      raw[d] = mix(rgba[s]); if (!gray) { raw[d + 1] = mix(rgba[s + 1]); raw[d + 2] = mix(rgba[s + 2]); }
    }
  }
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr[8] = 8; ihdr[9] = gray ? 0 : 2;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export async function tiffToPdf(bytes: Uint8Array) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let ifds: UTIF.IFD[];
  try { ifds = UTIF.decode(buf); } catch { return fail(415, 'That TIFF file couldn’t be read. Try saving it as PDF instead.'); }
  const pages = ifds.filter(i => i.t256 && i.t257);
  if (!pages.length) fail(415, 'That TIFF file has no pages.');
  if (pages.length > MAX_PAGES) fail(413, `A fax can have up to ${MAX_PAGES} pages.`);
  const doc = await PDFDocument.create();
  for (const ifd of pages) {
    try { UTIF.decodeImage(buf, ifd, ifds); } catch { fail(415, 'A page of that TIFF file uses a compression Momentum can’t read. Save it as PDF instead.'); }
    const w = ifd.width as number, h = ifd.height as number;
    if (!w || !h || w * h > 40_000_000) fail(415, 'A page of that TIFF file is too large or empty.');
    const img = await doc.embedPng(encodePng(UTIF.toRGBA8(ifd), w, h));
    // Real page size from the resolution (fax TIFFs are often 204 × 98 dpi, so pixels aren't square).
    const perInch = num(ifd.t296) === 3 ? 2.54 : 1;
    const xres = (num(ifd.t282) || 200) * perInch, yres = (num(ifd.t283) || num(ifd.t282) || 200) * perInch;
    let pw = (w / xres) * 72, ph = (h / yres) * 72;
    const fit = Math.min(1, 1008 / Math.max(pw, ph));   // nothing bigger than 14 inches
    if (pw < 72 || ph < 72) { const s = 612 / pw; pw *= s; ph *= s; } // no resolution recorded: assume letter width
    pw *= fit; ph *= fit;
    doc.addPage([pw, ph]).drawImage(img, { x: 0, y: 0, width: pw, height: ph });
  }
  return doc.save();
}

/* ---------------- Office files ---------------- */
export const OFFICE_EXTS = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt'] as const;
const ZIP = [0x50, 0x4b, 0x03, 0x04], OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const starts = (b: Uint8Array, sig: number[]) => sig.every((x, i) => b[i] === x);

/** Whether the contents match the extension (Office formats are ZIP or OLE containers; RTF and text are text). */
export function officeMatches(b: Uint8Array, ext: string) {
  if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(ext)) return starts(b, ZIP);
  if (['doc', 'xls', 'ppt'].includes(ext)) return starts(b, OLE);
  if (ext === 'rtf') return String.fromCharCode(...b.slice(0, 5)) === '{\\rtf';
  if (ext === 'txt') { const head = b.slice(0, 65536); return !head.includes(0); }
  return false;
}

let queue: Promise<unknown> = Promise.resolve();
/** One conversion at a time (the server has one processor); each in its own temporary folder, removed afterwards. */
export function officeToPdf(env: Env, bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  const job = queue.then(() => convert(env, bytes, ext));
  queue = job.catch(() => undefined);
  return job;
}
async function convert(env: Env, bytes: Uint8Array, ext: string) {
  const dir = await mkdtemp(join(tmpdir(), 'momentum-fax-'));
  try {
    const input = join(dir, `document.${ext}`);
    await writeFile(input, bytes);
    const profile = 'file:///' + join(dir, 'profile').replace(/\\/g, '/').replace(/^\//, '');
    await new Promise<void>((resolve, reject) => {
      execFile(env.OFFICE_CONVERTER || 'soffice', ['--headless', '--norestore', '--nologo', '--nodefault', '--nolockcheck', `-env:UserInstallation=${profile}`, '--convert-to', 'pdf', '--outdir', dir, input],
        { timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024 }, err => (err ? reject(err) : resolve()));
    }).catch((e: NodeJS.ErrnoException & { killed?: boolean }) => {
      if (e.code === 'ENOENT') fail(415, 'Word and Office files can’t be converted on this computer (LibreOffice isn’t installed here). Save the file as PDF and add the PDF.');
      if (e.killed) fail(415, 'Converting that file took too long. Save it as PDF and add the PDF instead.');
      fail(415, 'That file couldn’t be converted to PDF. Open it, save it as PDF, and add the PDF instead.');
    });
    try { return new Uint8Array(await readFile(join(dir, 'document.pdf'))); }
    catch { return fail(415, 'That file couldn’t be converted to PDF. Open it, save it as PDF, and add the PDF instead.'); }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
