import { fail } from './util';

/** Uploads for messages and team documents (the reverse proxy allows 25 MB per request). */
export const MAX_TEAM_FILE_BYTES = 20 * 1024 * 1024;

export type Kind = { type: string; ext: string; test: (b: Uint8Array, ext: string) => boolean };
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.slice(from, to));
const startsWith = (b: Uint8Array, bytes: number[]) => bytes.every((x, i) => b[i] === x);
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/**
 * File types are decided from the file's contents (Office files and zips also by their extension, since they share one format).
 * Anything else is refused.
 */
const KINDS: Kind[] = [
  { type: 'application/postscript', ext: 'ai', test: (b, e) => e === 'ai' && (ascii(b, 0, 4) === '%PDF' || ascii(b, 0, 4) === '%!PS') },
  { type: 'application/pdf', ext: 'pdf', test: b => ascii(b, 0, 4) === '%PDF' },
  { type: 'image/png', ext: 'png', test: b => startsWith(b, [0x89, 0x50, 0x4e, 0x47]) },
  { type: 'image/jpeg', ext: 'jpg', test: b => startsWith(b, [0xff, 0xd8, 0xff]) },
  { type: 'image/gif', ext: 'gif', test: b => ascii(b, 0, 4) === 'GIF8' },
  { type: 'image/webp', ext: 'webp', test: b => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP' },
  { type: 'image/heic', ext: 'heic', test: b => ascii(b, 4, 8) === 'ftyp' && /^(heic|heix|mif1|msf1|hevc)$/.test(ascii(b, 8, 12)) },
  { type: 'image/svg+xml', ext: 'svg', test: (b, e) => e === 'svg' && /<svg[\s>]/i.test(new TextDecoder().decode(b.slice(0, 4096))) },
  { type: 'application/postscript', ext: 'eps', test: b => ascii(b, 0, 4) === '%!PS' || startsWith(b, [0xc5, 0xd0, 0xd3, 0xc6]) },
  { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx', test: (b, e) => e === 'docx' && startsWith(b, ZIP) },
  { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template', ext: 'dotx', test: (b, e) => e === 'dotx' && startsWith(b, ZIP) },
  { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', test: (b, e) => e === 'xlsx' && startsWith(b, ZIP) },
  { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx', test: (b, e) => e === 'pptx' && startsWith(b, ZIP) },
  { type: 'application/zip', ext: 'zip', test: (b, e) => e === 'zip' && startsWith(b, ZIP) },
  { type: 'application/msword', ext: 'doc', test: (b, e) => e === 'doc' && startsWith(b, OLE) },
  { type: 'application/vnd.ms-excel', ext: 'xls', test: (b, e) => e === 'xls' && startsWith(b, OLE) },
  { type: 'application/vnd.ms-powerpoint', ext: 'ppt', test: (b, e) => e === 'ppt' && startsWith(b, OLE) },
  { type: 'application/rtf', ext: 'rtf', test: b => ascii(b, 0, 5) === '{\\rtf' },
];
export const TEAM_FILE_TYPES = 'PDF, Word, Excel, PowerPoint, images (JPG, PNG, GIF, WebP, HEIC, SVG), EPS, AI or ZIP';

/** EPUB ebooks (a zip whose first entry is the "mimetype" file): accepted only where a route asks for them. */
export const EPUB: Kind = { type: 'application/epub+zip', ext: 'epub', test: (b, e) => e === 'epub' && startsWith(b, ZIP) };

/** Read a raw upload: checks size and type, and cleans the name sent in x-file-name. */
export async function readUpload(req: { arrayBuffer: () => Promise<ArrayBuffer>; header: (n: string) => string | undefined }, max = MAX_TEAM_FILE_BYTES, extra: Kind[] = []) {
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) fail(400, 'The file is empty.');
  if (bytes.length > max) fail(413, `Files can be up to ${Math.round(max / 1024 / 1024)} MB.`);
  let name = '';
  try { name = decodeURIComponent(req.header('x-file-name') || ''); } catch { /* use the default below */ }
  name = name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ').trim().slice(0, 150);
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? '').toLowerCase();
  const kind = [...extra, ...KINDS].find(k => k.test(bytes, ext));
  if (!kind) fail(415, `That type of file can’t be uploaded. Use ${TEAM_FILE_TYPES}${extra.length ? ` or ${extra.map(k => k.ext.toUpperCase()).join(', ')}` : ''}.`);
  return { bytes, type: kind!.type, name: name || `file.${kind!.ext}` };
}

const INLINE = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Serve a stored file. PDFs and common images open in the browser; everything else (including SVG) downloads. */
export function fileResponse(f: { file_name: string; content_type: string; data: Uint8Array }, download = false) {
  const inline = !download && INLINE.includes(f.content_type);
  return new Response(f.data, {
    headers: {
      'content-type': f.content_type,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="file"; filename*=UTF-8''${encodeURIComponent(f.file_name)}`,
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; object-src 'self'",
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    },
  });
}
