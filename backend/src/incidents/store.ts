import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  Incident,
  IncidentEvent,
  IncidentParticipant,
} from '@cockpit/protocol';

interface StoredIncident extends Incident {
  inviteTokenHash: string;
  ownerTokenHash: string;
  participantTokenHashes: Record<string, string>;
}

export type IncidentAccess =
  | { kind: 'owner'; participantId: string }
  | { kind: 'participant'; participantId: string }
  | { kind: 'invite' };

export class IncidentStore {
  private incidents = new Map<string, StoredIncident>();
  private sequences = new Map<string, number>();

  constructor(private readonly logPath: string) {
    mkdirSync(dirname(logPath), { recursive: true });
    this.replay();
  }

  create(title: string | undefined, ownerName: string | undefined, ownerRole: string | undefined) {
    const id = randomUUID();
    const inviteToken = this.token();
    const ownerToken = this.token();
    const ownerParticipantId = randomUUID();
    const now = new Date().toISOString();
    const incident: StoredIncident = {
      id,
      title: title?.trim() || 'Live Incident',
      status: 'active',
      createdAt: now,
      endedAt: null,
      ownerParticipantId,
      participants: [{
        id: ownerParticipantId,
        name: ownerName?.trim() || 'Incident Owner',
        role: ownerRole?.trim() || 'Owner',
        joinedAt: now,
        leftAt: null,
        joinState: 'joined',
        connection: 'connected',
      }],
      inviteTokenHash: this.hash(inviteToken),
      ownerTokenHash: this.hash(ownerToken),
      participantTokenHashes: {},
    };
    this.incidents.set(id, incident);
    this.sequences.set(id, 0);
    this.append(id, 'incident.created', {
      incident: this.publicIncident(incident),
      inviteTokenHash: incident.inviteTokenHash,
      ownerTokenHash: incident.ownerTokenHash,
    });
    return {
      incident: this.publicIncident(incident),
      inviteToken,
      ownerToken,
      invitePath: `/join/${id}/${inviteToken}`,
    };
  }

  join(incidentId: string, inviteToken: string, name: string, role?: string) {
    const incident = this.requireActive(incidentId);
    if (this.hash(inviteToken) !== incident.inviteTokenHash) {
      throw Object.assign(new Error('invalid invite token'), { status: 403 });
    }
    const cleanName = name?.trim();
    if (!cleanName || cleanName.length > 80) {
      throw Object.assign(new Error('name is required and must be 80 characters or fewer'), { status: 400 });
    }
    const participantToken = this.token();
    const participant: IncidentParticipant = {
      id: randomUUID(),
      name: cleanName,
      role: role?.trim().slice(0, 40) || 'Responder',
      joinedAt: new Date().toISOString(),
      leftAt: null,
      joinState: 'joined',
      connection: 'disconnected',
    };
    incident.participants.push(participant);
    incident.participantTokenHashes[participant.id] = this.hash(participantToken);
    this.append(incidentId, 'participant.joined', {
      participant,
      participantTokenHash: this.hash(participantToken),
    });
    return {
      incident: this.publicIncident(incident),
      participant,
      participantToken,
    };
  }

  leave(incidentId: string, participantId: string, participantToken: string) {
    const incident = this.requireActive(incidentId);
    const access = this.authenticate(incidentId, participantToken);
    if (access.kind !== 'participant' || access.participantId !== participantId) {
      throw Object.assign(new Error('participant token required'), { status: 403 });
    }
    const participant = incident.participants.find((p) => p.id === participantId);
    if (!participant) throw Object.assign(new Error('participant not found'), { status: 404 });
    if (participant.joinState === 'left') return this.publicIncident(incident);
    participant.joinState = 'left';
    participant.connection = 'disconnected';
    participant.leftAt = new Date().toISOString();
    this.append(incidentId, 'participant.left', { participantId, leftAt: participant.leftAt });
    return this.publicIncident(incident);
  }

  end(incidentId: string, ownerToken: string) {
    const incident = this.requireIncident(incidentId);
    if (this.hash(ownerToken) !== incident.ownerTokenHash) {
      throw Object.assign(new Error('owner token required'), { status: 403 });
    }
    if (incident.status === 'closed') return this.publicIncident(incident);
    incident.status = 'closed';
    incident.endedAt = new Date().toISOString();
    for (const participant of incident.participants) {
      if (participant.joinState === 'joined') participant.connection = 'disconnected';
    }
    this.append(incidentId, 'incident.closed', { endedAt: incident.endedAt });
    return this.publicIncident(incident);
  }

  get(incidentId: string) {
    return this.publicIncident(this.requireIncident(incidentId));
  }

  getPublicHistory(incidentId: string, token: string) {
    const incident = this.requireIncident(incidentId);
    if (!this.authenticateWithToken(incident, token)) {
      throw Object.assign(new Error('incident access required'), { status: 403 });
    }
    if (incident.status !== 'closed') {
      throw Object.assign(new Error('closed history is unavailable while incident is active'), { status: 409 });
    }
    return { incident: this.publicIncident(incident), events: this.events(incidentId) };
  }

  getSnapshot(incidentId: string, token: string) {
    const incident = this.requireIncident(incidentId);
    if (!this.authenticateWithToken(incident, token)) {
      throw Object.assign(new Error('incident access required'), { status: 403 });
    }
    if (incident.status === 'closed') {
      throw Object.assign(new Error('incident access ended'), { status: 410 });
    }
    return {
      incident: this.publicIncident(incident),
      eventSequence: this.sequences.get(incidentId) ?? 0,
    };
  }

  updateLocation(incidentId: string, participantId: string, participantToken: string, latitude: number, longitude: number) {
    const incident = this.requireActive(incidentId);
    const access = this.authenticate(incidentId, participantToken);
    if (access.kind !== 'participant' || access.participantId !== participantId) {
      throw Object.assign(new Error('participant token required'), { status: 403 });
    }
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      throw Object.assign(new Error('valid latitude and longitude are required'), { status: 400 });
    }
    const participant = incident.participants.find((p) => p.id === participantId);
    if (!participant || participant.joinState === 'left') {
      throw Object.assign(new Error('participant not found or inactive'), { status: 404 });
    }
    participant.location = {
      latitude,
      longitude,
      serverTimestamp: new Date().toISOString(),
    };
    this.append(incidentId, 'participant.connection', {
      participantId,
      location: participant.location,
    });
    return this.publicIncident(incident);
  }

  authenticate(incidentId: string, token: string): IncidentAccess {
    const incident = this.requireIncident(incidentId);
    if (!this.authenticateWithToken(incident, token)) {
      throw Object.assign(new Error('invalid incident access'), { status: 403 });
    }
    const hash = this.hash(token);
    if (hash === incident.ownerTokenHash) return { kind: 'owner', participantId: incident.ownerParticipantId };
    if (hash === incident.inviteTokenHash) return { kind: 'invite' };
    const participant = Object.entries(incident.participantTokenHashes).find(([, value]) => value === hash);
    if (!participant) throw Object.assign(new Error('invalid incident access'), { status: 403 });
    return { kind: 'participant', participantId: participant[0] };
  }

  authenticateWithToken(incident: StoredIncident, token: string) {
    const hash = this.hash(token);
    return hash === incident.ownerTokenHash ||
      Object.values(incident.participantTokenHashes).includes(hash);
  }

  isIncidentToken(token: string) {
    const hash = this.hash(token);
    return [...this.incidents.values()].some((incident) =>
      hash === incident.ownerTokenHash ||
      hash === incident.inviteTokenHash ||
      Object.values(incident.participantTokenHashes).includes(hash)
    );
  }

  activeIds(): string[] {
    return [...this.incidents.values()]
      .filter((incident) => incident.status === 'active')
      .map((incident) => incident.id);
  }

  markConnected(incidentId: string, participantId: string) {
    const incident = this.requireIncident(incidentId);
    if (incident.status !== 'active') return;
    const participant = incident.participants.find((p) => p.id === participantId);
    if (!participant || participant.joinState === 'left') return;
    if (participant.connection !== 'connected') {
      participant.connection = 'connected';
      this.append(incidentId, 'participant.connection', { participantId, connection: 'connected' });
    }
  }

  markDisconnected(incidentId: string, participantId: string) {
    const incident = this.requireIncident(incidentId);
    if (incident.status !== 'active') return;
    const participant = incident.participants.find((p) => p.id === participantId);
    if (!participant || participant.joinState === 'left' || participant.connection === 'disconnected') return;
    participant.connection = 'disconnected';
    this.append(incidentId, 'participant.connection', { participantId, connection: 'disconnected' });
  }

  events(incidentId: string) {
    const file = this.readLines();
    return file.filter((event) => event.incidentId === incidentId);
  }

  private requireIncident(id: string) {
    const incident = this.incidents.get(id);
    if (!incident) throw Object.assign(new Error('incident not found'), { status: 404 });
    return incident;
  }

  private requireActive(id: string) {
    const incident = this.requireIncident(id);
    if (incident.status !== 'active') throw Object.assign(new Error('incident has ended'), { status: 410 });
    return incident;
  }

  private publicIncident(incident: StoredIncident): Incident {
    return {
      id: incident.id,
      title: incident.title,
      status: incident.status,
      createdAt: incident.createdAt,
      endedAt: incident.endedAt,
      ownerParticipantId: incident.ownerParticipantId,
      participants: incident.participants.map((participant) => ({ ...participant })),
    };
  }

  private token() {
    return randomBytes(32).toString('base64url');
  }

  private hash(token: string) {
    return createHash('sha256').update(token).digest('base64url');
  }

  private append(incidentId: string, type: IncidentEvent['type'], payload: unknown) {
    const sequence = (this.sequences.get(incidentId) ?? 0) + 1;
    this.sequences.set(incidentId, sequence);
    const event: IncidentEvent = {
      sequence,
      incidentId,
      type,
      serverTimestamp: new Date().toISOString(),
      payload,
    };
    appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, 'utf8');
  }

  private replay() {
    if (!existsSync(this.logPath)) return;
    for (const event of this.readLines()) {
      this.sequences.set(event.incidentId, Math.max(this.sequences.get(event.incidentId) ?? 0, event.sequence));
      this.applyEvent(event);
    }
  }

  private readLines(): IncidentEvent[] {
    if (!existsSync(this.logPath)) return [];
    return readFileSync(this.logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as IncidentEvent);
  }

  private applyEvent(event: IncidentEvent) {
    const payload = event.payload as Record<string, unknown>;
    if (event.type === 'incident.created') {
      const incident = payload.incident as Incident;
      this.incidents.set(event.incidentId, {
        ...incident,
        inviteTokenHash: payload.inviteTokenHash as string,
        ownerTokenHash: payload.ownerTokenHash as string,
        participantTokenHashes: {},
      });
    }
    const incident = this.incidents.get(event.incidentId);
    if (!incident) return;
    if (event.type === 'participant.joined') {
      incident.participants.push(payload.participant as IncidentParticipant);
      incident.participantTokenHashes[(payload.participant as IncidentParticipant).id] =
        payload.participantTokenHash as string;
    } else if (event.type === 'participant.connection') {
      const participant = incident.participants.find((p) => p.id === payload.participantId);
      if (participant && typeof payload.connection === 'string') {
        participant.connection = payload.connection as IncidentParticipant['connection'];
      }
      if (participant && payload.location) {
        participant.location = payload.location as IncidentParticipant['location'];
      }
    } else if (event.type === 'participant.left') {
      const participant = incident.participants.find((p) => p.id === payload.participantId);
      if (participant) {
        participant.joinState = 'left';
        participant.connection = 'disconnected';
        participant.leftAt = payload.leftAt as string;
      }
    } else if (event.type === 'incident.closed') {
      incident.status = 'closed';
      incident.endedAt = payload.endedAt as string;
      for (const participant of incident.participants) {
        if (participant.joinState === 'joined') participant.connection = 'disconnected';
      }
    }
  }
}
