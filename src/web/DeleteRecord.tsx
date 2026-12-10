import { useState } from 'react';
import { api } from './api';
import { isOwner, useSession } from './session';
import { Modal, useToast } from './ui';

type Preview = { noun: string; label: string; alsoDeleted: { what: string; count: number }[]; unlinked: { what: string; count: number }[] };

/**
 * "Delete permanently", shown to Jasmine only (everyone else archives). Before anything goes it lists what else would be
 * deleted with the record and what would only lose its link. `type` is a record type the server knows (see routes/records.ts).
 */
export function DeleteRecord({ type, id, onDone, small = true }: { type: string; id: string; onDone: () => void; small?: boolean }) {
  const { me } = useSession();
  const toast = useToast();
  const [open, setOpen] = useState(false), [preview, setPreview] = useState<Preview | null>(null), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  if (!isOwner(me)) return null;

  const start = async () => {
    setOpen(true); setPreview(null); setErr('');
    try { setPreview(await api.get<Preview>(`/api/records/${type}/${encodeURIComponent(id)}/preview`)); } catch (e) { setErr((e as Error).message); }
  };
  const close = () => { if (!busy) setOpen(false); };
  const confirm = async () => {
    setBusy(true);
    try { await api.del(`/api/records/${type}/${encodeURIComponent(id)}`); setBusy(false); setOpen(false); toast(`${cap(preview!.noun)} deleted.`); onDone(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <>
      <button type="button" className={`btn ${small ? 'sm ' : ''}danger-ghost`} onClick={start}>Delete permanently</button>
      {open && <Modal title={preview ? `Delete this ${preview.noun}?` : 'Delete permanently'} size="narrow" onClose={close} footer={<>
        <button type="button" className="btn ghost" onClick={close}>Cancel</button>
        {preview && <button type="button" className="btn danger-solid" disabled={busy} onClick={confirm}>{busy ? 'Deleting…' : 'Delete permanently'}</button>}
      </>}>
        {!preview && !err && <p style={{ marginTop: 0 }}>Checking what this would delete…</p>}
        {preview && <>
          <p style={{ marginTop: 0 }}><b>{preview.label || `This ${preview.noun}`}</b> will be permanently deleted. This can’t be undone.</p>
          {preview.alsoDeleted.length > 0 && <><p style={{ marginBottom: 4 }}>Also deleted with it:</p>
            <ul className="del-list">{preview.alsoDeleted.map(x => <li key={x.what}>{x.count} {x.what}</li>)}</ul></>}
          {preview.unlinked.length > 0 && <><p style={{ marginBottom: 4 }}>Kept, but no longer linked to it:</p>
            <ul className="del-list">{preview.unlinked.map(x => <li key={x.what}>{x.count} {x.what}</li>)}</ul></>}
          <p className="muted" style={{ marginBottom: 0 }}>The delete is recorded in Momentum’s activity log.</p>
        </>}
        {err && <p className="err" role="alert" style={{ marginBottom: 0 }}>{err}</p>}
      </Modal>}
    </>
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
