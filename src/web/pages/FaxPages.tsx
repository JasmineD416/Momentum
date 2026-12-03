import { useEffect, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { api } from '../api';
import { Modal } from '../ui';

/**
 * Page editor for one document in a fax draft: thumbnails of every page, to reorder, rotate or leave pages out.
 * Loaded only when someone opens it (pdf.js is large). Page numbers refer to the document as uploaded.
 */
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

type Op = { p: number; r: 0 | 90 | 180 | 270 };
type Props = { faxId: string; doc: { id: string; fileName: string; sourcePages: number; pageOps: string | null }; onClose: () => void; onSaved: () => void };

export default function FaxPageEditor({ faxId, doc, onClose, onSaved }: Props) {
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [ops, setOps] = useState<Op[]>(() => (doc.pageOps ? JSON.parse(doc.pageOps) : Array.from({ length: doc.sourcePages }, (_, p) => ({ p, r: 0 }))));
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    (async () => {
      const res = await fetch(`/api/faxes/${faxId}/documents/${doc.id}`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error('The document couldn’t be loaded.');
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(await res.arrayBuffer()), isEvalSupported: false, enableXfa: false }).promise;
      for (let i = 1; i <= pdf.numPages && live; i++) {
        const page = await pdf.getPage(i);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: 150 / Math.max(base.width, base.height) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d')!, viewport: vp }).promise;
        const url = canvas.toDataURL('image/png');
        if (live) setThumbs(t => { const n = [...t]; n[i - 1] = url; return n; });
      }
      await pdf.destroy();
    })().catch(e => live && setErr((e as Error).message));
    return () => { live = false; };
  }, [faxId, doc.id]);

  const removed = Array.from({ length: doc.sourcePages }, (_, p) => p).filter(p => !ops.some(o => o.p === p));
  const move = (i: number, d: -1 | 1) => setOps(o => { const n = [...o]; [n[i], n[i + d]] = [n[i + d], n[i]]; return n; });
  const rotate = (i: number) => setOps(o => o.map((x, j) => (j === i ? { ...x, r: ((x.r + 90) % 360) as Op['r'] } : x)));
  const drop = (i: number) => setOps(o => o.filter((_, j) => j !== i));
  const putBack = (p: number) => setOps(o => [...o, { p, r: 0 as const }].sort((a, b) => a.p - b.p));
  const save = async () => {
    if (!ops.length) return setErr('Keep at least one page, or remove the whole document.');
    setBusy(true); setErr('');
    try { await api.post(`/api/faxes/${faxId}/documents/${doc.id}/pages`, { ops }); onSaved(); onClose(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <Modal title={`Pages: ${doc.fileName}`} onClose={onClose} footer={<>
      <button className="btn ghost" onClick={() => setOps(Array.from({ length: doc.sourcePages }, (_, p) => ({ p, r: 0 })))}>Reset</button>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : `Save (${ops.length} page${ops.length === 1 ? '' : 's'})`}</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>Pages are sent in this order. Rotate a page that’s sideways, or leave out pages that shouldn’t go. The original file isn’t changed.</p>
      <div className="page-grid">{ops.map((o, i) => (
        <figure key={`${o.p}-${i}`} className="page-card">
          <div className="thumb">{thumbs[o.p] ? <img src={thumbs[o.p]} alt={`Page ${o.p + 1}`} style={{ transform: `rotate(${o.r}deg)` }} /> : <span className="muted">Loading…</span>}</div>
          <figcaption>Page {o.p + 1}{o.r ? ` · ${o.r}°` : ''}</figcaption>
          <div className="page-acts">
            <button className="btn sm ghost" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move page ${o.p + 1} earlier`}>←</button>
            <button className="btn sm ghost" onClick={() => rotate(i)} aria-label={`Rotate page ${o.p + 1}`}>⟳</button>
            <button className="btn sm ghost" onClick={() => drop(i)} aria-label={`Leave out page ${o.p + 1}`}>✕</button>
            <button className="btn sm ghost" disabled={i === ops.length - 1} onClick={() => move(i, 1)} aria-label={`Move page ${o.p + 1} later`}>→</button>
          </div>
        </figure>
      ))}</div>
      {removed.length > 0 && <><h4 className="fax-h4">Left out</h4><div className="page-grid">{removed.map(p => (
        <figure key={p} className="page-card out"><div className="thumb">{thumbs[p] ? <img src={thumbs[p]} alt={`Page ${p + 1}`} /> : null}</div><figcaption>Page {p + 1}</figcaption>
          <div className="page-acts"><button className="btn sm" onClick={() => putBack(p)}>Put back</button></div></figure>
      ))}</div></>}
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}
