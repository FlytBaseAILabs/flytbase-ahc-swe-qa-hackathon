import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  Incident,
  IncidentEvent,
  IncidentParticipant,
  IncidentMarker,
  IncidentMessage,
  IncidentObservation,
  IncidentSummary,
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
    const communication = this.communication(incidentId, token);
    return {
      incident: this.publicIncident(incident),
      events: this.visibleEvents(incidentId, token),
      ...communication,
      summary: this.summary(incidentId, token),
    };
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

  communication(incidentId: string, token: string) {
    this.requireIncidentToken(incidentId, token);
    const markers = new Map<string, IncidentMarker>();
    const messages = new Map<string, IncidentMessage>();
    const observations = new Map<string, IncidentObservation>();
    for (const event of this.events(incidentId)) {
      const payload = event.payload as Record<string, unknown>;
      if (event.type === 'marker.created' || event.type === 'marker.updated') {
        const marker = payload.marker as IncidentMarker;
        markers.set(marker.id, marker);
      } else if (event.type === 'marker.superseded' || event.type === 'marker.closed') {
        const id = payload.markerId as string;
        const marker = markers.get(id);
        if (marker) {
          markers.set(id, {
            ...marker,
            status: event.type === 'marker.superseded' ? 'superseded' : 'closed',
            updatedAt: event.serverTimestamp,
          });
        }

      } else if (event.type === 'message.created') {
        const message = payload.message as IncidentMessage;
        messages.set(message.id, message);
      } else if (event.type === 'message.acknowledged') {
        const message = messages.get(payload.messageId as string);
        if (message) {
          const acknowledgement = payload.acknowledgement as IncidentMessage['acknowledgedBy'][number];
          message.acknowledgedBy = [
            ...message.acknowledgedBy.filter((item) => item.participantId !== acknowledgement.participantId),
            acknowledgement,
          ];
          messages.set(message.id, message);
        }
      } else if (event.type === 'observation.created') {
        const observation = payload.observation as IncidentObservation;
        observations.set(observation.id, observation);
      }
    }
    return {
      markers: [...markers.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      messages: [...messages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      observations: [...observations.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    };
  }

  eventsAfter(incidentId: string, token: string, afterSequence: number): IncidentEvent[] {
    this.requireIncidentToken(incidentId, token);
    const safeCursor = Number.isSafeInteger(afterSequence) && afterSequence >= 0 ? afterSequence : 0;
    return this.visibleEvents(incidentId, token).filter((event) => event.sequence > safeCursor);
  }

  latestEvent(incidentId: string): IncidentEvent | undefined {
    return this.events(incidentId).at(-1);
  }

  eventSequence(incidentId: string): number {
    this.requireIncident(incidentId);
    return this.sequences.get(incidentId) ?? 0;
  }

  summary(incidentId: string, token: string): IncidentSummary {
    const incident = this.requireIncident(incidentId);
    const communication = this.communication(incidentId, token);
    const events = this.visibleEvents(incidentId, token);
    const end = incident.endedAt ? Date.parse(incident.endedAt) : Date.now();
    return {
      elapsedSeconds: Math.max(0, Math.floor((end - Date.parse(incident.createdAt)) / 1000)),
      participantJoins: events.filter((event) => event.type === 'participant.joined').length,
      participantLeaves: events.filter((event) => event.type === 'participant.left').length,
      activeMarkers: communication.markers.filter((marker) => marker.status === 'active'),
      recentMessages: communication.messages.slice(-5),
      latestObservations: communication.observations.slice(-5),
    };
  }

  createMarker(incidentId: string, token: string, body: {
    kind: 'point' | 'area';
    label: string;
    latitude?: number;
    longitude?: number;
    radiusMeters?: number;
    area?: Array<{ latitude: number; longitude: number }>;
    supersedesId?: string;
  }) {
    const incident = this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const label = body.label?.trim();
    if (!label || label.length > 120) throw Object.assign(new Error('marker label is required and must be 120 characters or fewer'), { status: 400 });
    if (body.kind === 'point') {
      if (!Number.isFinite(body.latitude) || !Number.isFinite(body.longitude)) {
        throw Object.assign(new Error('point markers require latitude and longitude'), { status: 400 });
      }
      if (body.supersedesId) this.supersedeMarker(incidentId, body.supersedesId, token);
    } else {
      if (!Array.isArray(body.area) || body.area.length < 3) {
        throw Object.assign(new Error('area markers require at least three coordinates'), { status: 400 });
      }
      for (const point of body.area) {
        if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) {
          throw Object.assign(new Error('invalid area coordinate'), { status: 400 });
        }
      }
      if (body.supersedesId) this.supersedeMarker(incidentId, body.supersedesId, token);
    }
    const now = new Date().toISOString();
    const marker: IncidentMarker = {
      id: randomUUID(),
      kind: body.kind,
      label,
      status: 'active',
      latitude: body.kind === 'point' ? body.latitude! : body.area![0].latitude,
      longitude: body.kind === 'point' ? body.longitude! : body.area![0].longitude,
      radiusMeters: body.kind === 'point' ? body.radiusMeters : undefined,
      area: body.kind === 'area' ? body.area : undefined,
      supersedesId: body.supersedesId,
      createdBy: access.participantId,
      createdAt: now,
      updatedAt: now,
      serverTimestamp: now,
    };
    this.append(incidentId, 'marker.created', { marker });
    return marker;
  }

  supersedeMarker(incidentId: string, markerId: string, token: string) {
    const incident = this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const marker = this.communication(incidentId, token).markers.find((item) => item.id === markerId);
    if (!marker) throw Object.assign(new Error('marker not found'), { status: 404 });
    if (marker.status !== 'active') return marker;
    const now = new Date().toISOString();
    const updated = { ...marker, status: 'superseded' as const, updatedAt: now };
    this.append(incidentId, 'marker.superseded', { markerId, actorId: access.participantId });
    return updated;
  }

  closeMarker(incidentId: string, markerId: string, token: string) {
    this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const marker = this.communication(incidentId, token).markers.find((item) => item.id === markerId);
    if (!marker) throw Object.assign(new Error('marker not found'), { status: 404 });
    const now = new Date().toISOString();
    const updated = { ...marker, status: 'closed' as const, updatedAt: now };
    this.append(incidentId, 'marker.closed', { markerId, actorId: access.participantId });
    return updated;
  }

  createMessage(incidentId: string, token: string, body: {
    body: string;
    scope: 'broadcast' | 'group' | 'direct';
    recipientIds?: string[];
    groupName?: string;
    contextMarkerId?: string;
    highVisibility?: boolean;
  }) {
    const incident = this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const text = body.body?.trim();
    if (!text || text.length > 500) throw Object.assign(new Error('message is required and must be 500 characters or fewer'), { status: 400 });
    const sender = incident.participants.find((participant) => participant.id === access.participantId);
    if (!sender) throw Object.assign(new Error('participant not found'), { status: 403 });
    if (body.scope === 'direct' && (!body.recipientIds || body.recipientIds.length !== 1)) {
      throw Object.assign(new Error('direct messages require exactly one recipient'), { status: 400 });
    }
    if (body.scope === 'group' && (!body.recipientIds || body.recipientIds.length === 0)) {
      throw Object.assign(new Error('group messages require at least one recipient'), { status: 400 });
    }
    const recipientIds = body.scope === 'broadcast' ? [] : [...new Set(body.recipientIds ?? [])];
    if (recipientIds.some((id) => !incident.participants.some((participant) => participant.id === id))) {
      throw Object.assign(new Error('recipient is not in this incident'), { status: 400 });
    }
    const now = new Date().toISOString();
    const message: IncidentMessage = {
      id: randomUUID(),
      body: text,
      scope: body.scope,
      recipientIds,
      groupName: body.groupName?.trim().slice(0, 80),
      senderId: sender.id,
      senderName: sender.name,
      contextMarkerId: body.contextMarkerId,
      createdAt: now,
      acknowledgedBy: [],
      highVisibility: body.highVisibility === true,
    };
    this.append(incidentId, 'message.created', { message });
    return message;
  }

  acknowledgeMessage(incidentId: string, messageId: string, token: string) {
    this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const message = this.communication(incidentId, token).messages.find((item) => item.id === messageId);
    if (!message) throw Object.assign(new Error('message not found'), { status: 404 });
    if (message.scope === 'direct' && !message.recipientIds.includes(access.participantId)) {
      throw Object.assign(new Error('message is not addressed to this participant'), { status: 403 });
    }
    if (message.scope === 'group' && !message.recipientIds.includes(access.participantId)) {
      throw Object.assign(new Error('message is not addressed to this participant'), { status: 403 });
    }
    const participant = this.requireIncident(incidentId).participants.find((item) => item.id === access.participantId);
    if (!participant) throw Object.assign(new Error('participant not found'), { status: 403 });
    const acknowledgement = {
      participantId: participant.id,
      participantName: participant.name,
      acknowledgedAt: new Date().toISOString(),
    };
    this.append(incidentId, 'message.acknowledged', { messageId, acknowledgement });
    return acknowledgement;
  }

  createObservation(incidentId: string, token: string, body: {
    text: string;
    latitude: number;
    longitude: number;
    photoDataUrl?: string;
    photoName?: string;
    markerId?: string;
  }) {
    const incident = this.requireActive(incidentId);
    const access = this.requireParticipantAccess(incidentId, token);
    const text = body.text?.trim();
    if (!text || text.length > 500) throw Object.assign(new Error('observation is required and must be 500 characters or fewer'), { status: 400 });
    if (!Number.isFinite(body.latitude) || !Number.isFinite(body.longitude)) {
      throw Object.assign(new Error('valid coordinates are required'), { status: 400 });
    }
    if (body.photoDataUrl) {
      if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(body.photoDataUrl)) {
        throw Object.assign(new Error('photo must be PNG, JPEG, or WebP data'), { status: 400 });
      }
      if (body.photoDataUrl.length > 1_500_000) throw Object.assign(new Error('photo is too large'), { status: 413 });
    }
    if (body.markerId && !this.communication(incidentId, token).markers.some((marker) => marker.id === body.markerId)) {
      throw Object.assign(new Error('context marker not found'), { status: 400 });
    }
    const author = incident.participants.find((participant) => participant.id === access.participantId);
    if (!author) throw Object.assign(new Error('participant not found'), { status: 403 });
    const now = new Date().toISOString();
    const observation: IncidentObservation = {
      id: randomUUID(),
      text,
      latitude: body.latitude,
      longitude: body.longitude,
      photoDataUrl: body.photoDataUrl,
      photoName: body.photoName?.slice(0, 120),
      authorId: author.id,
      authorName: author.name,
      markerId: body.markerId,
      createdAt: now,
      serverTimestamp: now,
    };
    this.append(incidentId, 'observation.created', { observation });
    return observation;
  }

  private requireIncidentToken(incidentId: string, token: string) {
    const incident = this.requireIncident(incidentId);
    if (!this.authenticateWithToken(incident, token)) {
      throw Object.assign(new Error('incident access required'), { status: 403 });
    }
  }

  private visibleEvents(incidentId: string, token: string): IncidentEvent[] {
    const access = this.authenticate(incidentId, token);
    const participantId = access.kind === 'invite' ? undefined : access.participantId;
    const visibleMessages = new Set<string>();
    const events = this.events(incidentId);
    for (const event of events) {
      if (event.type !== 'message.created' || !participantId) continue;
      const message = (event.payload as { message: IncidentMessage }).message;
      if (this.canReadMessage(message, participantId)) visibleMessages.add(message.id);
    }
    return events.filter((event) => {
      if (event.type === 'message.created') {
        return visibleMessages.has((event.payload as { message: IncidentMessage }).message.id);
      }
      if (event.type === 'message.acknowledged') {
        return visibleMessages.has((event.payload as { messageId: string }).messageId);
      }
      return true;
    });
  }

  canReadMessage(message: IncidentMessage, participantId: string): boolean {
    return message.scope === 'broadcast' ||
      message.senderId === participantId ||
      message.recipientIds.includes(participantId);
  }

  eventVisibleToParticipant(incidentId: string, event: IncidentEvent, token: string): boolean {
    const access = this.authenticate(incidentId, token);
    if (access.kind === 'invite') return false;
    if (event.type === 'message.created') {
      const message = (event.payload as { message: IncidentMessage }).message;
      return this.canReadMessage(message, access.participantId);
    }
    if (event.type === 'message.acknowledged') {
      const messageId = (event.payload as { messageId: string }).messageId;
      const messageEvent = this.events(incidentId).find((candidate) =>
        candidate.type === 'message.created' &&
        (candidate.payload as { message: IncidentMessage }).message.id === messageId
      );
      if (!messageEvent) return false;
      const message = (messageEvent.payload as { message: IncidentMessage }).message;
      return this.canReadMessage(message, access.participantId);
    }
    return true;
  }

  private requireParticipantAccess(incidentId: string, token: string) {
    const access = this.authenticate(incidentId, token);
    if (access.kind === 'invite') throw Object.assign(new Error('participant access required'), { status: 403 });
    return access;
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
