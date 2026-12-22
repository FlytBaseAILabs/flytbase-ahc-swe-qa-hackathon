import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { DELAYED_MAX_MS } from '@cockpit/protocol';

type EventType='incident_started' | 'participant_joined' | 'participant_left' | 'participant_disconnected' | 'participant_reconnected' | 'participant_moved' | 'incident_ended' | 'message_sent' | 'mark_added' | 'mark_removed' | 'drone_event' | 'drone_moved';

interface IncidentEvent {
  seq: number;/**line number */
  at: number;/**time it happened */
  incidentId: string;
  type: EventType;
  data: Record<string, string>;
  seal?: string;/**fingerprint of this line and the one before */
}

interface Place {
  latitude: number;
  longitude: number;
  at: number;/**when it was sent */
}

interface Participant {
  id: string;
  name: string;
  role: 'owner' | 'participant';
  joinedAt: number;
  leftAt: number | null;
  connected: boolean;
  lastSeen: number;
  place: Place | null;/**latest position */
  savedPlace: Place | null;/**last position written to history */
}

interface Incident {
  id: string;
  name: string;
  startedAt: number;
  endedAt: number | null;
  linkCode: string;/**code inside the join link */
  participants: Participant[];
  events: IncidentEvent[];/**everything that happened, in order */
  usedIds: Set<string>;/**messages and marks already saved, stops doubles */
}

interface Who {
  incident: Incident;
  person: Participant;
}

const MARK_KINDS=['incident', 'no-go', 'meeting', 'other'];
const SAVE_MOVE_M=20;/**save a move to history after 20 m */
const secret=() => randomBytes(24).toString('base64url');/**random code, hard to guess */
const cleanName=(value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 80) : '');/**trim and limit to 80 */
const isNumber=(value: unknown, max: number): value is number => typeof value === 'number' && Math.abs(value) <= max;

/** changing any saved line breaks its seal and all later ones */
const sealOf=(before: string, e: IncidentEvent) => createHash('sha256').update(before + JSON.stringify({ ...e, seal: undefined })).digest('hex');

/** metres between two places, good enough for short distances */
function metres(a: Place, b: Place): number {
  const north=(a.latitude - b.latitude) * 111_320;
  const east=(a.longitude - b.longitude) * 111_320 * Math.cos((a.latitude * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** cutOff closes live connections, id is an incident or a person */
export function createIncidents(file: string, cutOff: (id: string) => void) {
  const incidents=new Map<string, Incident>();
  const keys=new Map<string, { incidentId: string; participantId: string }>();/**key tells who is asking */
  const attempts=new Map<string, string>();/**stops double join */
  let lastSeq=0;
  let lastSeal='';

  /** update memory from one event */
  function apply(e: IncidentEvent) {
    lastSeq=e.seq;
    lastSeal=e.seal ?? '';
    const d=e.data;
    if (e.type === 'incident_started') {
      incidents.set(e.incidentId, { id: e.incidentId, name: d.name, startedAt: e.at, endedAt: null, linkCode: d.linkCode, participants: [], events: [e], usedIds: new Set() });
      return;
    }
    const incident=incidents.get(e.incidentId);
    if (!incident) return;
    incident.events.push(e);
    if (d.id) incident.usedIds.add(`${e.type}:${d.id}`);
    if (e.type === 'incident_ended') {
      incident.endedAt=e.at;
      return;
    }
    if (e.type === 'participant_joined') {
      const role=d.role === 'owner' ? 'owner' : 'participant';
      incident.participants.push({ id: d.participantId, name: d.name, role, joinedAt: e.at, leftAt: null, connected: true, lastSeen: e.at, place: null, savedPlace: null });
      keys.set(d.key, { incidentId: e.incidentId, participantId: d.participantId });
      if (d.attemptId) attempts.set(`${e.incidentId}:${d.attemptId}`, d.key);
      return;
    }
    const person=incident.participants.find((p) => p.id === d.participantId);
    if (!person) return;
    if (e.type === 'participant_left') person.leftAt=e.at;
    if (e.type === 'participant_disconnected') person.connected=false;
    if (e.type === 'participant_reconnected') person.connected=true;
    if (e.type === 'participant_moved') {
      person.savedPlace={ latitude: Number(d.latitude), longitude: Number(d.longitude), at: e.at };
      person.place=person.savedPlace;
    }
  }

  /** save to file first, then update memory */
  function record(incidentId: string, type: EventType, data: Record<string, string>) {
    const e: IncidentEvent={ seq: lastSeq + 1, at: Date.now(), incidentId, type, data };
    e.seal=sealOf(lastSeal, e);
    appendFileSync(file, JSON.stringify(e) + '\n');
    apply(e);
  }

  function addPerson(incidentId: string, name: string, role: Participant['role'], attemptId='') {
    const key=secret();
    record(incidentId, 'participant_joined', { participantId: randomUUID(), name, role, key, attemptId });
    return key;
  }

  /** who owns this key */
  function whoIs(key: unknown): Who | null {
    const found=typeof key === 'string' ? keys.get(key) : undefined;
    const incident=found && incidents.get(found.incidentId);
    const person=incident?.participants.find((p) => p.id === found?.participantId);
    return incident && person ? { incident, person } : null;
  }

  /** what one person may see of an event, null means nothing */
  function show(incident: Incident, e: IncidentEvent, personId: string, everything=false) {
    const d=e.data;
    const by=incident.participants.find((p) => p.id === d.participantId)?.name ?? '';
    const base={ seq: e.seq, at: e.at, by, byId: d.participantId ?? '' };
    if (e.type === 'incident_started') return { ...base, type: 'note' as const, text: 'Incident started' };
    if (e.type === 'participant_joined') return { ...base, type: 'note' as const, text: `${d.name} joined` };
    if (e.type === 'participant_left') return { ...base, type: 'note' as const, text: `${by} left` };
    if (e.type === 'mark_added') return { ...base, type: 'mark' as const, id: d.id, kind: d.kind, label: d.label, points: JSON.parse(d.points) as number[][] };
    if (e.type === 'mark_removed') return { ...base, type: 'unmark' as const, id: d.id, label: d.label };
    if (e.type === 'message_sent') {
      const to=JSON.parse(d.to) as string[];
      if (!everything && to.length > 0 && d.participantId !== personId && !to.includes(personId)) return null;/**private, not for this person */
      const names=to.map((id) => incident.participants.find((p) => p.id === id)?.name ?? '');
      return { ...base, type: 'message' as const, id: d.id, text: d.text, to: names, urgent: d.urgent === 'yes', about: d.about, photo: d.photo === 'yes' };
    }
    if (e.type === 'drone_event') return { ...base, type: 'note' as const, text: d.text };
    if (!everything) return null;/**the rest is only for the history page */
    if (e.type === 'incident_ended') return { ...base, type: 'note' as const, text: `${by} ended the incident` };
    if (e.type === 'participant_disconnected') return { ...base, type: 'note' as const, text: `${by} lost connection` };
    if (e.type === 'participant_reconnected') return { ...base, type: 'note' as const, text: `${by} is connected again` };
    const place=`${Number(d.latitude).toFixed(5)}, ${Number(d.longitude).toFixed(5)}`;
    return { ...base, type: 'move' as const, text: `${d.drone ?? by} at ${place}` };
  }

  /** reads the file again and checks every seal */
  function recordIsIntact(): boolean {
    let before='';
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      const e=JSON.parse(line) as IncidentEvent;
      if (e.seal ? e.seal !== sealOf(before, e) : before !== '') return false;
      before=e.seal ?? '';
    }
    return before === lastSeal;
  }

  /** write drone activity into every running incident */
  function noteDrone(type: 'drone_event' | 'drone_moved', data: Record<string, string>) {
    for (const i of incidents.values()) if (i.endedAt === null) record(i.id, type, data);
  }

  /** only a person inside a running incident passes */
  function mayWatch(key: unknown): Who | null {
    const who=whoIs(key);
    return who && who.incident.endedAt === null && who.person.leftAt === null ? who : null;
  }

  /** checks the key, or sends the reason */
  function enter(req: Request, res: Response): Who | null {
    const key=req.get('x-incident-key');
    const who=whoIs(key);
    if (!who) res.status(401).json({ error: 'Join the incident first' });
    else if (who.incident.endedAt !== null) res.status(410).json({ error: 'This incident has ended' });
    else if (who.person.leftAt !== null) res.status(410).json({ error: 'You left this incident' });
    return mayWatch(key);
  }

  const photoFile=(incidentId: string, id: string) => join(dirname(file), `photo-${incidentId}-${id}.jpg`);

  /** after restart, read saved events again */
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) if (line) apply(JSON.parse(line));
  }
  for (const i of incidents.values()) for (const p of i.participants) p.lastSeen=Date.now();

  /** notice people who went silent */
  setInterval(() => {
    for (const i of incidents.values()) {
      if (i.endedAt !== null) continue;
      for (const p of i.participants) {
        if (p.connected && p.leftAt === null && Date.now() - p.lastSeen > DELAYED_MAX_MS) record(i.id, 'participant_disconnected', { participantId: p.id });
      }
    }
  }, 1000).unref();

  const r=Router();

  /** start incident */
  r.post('/', (req, res) => {
    const name=cleanName(req.body?.name);
    const ownerName=cleanName(req.body?.ownerName);
    if (!name || !ownerName) return res.status(400).json({ error: 'name and ownerName are required' });
    const incidentId=randomUUID();
    const linkCode=secret();
    record(incidentId, 'incident_started', { name, linkCode });
    const key=addPerson(incidentId, ownerName, 'owner');
    return res.status(201).json({ incidentId, linkCode, key });
  });

  /** join with link and name */
  r.post('/join', (req, res) => {
    const incident=[...incidents.values()].find((i) => i.linkCode === req.body?.linkCode);
    if (!incident) return res.status(404).json({ error: 'This link does not work' });
    if (incident.endedAt !== null) return res.status(410).json({ error: 'This incident has ended' });
    const name=cleanName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'name is required' });
    const attemptId=cleanName(req.body?.attemptId);
    const existing=attemptId ? attempts.get(`${incident.id}:${attemptId}`) : undefined;/**same click again */
    const key=existing ?? addPerson(incident.id, name, 'participant', attemptId);
    return res.json({ incidentId: incident.id, key });
  });

  /** I am here: send my position, get everyone */
  r.post('/here', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    const { incident, person }=who;
    const now=Date.now();
    person.lastSeen=now;
    if (!person.connected) record(incident.id, 'participant_reconnected', { participantId: person.id });
    const { latitude, longitude }=req.body ?? {};
    if (isNumber(latitude, 90) && isNumber(longitude, 180)) {
      const place={ latitude, longitude, at: now };
      if (!person.savedPlace || metres(place, person.savedPlace) >= SAVE_MOVE_M) {
        record(incident.id, 'participant_moved', { participantId: person.id, latitude: String(latitude), longitude: String(longitude) });
      }
      person.place=place;
    }
    const since=Number(req.body?.since) || 0;/**last line this person already has */
    res.json({
      feed: incident.events.filter((e) => e.seq > since).map((e) => show(incident, e, person.id)).filter((x) => x !== null),
      lastSeq: incident.events[incident.events.length - 1].seq,
      id: incident.id,
      name: incident.name,
      runningMs: now - incident.startedAt,
      me: person.id,
      participants: incident.participants.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        left: p.leftAt !== null,
        connected: p.connected,
        place: p.place && { latitude: p.place.latitude, longitude: p.place.longitude, ageMs: now - p.place.at },
      })),
    });
  });

  /** send message, id makes a retry safe */
  r.post('/message', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    const { incident, person }=who;
    const id=cleanName(req.body?.id);
    const text=typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 500) : '';
    const photo=typeof req.body?.photo === 'string' ? req.body.photo : '';
    const to: unknown=req.body?.to ?? [];
    const isJpeg=photo.startsWith('data:image/jpeg;base64,');
    const known=Array.isArray(to) && to.every((x) => incident.participants.some((p) => p.id === x));
    if (!/^[\w-]{8,80}$/.test(id) || (!text && !photo) || (photo && !isJpeg) || !known) {
      res.status(400).json({ error: 'This message cannot be sent' });
      return;
    }
    if (!incident.usedIds.has(`message_sent:${id}`)) {
      if (photo) writeFileSync(photoFile(incident.id, id), Buffer.from(photo.split(',')[1], 'base64'));
      record(incident.id, 'message_sent', { participantId: person.id, id, text, to: JSON.stringify(to), about: cleanName(req.body?.about), urgent: req.body?.urgent === true ? 'yes' : '', photo: photo ? 'yes' : '' });
    }
    res.json({ ok: true });
  });

  /** photo of a message, only for people who may see that message */
  r.get('/photo/:id', (req, res) => {
    const known=whoIs(req.get('x-incident-key'));
    const review=known !== null && known.incident.endedAt !== null && known.person.role === 'owner';/**owner looks back */
    const who=review ? known : enter(req, res);
    if (!who) return;
    const e=who.incident.events.find((x) => x.type === 'message_sent' && x.data.id === req.params.id);
    if (!e || e.data.photo !== 'yes' || !show(who.incident, e, who.person.id, review)) {
      res.status(404).json({ error: 'No such photo' });
      return;
    }
    res.type('jpeg').send(readFileSync(photoFile(who.incident.id, req.params.id)));
  });

  /** mark a place (1 point) or area (3 or more) */
  r.post('/mark', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    const id=cleanName(req.body?.id);
    const label=cleanName(req.body?.label);
    const kind=cleanName(req.body?.kind);
    const points: unknown=req.body?.points;
    const good=Array.isArray(points) && (points.length === 1 || (points.length >= 3 && points.length <= 50)) && points.every((p) => Array.isArray(p) && p.length === 2 && isNumber(p[0], 180) && isNumber(p[1], 90));
    if (!/^[\w-]{8,80}$/.test(id) || !label || !MARK_KINDS.includes(kind) || !good) {
      res.status(400).json({ error: 'This mark cannot be saved' });
      return;
    }
    if (!who.incident.usedIds.has(`mark_added:${id}`)) record(who.incident.id, 'mark_added', { participantId: who.person.id, id, kind, label, points: JSON.stringify(points) });
    res.json({ ok: true });
  });

  /** remove a mark, history keeps it */
  r.post('/unmark', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    const id=cleanName(req.body?.id);
    const added=who.incident.events.find((e) => e.type === 'mark_added' && e.data.id === id);
    if (!added) {
      res.status(404).json({ error: 'No such mark' });
      return;
    }
    if (!who.incident.usedIds.has(`mark_removed:${id}`)) record(who.incident.id, 'mark_removed', { participantId: who.person.id, id, label: added.data.label });
    res.json({ ok: true });
  });

  /** leave incident */
  r.post('/leave', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    record(who.incident.id, 'participant_left', { participantId: who.person.id });
    cutOff(who.person.id);
    res.json({ ok: true });
  });

  /** end incident, only owner */
  r.post('/end', (req, res) => {
    const who=enter(req, res);
    if (!who) return;
    if (who.person.role !== 'owner') {
      res.status(403).json({ error: 'Only the owner can end the incident' });
      return;
    }
    record(who.incident.id, 'incident_ended', { participantId: who.person.id });
    cutOff(who.incident.id);
    res.json({ ok: true });
  });

  /** full history, only for the owner and only after the end */
  r.get('/history', (req, res) => {
    const who=whoIs(req.get('x-incident-key'));
    if (!who || who.person.role !== 'owner') {
      res.status(403).json({ error: 'Only the owner can open the history' });
      return;
    }
    const { incident, person }=who;
    if (incident.endedAt === null) {
      res.status(409).json({ error: 'The history opens after the incident ends' });
      return;
    }
    res.json({
      name: incident.name,
      startedAt: incident.startedAt,
      endedAt: incident.endedAt,
      intact: recordIsIntact(),
      people: incident.participants.map((p) => ({ id: p.id, name: p.name, role: p.role, joinedAt: p.joinedAt, leftAt: p.leftAt })),
      lines: incident.events.map((e) => show(incident, e, person.id, true)).filter((x) => x !== null),
    });
  });

  return { router: r, mayWatch, noteDrone };
}
