import { useState } from 'react';
import { BLOCK_TYPES, CONSENT_BASES, REVIEW_BASES, type Block, type EmailBrandInfo } from '../../shared/email';
import { api } from '../api';
import { Empty, Loaded, Modal, useLoad, useToast, type Field } from '../ui';

export type BrandInfo = EmailBrandInfo & { frequencyDays: number; licenseeIds: string[]; rev: number };
export const n = (x: number) => (x ?? 0).toLocaleString('en-CA');

/** The email brands this person can use (Marketing plus the brand's division). */
export function useBrands() {
  return useLoad(() => api.get<{ brands: BrandInfo[]; canSend: boolean }>('/api/email/brands'), []);
}
export const nameOf = (brands: BrandInfo[] | undefined, id: string) => brands?.find(b => b.id === id)?.name ?? id;

export function BrandSelect({ brands, value, onChange, disabled }: { brands: BrandInfo[]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return <select aria-label="Brand" value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>{brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select>;
}

const isReview = (v: Record<string, unknown>) => REVIEW_BASES.includes(String(v.basis));
/** Consent basis and the evidence each basis needs (CASL). */
export const consentFields: Field[] = [
  { k: 'basis', l: 'Consent basis', t: 'select', req: true, blank: false, full: true, o: CONSENT_BASES.map(b => [b.id, b.label] as [string, string]) },
  { k: 'consentDate', l: 'Date consent was given (or address obtained)', t: 'date', req: true },
  { k: 'consentSource', l: 'How they gave it (evidence)', req: true, full: true, t: 'textarea', rows: 2, help: 'For example: website sign-up form; business card at the CBPLA conference; agreed by phone with Jomel, script v2.' },
  { k: 'requestWording', l: 'Exact wording of the consent request', t: 'textarea', rows: 2, full: true, when: v => String(v.basis).startsWith('express'), help: 'Optional but recommended: what they said yes to.' },
  { k: 'sourceUrl', l: 'Link to the page where the address is published', t: 'url', full: true, when: v => v.basis === 'implied_published', req: true },
  { k: 'noSolicitationChecked', l: 'No-solicitation check', t: 'check', full: true, when: v => v.basis === 'implied_published', cl: 'I checked the page doesn’t say they don’t want unsolicited email' },
  { k: 'relevanceNote', l: 'How your emails relate to their business role', full: true, when: isReview, req: true, help: 'For example: insurance-risk updates relevant to adjusters. A reviewer approves this before anything is sent.' },
];
export const consentBody = (v: Record<string, any>) => ({
  basis: v.basis, consentDate: v.consentDate, consentSource: v.consentSource ?? '', requestWording: v.requestWording ?? '', sourceUrl: v.sourceUrl ?? '',
  noSolicitationChecked: !!v.noSolicitationChecked, relevanceNote: v.relevanceNote ?? '',
});

/* ---------------- Block editor ---------------- */
const LABELS: Record<Block['type'], string> = { heading: 'Heading', text: 'Text', image: 'Image', button: 'Button', divider: 'Divider', spacer: 'Space' };
const blank = (t: Block['type']): Block =>
  t === 'heading' ? { type: 'heading', text: 'Heading', level: 1 } : t === 'text' ? { type: 'text', md: 'Write here. **Bold**, *italic* and [links](https://…) work.' }
    : t === 'image' ? { type: 'image', url: 'https://', alt: '' } : t === 'button' ? { type: 'button', text: 'Read more', url: 'https://' } : t === 'divider' ? { type: 'divider' } : { type: 'spacer', height: 16 };
export const STARTER_BLOCKS: Block[] = [
  { type: 'heading', text: 'Hello {{first_name|there}},', level: 1 },
  { type: 'text', md: 'Write your message here. Keep it personal and useful: a few short paragraphs read better than one long one.' },
  { type: 'button', text: 'Read more', url: 'https://example.com' },
  { type: 'text', md: 'Warmly,\nThe team' },
];

export type Asset = { id: string; brand: string; name: string; contentType: string; width: number; height: number; size: number; alt: string; source: string; url: string; createdAt: string; createdByName: string | null; createdBy: string };

/** Upload one image to a brand's library. Canva: Share › Download as PNG or JPG, then upload here. */
export async function uploadAsset(brand: string, file: File, opts: { alt?: string; canva?: boolean } = {}) {
  return api.upload<{ id: string; url: string; duplicate?: boolean }>(`/api/email/assets?brand=${brand}&name=${encodeURIComponent(file.name.replace(/\.[a-z]+$/i, ''))}&alt=${encodeURIComponent(opts.alt ?? '')}${opts.canva ? '&source=canva' : ''}`, file);
}

/** Pick an image from the brand's library, or upload a new one. */
export function AssetPicker({ brand, onPick, onClose }: { brand: string; onPick: (a: { url: string; alt: string; width: number }) => void; onClose: () => void }) {
  const toast = useToast();
  const list = useLoad(() => api.get<{ assets: Asset[] }>(`/api/email/assets?brand=${brand}`), [brand]);
  const [busy, setBusy] = useState(false), [canva, setCanva] = useState(false);
  return (
    <Modal title="Choose an image" onClose={onClose}>
      <div className="toolbar" style={{ gap: 8 }}>
        <label className="btn sm primary" style={{ cursor: 'pointer' }}>{busy ? 'Uploading…' : 'Upload image'}<input type="file" accept="image/png,image/jpeg,image/gif" className="sr" disabled={busy}
          onChange={async e => { const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; setBusy(true); try { await uploadAsset(brand, file, { canva }); list.reload(); } catch (x) { toast((x as Error).message); } finally { setBusy(false); } }} /></label>
        <label className="chk"><input type="checkbox" checked={canva} onChange={e => setCanva(e.target.checked)} /> Exported from Canva</label>
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>PNG, JPG or GIF up to 5 MB; 600–1200 px wide works best. Location and camera details are removed. Images are public once used in an email, so use marketing images only, never client documents.</p>
      <Loaded state={list}>{x => !x.assets.length ? <Empty>No images yet.</Empty> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 10 }}>
          {x.assets.map(a => (
            <button key={a.id} type="button" className="card" style={{ margin: 0, padding: 6, cursor: 'pointer', textAlign: 'left' }} onClick={() => { onPick({ url: a.url, alt: a.alt, width: a.width }); onClose(); }}>
              <img src={new URL(a.url).pathname} alt={a.alt} style={{ width: '100%', height: 90, objectFit: 'contain', background: '#f4f2f5' }} />
              <div style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
              <div className="muted" style={{ fontSize: 11 }}>{a.width}×{a.height}</div>
            </button>
          ))}
        </div>
      )}</Loaded>
    </Modal>
  );
}

export function BlockEditor({ blocks, onChange, disabled, brand }: { blocks: Block[]; onChange: (b: Block[]) => void; disabled?: boolean; brand?: string | null }) {
  const [picking, setPicking] = useState<number | null>(null);
  const set = (i: number, b: Block) => onChange(blocks.map((x, j) => (j === i ? b : x)));
  const move = (i: number, d: number) => { const j = i + d; if (j < 0 || j >= blocks.length) return; const c = [...blocks]; [c[i], c[j]] = [c[j], c[i]]; onChange(c); };
  return (
    <div className="blocks">
      {blocks.map((b, i) => (
        <div key={i} className="card" style={{ margin: '0 0 8px', padding: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <strong style={{ fontSize: 12.5 }}>{LABELS[b.type]}</strong>
            {!disabled && <span style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="btn sm ghost" aria-label="Move up" onClick={() => move(i, -1)} disabled={i === 0}>↑</button>
              <button type="button" className="btn sm ghost" aria-label="Move down" onClick={() => move(i, 1)} disabled={i === blocks.length - 1}>↓</button>
              <button type="button" className="btn sm ghost" aria-label="Remove block" onClick={() => onChange(blocks.filter((_, j) => j !== i))}>✕</button>
            </span>}
          </div>
          {b.type === 'heading' && <div style={{ display: 'flex', gap: 6 }}>
            <input aria-label="Heading text" value={b.text} disabled={disabled} maxLength={300} onChange={e => set(i, { ...b, text: e.target.value })} style={{ flex: 1, minWidth: 0 }} />
            <select aria-label="Heading size" value={b.level ?? 1} disabled={disabled} onChange={e => set(i, { ...b, level: Number(e.target.value) as 1 | 2 | 3 })} style={{ width: 'auto', flex: 'none' }}><option value={1}>Large</option><option value={2}>Medium</option><option value={3}>Small</option></select>
          </div>}
          {b.type === 'text' && <textarea aria-label="Text" rows={4} value={b.md} disabled={disabled} onChange={e => set(i, { ...b, md: e.target.value })} style={{ width: '100%' }} />}
          {b.type === 'image' && <div className="fgrid">
            <div className="field full"><label>Image link (https://)</label><div style={{ display: 'flex', gap: 6 }}><input value={b.url} disabled={disabled} onChange={e => set(i, { ...b, url: e.target.value })} style={{ flex: 1, minWidth: 0 }} />{brand && !disabled && <button type="button" className="btn sm" onClick={() => setPicking(i)}>Library</button>}</div></div>
            <div className="field"><label>Alt text (required)</label><input value={b.alt} disabled={disabled} maxLength={300} onChange={e => set(i, { ...b, alt: e.target.value })} /></div>
            <div className="field"><label>Link when clicked (optional)</label><input value={b.link ?? ''} disabled={disabled} onChange={e => set(i, { ...b, link: e.target.value || undefined })} /></div>
          </div>}
          {b.type === 'button' && <div className="fgrid">
            <div className="field"><label>Button text</label><input value={b.text} disabled={disabled} maxLength={100} onChange={e => set(i, { ...b, text: e.target.value })} /></div>
            <div className="field"><label>Link (https://)</label><input value={b.url} disabled={disabled} onChange={e => set(i, { ...b, url: e.target.value })} /></div>
          </div>}
          {b.type === 'spacer' && <input aria-label="Space in pixels" type="number" min={4} max={80} value={b.height ?? 16} disabled={disabled} onChange={e => set(i, { ...b, height: Number(e.target.value) || 16 })} />}
        </div>
      ))}
      {!disabled && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {BLOCK_TYPES.map(t => <button key={t} type="button" className="btn sm" onClick={() => onChange([...blocks, blank(t)])}>+ {LABELS[t]}</button>)}
      </div>}
      {picking !== null && brand && <AssetPicker brand={brand} onClose={() => setPicking(null)} onPick={a => { const b = blocks[picking]; if (b?.type === 'image') set(picking, { ...b, url: a.url, alt: b.alt || a.alt, width: Math.min(536, a.width) }); }} />}
      <p className="muted" style={{ fontSize: 12 }}>Personalise with {'{{first_name|there}}'}, {'{{organization}}'}, {'{{job_title}}'}, {'{{province}}'} or a custom field such as {'{{custom.renewal_date|soon}}'}.</p>
      <p className="muted" style={{ fontSize: 12 }}>The footer with the legal name, postal address, contact line, unsubscribe and preference links is always added and can’t be removed.</p>
    </div>
  );
}
