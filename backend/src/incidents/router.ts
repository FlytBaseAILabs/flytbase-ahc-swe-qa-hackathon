import { Router, type Response } from 'express';
import type { Server } from 'socket.io';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type {
  IncidentCreateRequest,
  IncidentJoinRequest,
} from '@cockpit/protocol';
import type { IncidentStore } from './store.js';
import type { SimClient } from '../control/sim-client.js';
import type { RetainedStore } from '../socket/retained.js';
import type { IncidentTelemetrySnapshot } from '@cockpit/protocol';
import type { ParticipantLocationRequest } from '@cockpit/protocol';
import type {
  IncidentMarkerRequest,
  IncidentMessageRequest,
  IncidentObservationRequest,
} from '@cockpit/protocol';

function bearerToken(req: import('express').Request) {
  const authorization = req.get('authorization');
  if (authorization?.startsWith('Bearer ')) return authorization.slice(7).trim();
  const header = req.get('x-incident-token');
  return header?.trim();
}

function sendError(res: Response, error: unknown) {
  const status = typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : 500;
  res.status(status).json({ error: (error as Error).message });
}

export function incidentRouter(
  store: IncidentStore,
  io: Server,
  sim: SimClient,
  retained: RetainedStore,
  simulatorConnected: () => boolean,
): Router {
  const r = Router();
  const emitLatestEvent = (incidentId: string) => {
    const event = store.latestEvent(incidentId);
    if (!event) return;
    for (const socket of io.of('/').sockets.values()) {
      if (!socket.rooms.has(`incident:${incidentId}`)) continue;
      const token = socket.handshake.auth.participantToken;
      if (typeof token === 'string' && store.eventVisibleToParticipant(incidentId, event, token)) {
        socket.emit(INCIDENT_EVENTS.EVENT, event);
      }
    }
  };

  r.post('/', (req, res) => {
    try {
      const body = (req.body ?? {}) as IncidentCreateRequest;
      res.status(201).json(store.create(body.title, body.ownerName, body.ownerRole));
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/join', (req, res) => {
    try {
      const body = req.body as IncidentJoinRequest;
      if (typeof body?.inviteToken !== 'string') {
        return res.status(400).json({ error: 'inviteToken is required' });
      }
      const joined = store.join(req.params.incidentId, body.inviteToken, body.name, body.role);
      io.in(`incident:${req.params.incidentId}`).emit(INCIDENT_EVENTS.PARTICIPANTS, joined.incident);
      emitLatestEvent(req.params.incidentId);
      res.json(joined);
    } catch (error) {
      sendError(res, error);
    }
  });

  r.get('/:incidentId/snapshot', async (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'incident access token required' });
      const snapshot = store.getSnapshot(req.params.incidentId, token);
      let devices: import('@cockpit/protocol').DeviceInfo[] = [];
      try {
        devices = await sim.devices();
      } catch {
        devices = [];
      }
      const telemetry: IncidentTelemetrySnapshot[] = [];
      const snapshotAt = Date.now();
      for (const device of devices) {
        const attributes = device.type === 'drone'
          ? ['heartbeat', 'global_position', 'attitude', 'battery', 'flight_status', 'video']
          : ['heartbeat', 'dock'];
        for (const attribute of attributes) {
          const topic = `${'flytbase'}/${device.id}/telemetry/${attribute}`;
          const payload = retained.get(topic);
          if (payload !== undefined) {
            const retainedAt = retained.getTimestamp(topic) ?? snapshotAt;
            telemetry.push({
              topic,
              deviceId: device.id,
              attribute,
              payload,
              serverTimestamp: new Date(retainedAt).toISOString(),
              serverAgeMs: Math.max(0, snapshotAt - retainedAt),
              source: simulatorConnected() ? 'connected' : 'disconnected',
            });
          }
        }
      }
      res.json({
        ...snapshot,
        devices,
        telemetry,
        simulator: simulatorConnected() ? 'connected' : 'disconnected',
        ...store.communication(req.params.incidentId, token),
        summary: store.summary(req.params.incidentId, token),
        events: store.eventsAfter(req.params.incidentId, token, Number(req.query.after ?? 0)),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.get('/:incidentId/participants', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'incident access token required' });
      const snapshot = store.getSnapshot(req.params.incidentId, token);
      res.json({ incident: snapshot.incident, participants: snapshot.incident.participants });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/participants/:participantId/leave', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const incident = store.leave(req.params.incidentId, req.params.participantId, token);
      io.in(`incident:${req.params.incidentId}`).emit(INCIDENT_EVENTS.PARTICIPANTS, incident);
      emitLatestEvent(req.params.incidentId);
      res.json({ incident });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/participants/:participantId/location', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const body = req.body as ParticipantLocationRequest;
      const incident = store.updateLocation(
        req.params.incidentId,
        req.params.participantId,
        token,
        body?.latitude,
        body?.longitude,
      );
      io.in(`incident:${req.params.incidentId}`).emit(INCIDENT_EVENTS.PARTICIPANTS, incident);
      emitLatestEvent(req.params.incidentId);
      res.json({ incident });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/markers', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const marker = store.createMarker(req.params.incidentId, token, req.body as IncidentMarkerRequest);
      emitLatestEvent(req.params.incidentId);
      res.status(201).json({ marker });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/markers/:markerId/supersede', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const marker = store.supersedeMarker(req.params.incidentId, req.params.markerId, token);
      emitLatestEvent(req.params.incidentId);
      res.json({ marker });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/markers/:markerId/close', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const marker = store.closeMarker(req.params.incidentId, req.params.markerId, token);
      emitLatestEvent(req.params.incidentId);
      res.json({ marker });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/messages', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const message = store.createMessage(req.params.incidentId, token, req.body as IncidentMessageRequest);
      emitLatestEvent(req.params.incidentId);
      res.status(201).json({ message });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/messages/:messageId/acknowledge', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const acknowledgement = store.acknowledgeMessage(req.params.incidentId, req.params.messageId, token);
      emitLatestEvent(req.params.incidentId);
      res.json({ acknowledgement });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/observations', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'participant token required' });
      const observation = store.createObservation(req.params.incidentId, token, req.body as IncidentObservationRequest);
      emitLatestEvent(req.params.incidentId);
      res.status(201).json({ observation });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/end', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'owner token required' });
      const incident = store.end(req.params.incidentId, token);
      emitLatestEvent(req.params.incidentId);
      io.in(`incident:${req.params.incidentId}`).emit(INCIDENT_EVENTS.CLOSED, { incident });
      io.in(`incident:${req.params.incidentId}`).disconnectSockets(true);
      res.json({ incident });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.get('/:incidentId/history', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'incident access token required' });
      const history = store.getPublicHistory(req.params.incidentId, token);
      res.json({
        ...history,
        ...store.communication(req.params.incidentId, token),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.get('/:incidentId/events', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'incident access token required' });
      const after = req.query.after === undefined ? 0 : Number(req.query.after);
      if (!Number.isSafeInteger(after) || after < 0) {
        return res.status(400).json({ error: 'after must be a non-negative integer sequence' });
      }
      res.json({
        events: store.eventsAfter(req.params.incidentId, token, after),
        eventSequence: store.eventSequence(req.params.incidentId),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  return r;
}
