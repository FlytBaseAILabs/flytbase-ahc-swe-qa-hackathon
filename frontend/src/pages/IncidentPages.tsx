import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { DronePanel, LiveMap, useLiveDrones } from '../components/LivePicture';
import { config } from '../config';
import './incident.css';

interface Person {
  id: string;
  name: string;
  role: 'owner' | 'participant';
  joinedAt: number;
}

interface IncidentView {
  id: string;
  name: string;
  startedAt: number;
  participants: Person[];
  me: string;/**my participant id */
}

const KEY='incident-key';/**saved per tab, so each tab is one person */
const LINK='incident-link';
const inputStyle={ width: '100%', padding: 12, fontSize: 16, borderRadius: 6, border: '1px solid var(--outline-secondary)', background: 'var(--bg-level-2)', color: 'var(--text-1)' };

/** call the incident server */
async function call<T>(path: string, body?: unknown): Promise<T> {
  const res=await fetch(`${config.apiUrl}/api/incidents${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-incident-key': sessionStorage.getItem(KEY) ?? '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data=await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong');
  return data as T;
}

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

/** time since start, like 12:05 */
function runningFor(startedAt: number): string {
  const s=Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const two=(n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** incident page with live map */
export function IncidentPage() {
  const [incident, setIncident]=useState<IncidentView | null>(null);
  const [error, setError]=useState('');
  const [copied, setCopied]=useState(false);
  const [, setTick]=useState(0);
  const link=sessionStorage.getItem(LINK);
  useLiveDrones();

  useEffect(() => {
    let stopped=false;
    async function load() {
      try {
        const data=await call<IncidentView>('/current');
        if (stopped) return;
        setIncident(data);
        setError('');
      } catch (err) {
        if (!stopped) setError((err as Error).message);
      }
    }
    void load();
    const timer=setInterval(load, 2000);/**check every 2 seconds */
    const clock=setInterval(() => setTick((t) => t + 1), 1000);/**move the running time */
    return () => {
      stopped=true;
      clearInterval(timer);
      clearInterval(clock);
    };
  }, []);

  async function copy() {
    await navigator.clipboard.writeText(link ?? '');
    setCopied(true);
  }

  return (
    <div className="incident">
      <header className="incident-top">
        <h1>{incident?.name ?? 'Incident'}</h1>
        {incident && <span>Active · {runningFor(incident.startedAt)}</span>}
        {link && <button className="btn btn-small" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>}
      </header>
      <LiveMap />
      <aside className="incident-side">
        {error && <div role="alert" className="incident-warning">People list not updating: {error}</div>}
        <DronePanel />
        {incident && (
          <section className="panel">
            <h2>People ({incident.participants.length})</h2>
            <ul className="device-list">
              {incident.participants.map((p) => (
                <li key={p.id} className="device-row" style={{ cursor: 'default' }}>
                  <span className="device-main device-name">{p.name}{p.id === incident.me ? ' (you)' : ''}</span>
                  <span className="pill">{p.role}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </aside>
    </div>
  );
}
