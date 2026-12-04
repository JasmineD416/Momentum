import { inflateRawSync } from 'node:zlib';

/**
 * A small, read-only Excel (.xlsx) reader: returns each worksheet's cell text as rows.
 * Only values are read (formulas use their saved result); styles, macros and external links are ignored.
 */

const MAX_ENTRY = 50 * 1024 * 1024;

function unzip(buf: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip directory');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (usize > MAX_ENTRY) throw new Error('zip entry too large');
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = buf.subarray(start, start + csize);
    if (method === 0) out.set(name, data);
    else if (method === 8) out.set(name, new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_ENTRY })));
  }
  return out;
}

const unescape = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    : ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' } as Record<string, string>)[e.toLowerCase()]);
const texts = (xml: string) => [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map(m => unescape(m[1])).join('');
const colIndex = (ref: string) => { let n = 0; for (const ch of ref.match(/^[A-Z]+/)![0]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

/** Sheet name → rows of cell text (empty cells are ''). Throws if the file isn't a readable workbook. */
export function readXlsx(bytes: Uint8Array): Map<string, string[][]> {
  const files = unzip(bytes);
  const read = (path: string) => { const f = files.get(path); return f ? new TextDecoder().decode(f) : ''; };
  const wb = read('xl/workbook.xml');
  if (!wb) throw new Error('not a workbook');
  const strings = [...read('xl/sharedStrings.xml').matchAll(/<(?:\w+:)?si>([\s\S]*?)<\/(?:\w+:)?si>/g)].map(m => texts(m[1]));
  const rels = read('xl/_rels/workbook.xml.rels');
  const targets = new Map<string, string>();
  for (const m of rels.matchAll(/<(?:\w+:)?Relationship\s([^>]*)\/?>/g)) {
    const id = m[1].match(/\bId="([^"]+)"/)?.[1], t = m[1].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && t) targets.set(id, t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, ''));
  }
  const sheets = new Map<string, string[][]>();
  for (const m of wb.matchAll(/<(?:\w+:)?sheet\s([^>]*)\/?>/g)) {
    const name = unescape(m[1].match(/\bname="([^"]*)"/)?.[1] ?? ''), rid = m[1].match(/\br:id="([^"]+)"/)?.[1] ?? '';
    const xml = read(targets.get(rid) ?? '');
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<(?:\w+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
      const row: string[] = [];
      for (const c of (r[1] ?? '').matchAll(/<(?:\w+:)?c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        const ref = c[1].match(/\br="([A-Z]+)\d+"/)?.[1];
        const idx = ref ? colIndex(ref) : row.length;
        const type = c[1].match(/\bt="(\w+)"/)?.[1], inner = c[2] ?? '';
        const v = inner.match(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
        row[idx] = type === 's' ? strings[Number(v)] ?? '' : type === 'inlineStr' ? texts(inner) : v === undefined ? '' : unescape(v);
      }
      rows.push(Array.from(row, x => (x ?? '').trim()));
    }
    sheets.set(name, rows);
  }
  return sheets;
}

/** Excel stores dates as day numbers; turn 45657 into "2025-01-01". Text dates are returned unchanged. */
export function excelDate(s: string): string {
  if (!/^\d{4,5}(\.\d+)?$/.test(s)) return s;
  const n = Math.floor(Number(s));
  if (n < 20000 || n > 80000) return s;
  return new Date(Date.UTC(1899, 11, 30) + n * 86_400_000).toISOString().slice(0, 10);
}
