import { useEffect, useState } from 'react';
import { call } from '../api/incident';
import { KIND_NAMES, Photo } from '../components/IncidentTools';
import type { FeedItem } from '../components/IncidentTools';
import './incident.css';

interface History {
  name: string;
  startedAt: number;
  endedAt: number;
  intact: boolean;/**false when the saved file was changed */
  people: Array<{ id: string; name: string; role: string; joinedAt: number; leftAt: number | null }>;
  lines: FeedItem[];
}

const when=(at: number) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });

/** read-only record of a closed incident */
export function HistoryPage() {
  const [history, setHistory]=useState<History | null>(null);
  const [error, setError]=useState('');
  const [moves, setMoves]=useState(false);

  useEffect(() => {
    call<History>('/history').then(setHistory).catch((err) => setError((err as Error).message));
  }, []);

  if (error) return <main className="history"><h1>History</h1><div role="alert">{error}</div></main>;
  if (!history) return <main className="history"><p>Loading…</p></main>;
  const marks=new Map(history.lines.flatMap((l) => (l.type === 'mark' ? [[l.id, l.label] as const] : [])));

  function text(l: FeedItem) {
    if (l.type === 'note' || l.type === 'move') return l.text;
    if (l.type === 'unmark') return `${l.by} removed ${l.label}`;
    if (l.type === 'mark') return `${l.by} marked ${l.label} (${KIND_NAMES[l.kind]}) at ${l.points.map((p) => `${p[1].toFixed(5)}, ${p[0].toFixed(5)}`).join(' / ')}`;
    return (
      <>
        <strong>{l.by}</strong> to {l.to.length > 0 ? l.to.join(', ') : 'everyone'}{l.urgent && ', urgent'}{l.about && `, about ${marks.get(l.about) ?? l.about}`}
        <div className="message-text">{l.text}</div>
        {l.photo && <Photo id={l.id} />}
      </>
    );
  }

  return (
    <main className="history">
      <h1>{history.name}</h1>
      <p>Started {when(history.startedAt)}<br />Ended {when(history.endedAt)}</p>
      <p role="status" className={history.intact ? 'record-ok' : 'record-bad'}>{history.intact ? 'Record check passed: nothing was changed after saving' : 'Warning: this record was changed after saving'}</p>
      <section className="panel" aria-label="Who took part">
        <h2>Who took part ({history.people.length})</h2>
        {history.people.map((p) => (
          <div key={p.id}>{p.name}{p.role === 'owner' ? ' (owner)' : ''}: joined {when(p.joinedAt)}, {p.leftAt ? `left ${when(p.leftAt)}` : 'stayed until the end'}</div>
        ))}
      </section>
      <section className="panel" aria-label="Timeline">
        <h2>Timeline</h2>
        <label><input type="checkbox" checked={moves} onChange={(e) => setMoves(e.target.checked)} /> Show movements</label>
        <ol className="feed">
          {history.lines.filter((l) => moves || l.type !== 'move').map((l) => (
            <li key={l.seq} data-type={l.type} data-seq={l.seq}><time dateTime={new Date(l.at).toISOString()}>{when(l.at)}</time><div>{text(l)}</div></li>
          ))}
        </ol>
      </section>
    </main>
  );
}
