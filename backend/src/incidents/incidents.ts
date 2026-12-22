import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Router } from 'express';

interface IncidentEvent {
    seq: number;/**line number */
    at: number;/**time it happened */
    incidentId: string;
    type: 'incident_started' | 'participant_joined';
    data: Record<string, string>;
}

interface Participant {
    id: string;
    name: string;
    role: 'owner' | 'participant';
    joinedAt: number;
}

interface Incident {
    id: string;
    name: string;
    startedAt: number;
    linkCode: string;/**code inside the join link */
    participants: Participant[];
}

const secret = () => randomBytes(24).toString('base64url');/**random code, hard to guess */
const cleanName = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 80) : '');/**trim and limit to 80 */

export function incidentsRouter(file: string): Router {
    const incidents = new Map<string, Incident>();
    const keys = new Map<string, { incidentId: string; participantId: string }>();/**key tells who is asking */
    const attempts = new Map<string, string>();/**stops double join */
    let lastSeq = 0;

    /** update memory from one event */
    function apply(e: IncidentEvent) {
        lastSeq = e.seq;
        const d = e.data;
        if (e.type === 'incident_started') {
            incidents.set(e.incidentId, { id: e.incidentId, name: d.name, startedAt: e.at, linkCode: d.linkCode, participants: [] });
            return;
        }
        const role = d.role === 'owner' ? 'owner' : 'participant';
        incidents.get(e.incidentId)?.participants.push({ id: d.participantId, name: d.name, role, joinedAt: e.at });
        keys.set(d.key, { incidentId: e.incidentId, participantId: d.participantId });
        if (d.attemptId) attempts.set(`${e.incidentId}:${d.attemptId}`, d.key);
    }

    /** save to file first, then update memory */
    function record(incidentId: string, type: IncidentEvent['type'], data: Record<string, string>) {
        const e: IncidentEvent = { seq: lastSeq + 1, at: Date.now(), incidentId, type, data };
        appendFileSync(file, JSON.stringify(e) + '\n');
        apply(e);
    }

    function addPerson(incidentId: string, name: string, role: Participant['role'], attemptId = '') {
        const key = secret();
        record(incidentId, 'participant_joined', { participantId: randomUUID(), name, role, key, attemptId });
        return key;
    }

    /** after restart, read saved events again */
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
        for (const line of readFileSync(file, 'utf8').split('\n')) if (line) apply(JSON.parse(line));
    }

    const r = Router();

    /** start incident */
    r.post('/', (req, res) => {
        const name = cleanName(req.body?.name);
        const ownerName = cleanName(req.body?.ownerName);
        if (!name || !ownerName) return res.status(400).json({ error: 'name and ownerName are required' });
        const incidentId = randomUUID();
        const linkCode = secret();
        record(incidentId, 'incident_started', { name, linkCode });
        const key = addPerson(incidentId, ownerName, 'owner');
        return res.status(201).json({ incidentId, linkCode, key });
    });

    /** join with link and name */
    r.post('/join', (req, res) => {
        const incident = [...incidents.values()].find((i) => i.linkCode === req.body?.linkCode);
        if (!incident) return res.status(404).json({ error: 'This link does not work' });
        const name = cleanName(req.body?.name);
        if (!name) return res.status(400).json({ error: 'name is required' });
        const attemptId = cleanName(req.body?.attemptId);
        const existing = attemptId ? attempts.get(`${incident.id}:${attemptId}`) : undefined;/**same click again */
        const key = existing ?? addPerson(incident.id, name, 'participant', attemptId);
        return res.json({ incidentId: incident.id, key });
    });

    /** see incident, only if joined */
    r.get('/current', (req, res) => {
        const who = keys.get(req.get('x-incident-key') ?? '');
        const incident = who && incidents.get(who.incidentId);
        if (!who || !incident) return res.status(401).json({ error: 'Join the incident first' });
        const { id, name, startedAt, participants } = incident;
        return res.json({ id, name, startedAt, participants, me: who.participantId });
    });

    return r;
}