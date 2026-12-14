import { PDFDocument, PDFName, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Env } from '../env';
import { fail } from '../util';
import { officeMatches, officeToPdf, OFFICE_EXTS, tiffToPdf } from './convert';
import { displayNumber, refLabel, torontoDateTime, type FaxSettings } from './core';

/**
 * Fax documents: checking uploads, turning images into pages, the branded cover sheet, the combined PDF that is
 * actually transmitted, and the transmission confirmation.
 */

export const MAX_FAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FAX_PAGES = 350;               // carrier limit
export const MAX_FINAL_BYTES = 45 * 1024 * 1024; // carrier limit is 50 MB after conversion

const LETTER: [number, number] = [612, 792];
const PURPLE = rgb(0.29, 0.12, 0.38);           // JD Law dark purple
const SILVER = rgb(0.66, 0.67, 0.7);
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.38, 0.38, 0.42);
const RED = rgb(0.72, 0.1, 0.12);

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.slice(from, to));
export type FaxFileKind = { type: 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/tiff' | 'office'; ext: string };
export const FAX_FILE_TYPES = 'PDF, JPG, PNG, TIFF, Word, Excel, PowerPoint, OpenDocument, RTF or plain text';

/** Decide the type from the file's contents (Office files by extension plus a contents check). */
export function faxFileKind(b: Uint8Array, name: string): FaxFileKind {
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? '').toLowerCase();
  if (ascii(b, 0, 5) === '%PDF-') return { type: 'application/pdf', ext: 'pdf' };
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG') return { type: 'image/png', ext: 'png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { type: 'image/jpeg', ext: 'jpg' };
  if (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*') return { type: 'image/tiff', ext: 'tif' };
  if ((OFFICE_EXTS as readonly string[]).includes(ext)) {
    if (!officeMatches(b, ext)) fail(415, `That file isn’t a valid .${ext} file. Open it and save it again, or save it as PDF.`);
    return { type: 'office', ext };
  }
  return fail(415, `Add ${FAX_FILE_TYPES} files.`);
}

/** Characters the built-in PDF fonts can draw (Windows-1252); anything else becomes "?". */
export function pdfSafe(s: string) {
  return String(s ?? '').normalize('NFC').replace(/[\t\r]/g, ' ')
    .replace(/[^\n\x20-\x7e\xa0-\xff‘’“”–—…•€™]/g, '?');
}

/**
 * Load an uploaded PDF and copy its pages into a clean document. Links, form actions and scripts are removed from
 * every page, so only what is printed on the page goes out. Encrypted or damaged PDFs are refused.
 */
async function loadPdf(bytes: Uint8Array) {
  let src: PDFDocument;
  try { src = await PDFDocument.load(bytes, { updateMetadata: false }); }
  catch (e) {
    if (/encrypt/i.test(String(e))) fail(415, 'That PDF is password-protected or encrypted. Remove the protection (or print it to a new PDF) and add it again.');
    return fail(415, 'That PDF couldn’t be read. It may be damaged; try printing it to a new PDF.');
  }
  if (src.isEncrypted) fail(415, 'That PDF is password-protected or encrypted. Remove the protection (or print it to a new PDF) and add it again.');
  if (!src.getPageCount()) fail(415, 'That PDF has no pages.');
  return src;
}

/** Turn an upload into a fax-ready PDF and count its pages. TIFF and Office files are converted first. */
export async function normalizeUpload(bytes: Uint8Array, kind: FaxFileKind, env?: Env): Promise<{ pdf: Uint8Array; pages: number }> {
  if (kind.type === 'image/tiff') return normalizeUpload(await tiffToPdf(bytes), { type: 'application/pdf', ext: 'pdf' });
  if (kind.type === 'office') {
    if (!env) fail(415, 'Office files can’t be converted here.');
    return normalizeUpload(await officeToPdf(env!, bytes, kind.ext), { type: 'application/pdf', ext: 'pdf' });
  }
  const out = await PDFDocument.create();
  if (kind.type === 'application/pdf') {
    const src = await loadPdf(bytes);
    for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(scrub(p));
  } else {
    let img;
    try { img = kind.type === 'image/png' ? await out.embedPng(bytes) : await out.embedJpg(bytes); }
    catch { return fail(415, 'That image couldn’t be read. Try saving it again as PDF, JPG or PNG.'); }
    const page = out.addPage(img.width > img.height * 1.15 ? [LETTER[1], LETTER[0]] : LETTER);
    const { width, height } = page.getSize();
    const margin = 24, scale = Math.min((width - margin * 2) / img.width, (height - margin * 2) / img.height, 1.5);
    page.drawImage(img, { x: (width - img.width * scale) / 2, y: (height - img.height * scale) / 2, width: img.width * scale, height: img.height * scale });
  }
  const pages = out.getPageCount();
  if (pages > MAX_FAX_PAGES) fail(413, `A fax can have up to ${MAX_FAX_PAGES} pages.`);
  return { pdf: await out.save(), pages };
}

/** Pages to send from one document, in order, each with an extra rotation. */
export type PageOp = { p: number; r: 0 | 90 | 180 | 270 };
export async function applyPageOps(bytes: Uint8Array, ops: PageOp[] | null) {
  if (!ops) return bytes;
  const src = await PDFDocument.load(bytes);
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, ops.map(o => o.p));
  copied.forEach((page, i) => {
    if (ops[i].r) page.setRotation(degrees((page.getRotation().angle + ops[i].r) % 360));
    out.addPage(page);
  });
  return out.save();
}

function scrub(p: PDFPage) {
  for (const k of ['Annots', 'AA']) p.node.delete(PDFName.of(k));
  return p;
}

/* ---------------- Drawing helpers ---------------- */
function wrap(text: string, font: PDFFont, size: number, width: number) {
  const lines: string[] = [];
  for (const para of pdfSafe(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) lines.push(line);
      line = word;
      while (font.widthOfTextAtSize(line, size) > width && line.length > 1) {   // a very long word: break it
        let cut = line.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut--;
        lines.push(line.slice(0, cut)); line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  return lines;
}
const fit = (text: string, font: PDFFont, size: number, width: number) => {
  let t = pdfSafe(text).replace(/\n/g, ' ');
  if (font.widthOfTextAtSize(t, size) <= width) return t;
  while (t.length > 1 && font.widthOfTextAtSize(t + '…', size) > width) t = t.slice(0, -1);
  return t + '…';
};

export type CoverInput = {
  settings: FaxSettings; refNo: number; organization: string; attention: string; toNumber: string; fromNumber: string;
  senderName: string; senderTitle: string; date: string; totalPages: number; subject: string; fileNo: string; message: string; urgent: boolean;
  logo?: { bytes: Uint8Array; type: string } | null;
};

/** The branded cover sheet (always exactly one page). */
export async function coverSheet(c: CoverInput) {
  const doc = await PDFDocument.create();
  const page = doc.addPage(LETTER);
  const [regular, bold] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold)];
  const W = LETTER[0], L = 54, R = W - 54, inner = R - L;
  let y = LETTER[1] - 54;

  // Letterhead: logo (if one is set in Settings) and firm name, then a purple rule.
  let logoH = 0;
  if (c.logo) {
    try {
      const img = c.logo.type === 'image/png' ? await doc.embedPng(c.logo.bytes) : await doc.embedJpg(c.logo.bytes);
      const s = Math.min(180 / img.width, 54 / img.height);
      logoH = img.height * s;
      page.drawImage(img, { x: L, y: y - logoH, width: img.width * s, height: logoH });
    } catch { /* a logo that can't be drawn is skipped rather than blocking the fax */ }
  }
  if (!logoH) page.drawText(fit(c.settings.firmName, bold, 18, inner), { x: L, y: y - 18, size: 18, font: bold, color: PURPLE });
  const contact = [c.settings.phone && `Tel ${c.settings.phone}`, c.fromNumber && `Fax ${displayNumber(c.fromNumber)}`, c.settings.website].filter(Boolean).join('  |  ');
  page.drawText(fit(contact, regular, 9, inner / 2), { x: R - regular.widthOfTextAtSize(fit(contact, regular, 9, inner / 2), 9), y: y - 12, size: 9, font: regular, color: MUTED });
  y -= Math.max(logoH, 24) + 14;
  page.drawRectangle({ x: L, y, width: inner, height: 2.5, color: PURPLE });
  y -= 40;

  page.drawText('FACSIMILE TRANSMISSION', { x: L, y, size: 22, font: bold, color: PURPLE });
  if (c.urgent) {
    const t = 'URGENT', w = bold.widthOfTextAtSize(t, 14) + 20;
    page.drawRectangle({ x: R - w, y: y - 5, width: w, height: 24, borderColor: RED, borderWidth: 1.5 });
    page.drawText(t, { x: R - w + 10, y: y + 1, size: 14, font: bold, color: RED });
  }
  y -= 26;

  // Two-column grid of fields with silver rules.
  const rows: [string, string, string, string][] = [
    ['TO', c.organization, 'ATTENTION', c.attention || '—'],
    ['FAX', displayNumber(c.toNumber), 'FROM', [c.senderName, c.senderTitle].filter(Boolean).join(', ')],
    ['DATE', c.date, 'PAGES', `${c.totalPages} (including this cover sheet)`],
    ['RE', c.subject, 'FILE NO.', c.fileNo || '—'],
  ];
  const half = inner / 2, labelW = 70;
  for (const [k1, v1, k2, v2] of rows) {
    page.drawRectangle({ x: L, y: y - 6, width: inner, height: 0.75, color: SILVER });
    y -= 22;
    page.drawText(k1, { x: L, y, size: 8.5, font: bold, color: MUTED });
    page.drawText(fit(v1, regular, 10.5, half - labelW - 10), { x: L + labelW, y, size: 10.5, font: regular, color: INK });
    page.drawText(k2, { x: L + half, y, size: 8.5, font: bold, color: MUTED });
    page.drawText(fit(v2, regular, 10.5, half - labelW), { x: L + half + labelW, y, size: 10.5, font: regular, color: INK });
    y -= 8;
  }
  page.drawRectangle({ x: L, y: y - 6, width: inner, height: 0.75, color: SILVER });
  y -= 30;

  page.drawText('MESSAGE', { x: L, y, size: 8.5, font: bold, color: MUTED });
  y -= 16;
  const footerTop = 150;
  const msgLines = wrap(c.message || '', regular, 10.5, inner);
  for (const line of msgLines) {
    if (y < footerTop + 14) { page.drawText('(message continues; shortened to fit the cover sheet)', { x: L, y, size: 8.5, font: regular, color: MUTED }); break; }
    page.drawText(line, { x: L, y, size: 10.5, font: regular, color: INK });
    y -= 14;
  }

  // Footer: address line and confidentiality notice.
  let fy = footerTop - 10;
  page.drawRectangle({ x: L, y: fy + 12, width: inner, height: 1.5, color: PURPLE });
  const addr = [c.settings.address, c.settings.phone, c.fromNumber && `Fax: ${displayNumber(c.fromNumber)}`, c.settings.website].filter(Boolean).join('  |  ');
  page.drawText(fit(addr, regular, 8.5, inner), { x: L, y: fy, size: 8.5, font: regular, color: INK });
  fy -= 16;
  page.drawText('CONFIDENTIALITY NOTICE', { x: L, y: fy, size: 7.5, font: bold, color: MUTED });
  fy -= 11;
  for (const line of wrap(c.settings.confidentiality, regular, 7.5, inner).slice(0, 8)) { page.drawText(line, { x: L, y: fy, size: 7.5, font: regular, color: MUTED }); fy -= 9.5; }
  page.drawText(`Ref. ${refLabel(c.refNo)}`, { x: R - regular.widthOfTextAtSize(`Ref. ${refLabel(c.refNo)}`, 7.5), y: 36, size: 7.5, font: regular, color: SILVER });
  return doc.save();
}

/** Join the cover sheet and documents, in order, into the one PDF that is transmitted. */
export async function combine(parts: Uint8Array[]) {
  const out = await PDFDocument.create();
  out.setTitle('Fax'); out.setProducer('Momentum Fax Centre'); out.setCreator('Momentum Fax Centre');
  for (const bytes of parts) {
    const src = await PDFDocument.load(bytes);
    for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(scrub(p));
  }
  const pages = out.getPageCount();
  if (!pages) fail(400, 'Add a document or a cover message before sending.');
  if (pages > MAX_FAX_PAGES) fail(413, `A fax can have up to ${MAX_FAX_PAGES} pages; this one has ${pages}.`);
  const pdf = await out.save();
  if (pdf.length > MAX_FINAL_BYTES) fail(413, 'The combined fax is too large (over 45 MB). Reduce image quality or split it into two faxes.');
  return { pdf, pages };
}

/** Pages in a stored PDF (received faxes). */
export async function countPages(bytes: Uint8Array) {
  try { return (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPageCount(); } catch { return 0; }
}

/* ---------------- Transmission confirmation ---------------- */
export type ConfirmationInput = {
  settings: FaxSettings; refNo: number; direction: 'out' | 'in'; status: string; result: string; organization: string; attention: string;
  fromNumber: string; toNumber: string; senderName: string; subject: string; fileNo: string; pagesExpected: number; finalHash: string;
  attempts: { attempt: number; providerRef: string | null; status: string; submittedAt: string; startedAt: string | null; completedAt: string | null; pagesSent: number | null; durationSecs: number | null; failureReason: string; requestedBy: string }[];
  generatedAt: string;
};

/** A confirmation PDF built only from recorded carrier results. Anything the carrier didn't report says so. */
export async function confirmationPdf(c: ConfirmationInput) {
  const doc = await PDFDocument.create();
  doc.setTitle(`Fax confirmation ${refLabel(c.refNo)}`); doc.setProducer('Momentum Fax Centre');
  const [regular, bold] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold)];
  let page = doc.addPage(LETTER);
  const L = 54, R = LETTER[0] - 54, inner = R - L;
  let y = LETTER[1] - 60;
  const NA = 'Not reported by the carrier';
  const newPageIfNeeded = (need: number) => { if (y - need < 60) { page = doc.addPage(LETTER); y = LETTER[1] - 60; } };
  const kv = (k: string, v: string) => {
    newPageIfNeeded(16);
    page.drawText(k, { x: L, y, size: 9, font: bold, color: MUTED });
    const lines = wrap(v || NA, regular, 10, inner - 170);
    for (const line of lines) { page.drawText(line, { x: L + 170, y, size: 10, font: regular, color: v ? INK : MUTED }); y -= 13; }
    y -= 3;
  };

  page.drawText(pdfSafe(c.settings.firmName), { x: L, y, size: 13, font: bold, color: PURPLE });
  y -= 26;
  page.drawText('FAX TRANSMISSION CONFIRMATION', { x: L, y, size: 18, font: bold, color: PURPLE });
  y -= 14;
  page.drawRectangle({ x: L, y, width: inner, height: 2, color: PURPLE });
  y -= 24;
  const ok = c.status === 'Delivered';
  page.drawText(pdfSafe(`Result: ${c.result}`), { x: L, y, size: 12, font: bold, color: ok ? rgb(0.1, 0.45, 0.2) : RED });
  y -= 24;

  kv('Momentum reference', refLabel(c.refNo));
  kv('Direction', c.direction === 'out' ? 'Outgoing' : 'Incoming');
  kv(c.direction === 'out' ? 'Sent by' : 'Assigned to', c.senderName);
  kv('From number', displayNumber(c.fromNumber));
  kv('To number', displayNumber(c.toNumber));
  kv(c.direction === 'out' ? 'Recipient' : 'Sender', c.organization + (c.attention ? ` (Attention: ${c.attention})` : ''));
  kv('Subject', c.subject);
  kv('File no.', c.fileNo || '—');
  kv('Pages expected', String(c.pagesExpected || ''));
  kv('Document fingerprint (SHA-256)', c.finalHash);
  y -= 8;

  for (const a of c.attempts) {
    newPageIfNeeded(120);
    page.drawRectangle({ x: L, y: y + 4, width: inner, height: 0.75, color: SILVER });
    y -= 12;
    page.drawText(`Attempt ${a.attempt}${a.requestedBy ? ` (requested by ${pdfSafe(a.requestedBy)})` : ' (automatic retry)'}`, { x: L, y, size: 10.5, font: bold, color: INK });
    y -= 18;
    kv('Carrier reference', a.providerRef ?? '');
    kv('Carrier result', a.status);
    kv('Submitted', torontoDateTime(a.submittedAt));
    kv('Transmission started', torontoDateTime(a.startedAt));
    kv('Transmission ended', torontoDateTime(a.completedAt));
    kv('Pages transmitted', a.pagesSent === null ? '' : `${a.pagesSent} of ${c.pagesExpected}`);
    kv('Duration', a.durationSecs === null ? '' : `${a.durationSecs} seconds`);
    if (a.failureReason) kv('Failure reason', a.failureReason);
  }
  if (!c.attempts.length) kv('Attempts', 'No transmission attempts recorded.');

  newPageIfNeeded(70);
  y -= 10;
  for (const line of wrap(`Generated by Momentum on ${torontoDateTime(c.generatedAt)} from the carrier’s recorded results. Fields the carrier did not report are marked as such and are never filled in. A successful transmission is not, by itself, proof of legally effective service.`, regular, 8, inner)) {
    page.drawText(line, { x: L, y, size: 8, font: regular, color: MUTED }); y -= 10;
  }
  return doc.save();
}
