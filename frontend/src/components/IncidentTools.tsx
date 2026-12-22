import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { call, newId, photoUrl } from '../api/incident';
import { useTelemetryStore } from '../store/telemetry.store';
import type { MapMark } from '../store/telemetry.store';

interface Base {
  seq: number;
  at: number;
  by: string;
  byId: string;
}
interface Message extends Base {
  type: 'message';
  id: string;
  text: string;
  to: string[];/**names, empty means everyone */
  urgent: boolean;
  about: string;/**mark id or drone name */
  photo: boolean;
}
interface Mark extends Base, MapMark {
  type: 'mark';
}
export type FeedItem=Message | Mark | (Base & { type: 'unmark'; id: string; label: string }) | (Base & { type: 'note'; text: string })
  | (Base & { type: 'move'; text: string });

export const KIND_NAMES: Record<string, string>={ incident: 'Where the incident is', 'no-go': 'No-go', meeting: 'Meeting point', other: 'Other' };
const PHOTO_MAX=1280;/**longest side in pixels, small enough for weak network */
const time=(at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** marks that are still valid */
function activeMarks(feed: FeedItem[]): Mark[] {
  const removed=new Set(feed.flatMap((f) => (f.type === 'unmark' ? [f.id] : [])));
  return feed.filter((f): f is Mark => f.type === 'mark' && !removed.has(f.id));
}

const middle=(points: number[][]) => [0, 1].map((i) => points.reduce((sum, p) => sum + p[i], 0) / points.length);

/** make photo small before sending */
async function shrink(file: File): Promise<string> {
  const image=await createImageBitmap(file);
  const scale=Math.min(1, PHOTO_MAX / Math.max(image.width, image.height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.round(image.width * scale);
  canvas.height=Math.round(image.height * scale);
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.75);
}

export function Photo({ id }: { id: string }) {
  const [url, setUrl]=useState('');
  const [failed, setFailed]=useState(false);
  useEffect(() => {
    let made='';
    photoUrl(id).then((u) => {
      made=u;
      setUrl(u);
    }).catch(() => setFailed(true));
    return () => URL.revokeObjectURL(made);
  }, [id]);
  if (failed) return <p>Photo did not load</p>;
  return url ? <img src={url} alt="Shared from the scene" className="message-photo" /> : <p>Loading photo…</p>;
}

/** urgent message on top until pressed OK */
export function UrgentBanner({ feed, me }: { feed: FeedItem[]; me: string }) {
  const [seen, setSeen]=useState(0);
  const urgent=feed.filter((f): f is Message => f.type === 'message' && f.urgent && f.byId !== me && f.seq > seen).pop();
  if (!urgent) return null;
  return (
    <div className="urgent" role="alert">
      <strong>{urgent.by}: {urgent.text}</strong>
      <button className="btn" onClick={() => setSeen(urgent.seq)}>OK</button>
    </div>
  );
}

/** what happened so far, and send new messages */
export function MessagesPanel({ feed, me, people }: { feed: FeedItem[]; me: string; people: Array<{ id: string; name: string }> }) {
  const [text, setText]=useState('');
  const [to, setTo]=useState<string[]>([]);
  const [about, setAbout]=useState('');
  const [urgent, setUrgent]=useState(false);
  const [photo, setPhoto]=useState('');
  const [status, setStatus]=useState<'' | 'sending' | string>('');
  const id=useRef(newId());/**same id until it is really sent */
  const list=useRef<HTMLOListElement>(null);
  const devices=useTelemetryStore((s) => s.devices);
  const goTo=useTelemetryStore((s) => s.goTo);
  const marks=activeMarks(feed);

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [feed.length]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (status === 'sending' || (!text.trim() && !photo)) return;
    setStatus('sending');
    try {
      await call('/message', { id: id.current, text, to, about, urgent, photo });
      id.current=newId();
      setText('');
      setPhoto('');
      setAbout('');
      setUrgent(false);
      setStatus('');
    } catch {
      setStatus('Not sent. Your message is kept, press Send again.');
    }
  }

  /** what the message is about, click moves the map there */
  function aboutLabel(value: string) {
    const mark=feed.find((f): f is Mark => f.type === 'mark' && f.id === value);
    if (!mark) return <span className="muted">About {value}</span>;
    return <button type="button" className="link-button" onClick={() => goTo(middle(mark.points))}>About {mark.label}</button>;
  }

  function line(f: FeedItem) {
    if (f.type === 'note' || f.type === 'move') return <span className="muted">{f.text}</span>;
    if (f.type === 'mark') return <span><strong>{f.by}</strong> marked <button type="button" className="link-button" onClick={() => goTo(middle(f.points))}>{f.label}</button> ({KIND_NAMES[f.kind]})</span>;
    if (f.type === 'unmark') return <span><strong>{f.by}</strong> removed {f.label}</span>;
    return (
      <>
        <strong>{f.byId === me ? 'You' : f.by}</strong>
        {f.to.length > 0 && <span className="pill">only to {f.to.join(', ')}</span>}
        {f.urgent && <span className="pill urgent-pill">urgent</span>}
        <div className="message-text">{f.text}</div>
        {f.photo && <Photo id={f.id} />}
        {f.about && aboutLabel(f.about)}
      </>
    );
  }

  return (
    <section className="panel" aria-label="Messages">
      <h2>What happened</h2>
      <ol className="feed" ref={list}>
        {feed.map((f) => <li key={f.seq} data-type={f.type}><time>{time(f.at)}</time><div>{line(f)}</div></li>)}
      </ol>
      <form onSubmit={send} className="composer">
        <textarea aria-label="Message" placeholder="Message" value={text} maxLength={500} rows={2} onChange={(e) => setText(e.target.value)} />
        <div className="composer-row" role="group" aria-label="Send to">
          <button type="button" className={`chip ${to.length === 0 ? 'on' : ''}`} aria-pressed={to.length === 0} onClick={() => setTo([])}>Everyone</button>
          {people.map((p) => (
            <button key={p.id} type="button" className={`chip ${to.includes(p.id) ? 'on' : ''}`} aria-pressed={to.includes(p.id)} onClick={() => setTo(to.includes(p.id) ? to.filter((x) => x !== p.id) : [...to, p.id])}>{p.name}</button>
          ))}
        </div>
        <div className="composer-row">
          <select aria-label="About" value={about} onChange={(e) => setAbout(e.target.value)}>
            <option value="">About…</option>
            {marks.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            {devices.filter((d) => d.type === 'drone').map((d) => <option key={d.id} value={d.name}>{d.name}</option>)}
          </select>
          <label className="chip">{photo ? 'Photo added' : 'Photo'}<input type="file" accept="image/*" hidden onChange={async (e) => {
            const file=e.target.files?.[0];
            e.target.value='';
            if (file) shrink(file).then(setPhoto).catch(() => setStatus('This photo cannot be opened'));
          }} /></label>
          <label className="chip"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> Urgent</label>
        </div>
        <button className="btn btn-primary" disabled={status === 'sending'}>{status === 'sending' ? 'Sending…' : 'Send'}</button>
        {status && status !== 'sending' && <div role="alert">{status}</div>}
      </form>
    </section>
  );
}

/** mark a place or area, and list them */
export function MarksPanel({ feed }: { feed: FeedItem[] }) {
  const { drawing, setDrawing, setMarks, goTo }=useTelemetryStore();
  const [label, setLabel]=useState('');
  const [kind, setKind]=useState('no-go');
  const [busy, setBusy]=useState(false);
  const [error, setError]=useState('');
  const id=useRef(newId());
  const marks=activeMarks(feed);

  /** the map draws what is in the store */
  useEffect(() => {
    setMarks(activeMarks(feed));
  }, [feed, setMarks]);
  useEffect(() => () => {
    setMarks([]);
    setDrawing(null);
  }, [setMarks, setDrawing]);

  const ready=drawing !== null && drawing.points.length >= (drawing.area ? 3 : 1);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !drawing || !ready) return;
    setBusy(true);
    try {
      await call('/mark', { id: id.current, kind, label, points: drawing.points });
      id.current=newId();
      setDrawing(null);
      setLabel('');
      setError('');
    } catch {
      setError('Not saved. Press Save again.');
    }
    setBusy(false);
  }

  async function remove(markId: string) {
    try {
      await call('/unmark', { id: markId });
      setError('');
    } catch {
      setError('Not removed. Try again.');
    }
  }

  return (
    <section className="panel" aria-label="Marks">
      <h2>Marked on the map ({marks.length})</h2>
      {marks.map((m) => (
        <div key={m.id} className="mark-row">
          <button className="link-button" onClick={() => goTo(middle(m.points))}>{m.label}</button>
          <span className={`pill mark-${m.kind}`}>{KIND_NAMES[m.kind]}</span>
          <button className="btn btn-small" aria-label={`Remove ${m.label}`} onClick={() => remove(m.id)}>Remove</button>
        </div>
      ))}
      {!drawing && (
        <div className="composer-row">
          <button className="btn btn-small" onClick={() => setDrawing({ area: false, points: [] })}>Mark place</button>
          <button className="btn btn-small" onClick={() => setDrawing({ area: true, points: [] })}>Mark area</button>
        </div>
      )}
      {drawing && (
        <form onSubmit={save} className="composer">
          <p role="status">{drawing.area ? `Tap the corners on the map: ${drawing.points.length} so far, 3 or more needed` : ready ? 'Place chosen. Tap again to move it.' : 'Tap the place on the map'}</p>
          <input aria-label="Name of the mark" placeholder="Name, like Tank 3" value={label} maxLength={80} required onChange={(e) => setLabel(e.target.value)} />
          <select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            {Object.entries(KIND_NAMES).map(([k, name]) => <option key={k} value={k}>{name}</option>)}
          </select>
          <div className="composer-row">
            <button className="btn btn-small btn-primary" disabled={!ready || busy}>Save</button>
            <button type="button" className="btn btn-small" onClick={() => setDrawing(null)}>Cancel</button>
          </div>
        </form>
      )}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
