import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { freshnessOf } from '@cockpit/protocol';
import { DronePanel, FreshLabel, LiveMap, useClock, useLiveDrones } from '../components/LivePicture';
import { Closed, KEY, call, pastIncidents, rememberIncident } from '../api/incident';
import { MarksPanel, MessagesPanel, UrgentBanner } from '../components/IncidentTools';
import type { FeedItem } from '../components/IncidentTools';
import { useTelemetryStore } from '../store/telemetry.store';
import './incident.css';

interface Person {
  id: string;
  name: string;
  role: 'owner' | 'participant';
  left: boolean;
  connected: boolean;
  place: { latitude: number; longitude: number; ageMs: number } | null;
}

interface IncidentView {
  id: string;
  name: string;
  runningMs: number;
  participants: Person[];
  me: string;/**my participant id */
  feed: FeedItem[];/**new lines since last time */
  lastSeq: number;
}

const LINK='incident-link';
const inputStyle={ width: '100%', padding: 12, fontSize: 16, borderRadius: 6, border: '1px solid var(--outline-secondary)', background: 'var(--bg-level-2)', color: 'var(--text-1)' };

/** centered box, fits phone and desktop */
function Box({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main style={{ maxWidth: 440, margin: '0 auto', padding: 16 }}>
      <h1 style={{ fontSize: 22 }}>{title}</h1>
      <div className="panel" style={{ display: 'grid', gap: 12, padding: 16 }}>{children}</div>
    </main>
  );
}

/** operator starts incident */
export function StartPage() {
  const navigate=useNavigate();
  const [name, setName]=useState('');
  const [ownerName, setOwnerName]=useState('');
  const past=pastIncidents();
  const [busy, setBusy]=useState(false);
  const [error, setError]=useState('');

  async function start(e: FormEvent) {
    e.preventDefault();
    if (busy) return;/**stop double click */
    setBusy(true);
    setError('');
    try {
      const res=await call<{ linkCode: string; key: string }>('', { name, ownerName });
      sessionStorage.setItem(KEY, res.key);
      rememberIncident({ name, key: res.key, startedAt: Date.now() });
      sessionStorage.setItem(LINK, `${window.location.origin}/join/${res.linkCode}`);
      navigate('/incident');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Box title="Start an incident">
      <form onSubmit={start} style={{ display: 'grid', gap: 12 }}>
        <label>What is happening?<input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} /></label>
        <label>Your name<input style={inputStyle} value={ownerName} onChange={(e) => setOwnerName(e.target.value)} required maxLength={80} /></label>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Starting…' : 'Start incident'}</button>
      </form>
      {error && <div role="alert">{error}</div>}
      {past.length > 0 && <h2>Incidents you started</h2>}
      {past.map((i) => (
        <Link key={i.key} to="/history" onClick={() => sessionStorage.setItem(KEY, i.key)}>{i.name}, {new Date(i.startedAt).toLocaleString()}</Link>
      ))}
    </Box>
  );
}

/** outsider opens link and types name */
export function JoinPage() {
  const navigate=useNavigate();
  const { linkCode }=useParams();
  const [name, setName]=useState('');
  const [busy, setBusy]=useState(false);
  const [error, setError]=useState('');
  const [attemptId]=useState(() => `${Date.now()}-${Math.random()}`);/**same id on retry, so join once */

  async function join(e: FormEvent) {
    e.preventDefault();
    if (busy) return;/**stop double click */
    setBusy(true);
    setError('');
    try {
      const res=await call<{ key: string }>('/join', { linkCode, name, attemptId });
      sessionStorage.setItem(KEY, res.key);
      sessionStorage.removeItem(LINK);
      navigate('/incident');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Box title="Join the incident">
      <form onSubmit={join} style={{ display: 'grid', gap: 12 }}>
        <label>Your name<input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoFocus /></label>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Joining…' : 'Join'}</button>
      </form>
      {error && <div role="alert">{error}</div>}
    </Box>
  );
}

/** time like 0:12:05 */
function clockText(ms: number): string {
  const s=Math.max(0, Math.floor(ms / 1000));
  const two=(n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** simulated position: slow walk near the drones, test can set its own */
function myPlace(me: string) {
  const fixed=sessionStorage.getItem('test-place');
  if (fixed) return JSON.parse(fixed) as { latitude: number; longitude: number };
  const n=[...me].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 1000, 7);/**different start for each person */
  const angle=n + Date.now() / 60_000;
  return { latitude: 18.5595 + (n % 10) * 0.00025 + Math.sin(angle) * 0.0004, longitude: 73.693 + (n % 7) * 0.0009 + Math.cos(angle) * 0.0004 };
}

/** incident page */
export function IncidentPage() {
  const [closed, setClosed]=useState('');
  if (closed) return <Box title={closed}><p>You no longer have live access.</p>{sessionStorage.getItem(LINK) && <Link to="/history">Open the history</Link>}</Box>;
  return <LiveIncident onClosed={setClosed} />;
}

/** live incident: map, people and drones */
function LiveIncident({ onClosed }: { onClosed: (reason: string) => void }) {
  const [incident, setIncident]=useState<IncidentView | null>(null);
  const [feed, setFeed]=useState<FeedItem[]>([]);
  const [loadedAt, setLoadedAt]=useState(0);
  const [error, setError]=useState('');
  const [copied, setCopied]=useState(false);
  const [asking, setAsking]=useState(false);/**confirm inside the page, a browser popup freezes live data */
  const setPeople=useTelemetryStore((s) => s.setPeople);
  const { now, connected }=useClock();
  const link=sessionStorage.getItem(LINK);
  useLiveDrones(sessionStorage.getItem(KEY) ?? '');

  useEffect(() => {
    let stopped=false;
    let me='';
    let since=0;
    let busy=false;
    async function load() {
      if (busy) return;/**one request at a time */
      busy=true;
      try {
        const data=await call<IncidentView>('/here', { since, ...(me ? myPlace(me) : {}) });
        if (stopped) return;
        since=data.lastSeq;
        if (data.feed.length > 0) setFeed((old) => [...old, ...data.feed.filter((f) => !old.some((o) => o.seq === f.seq))]);/**never show a line twice */
        me=data.me;
        const at=Date.now();
        setIncident(data);
        setLoadedAt(at);
        setError('');
        setPeople(data.participants.flatMap((p) => (p.place && !p.left ? [{ id: p.id, name: p.name, latitude: p.place.latitude, longitude: p.place.longitude, updatedAt: at - p.place.ageMs, connected: p.connected }] : [])));
      } catch (err) {
        if (stopped) return;
        if (err instanceof Closed) onClosed(err.message);
        else setError('no connection to the server');
      } finally {
        busy=false;
      }
    }
    void load();
    const timer=setInterval(load, 1500);
    return () => {
      stopped=true;
      clearInterval(timer);
      setPeople([]);
    };
  }, [onClosed, setPeople]);

  async function copy() {
    await navigator.clipboard.writeText(link ?? '');
    setCopied(true);
  }

  /** leave or end, then close page */
  async function finish(path: '/leave' | '/end') {
    try {
      await call(path, {});
      onClosed(path === '/end' ? 'This incident has ended' : 'You left this incident');
    } catch (err) {
      if (err instanceof Closed) onClosed(err.message);
      else setError((err as Error).message);
    }
  }

  const sinceLoad=now - loadedAt;
  const isOwner=incident?.participants.find((p) => p.id === incident.me)?.role === 'owner';
  const others=incident?.participants.filter((p) => !p.left && p.id !== incident.me) ?? [];
  const here=incident?.participants.filter((p) => !p.left) ?? [];

  return (
    <div className="incident">
      <header className="incident-top">
        <h1>{incident?.name ?? 'Incident'}</h1>
        {incident && <span>Active · {clockText(incident.runningMs + sinceLoad)}</span>}
        {link && <button className="btn btn-small" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>}
        {incident && !asking && <button className={`btn btn-small ${isOwner ? 'btn-danger' : ''}`} onClick={() => setAsking(true)}>{isOwner ? 'End incident' : 'Leave'}</button>}
        {asking && (
          <div className="incident-confirm" role="group" aria-label="Confirm">
            <span>{isOwner ? 'End for everyone?' : 'Leave this incident?'}</span>
            <button className="btn btn-small btn-danger" onClick={() => finish(isOwner ? '/end' : '/leave')}>Yes</button>
            <button className="btn btn-small" onClick={() => setAsking(false)}>No</button>
          </div>
        )}
      </header>
      <LiveMap />
      <UrgentBanner feed={feed} me={incident?.me ?? ''} />
      <aside className="incident-side">
        {error && <div role="alert" className="incident-warning">Not updating: {error}</div>}
        {incident && (
          <section className="panel" aria-label="People">
            <h2>People ({here.length})</h2>
            <ul className="device-list">
              {incident.participants.map((p) => {
                const ageMs=p.place ? p.place.ageMs + Math.max(0, sinceLoad) : null;
                const state=freshnessOf({ updatedAt: ageMs === null ? null : now - ageMs, now, connected: connected && !error && p.connected });
                return (
                  <li key={p.id} className="device-row" style={{ cursor: 'default' }}>
                    <span className="device-main device-name">{p.name}{p.id === incident.me ? ' (you)' : ''}{p.role === 'owner' ? ' · owner' : ''}</span>
                    {p.left ? <span className="pill">left</span> : <FreshLabel state={state} ageMs={ageMs} />}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        <MessagesPanel feed={feed} me={incident?.me ?? ''} people={others} />
        <MarksPanel feed={feed} />
        <DronePanel />
      </aside>
    </div>
  );
}
