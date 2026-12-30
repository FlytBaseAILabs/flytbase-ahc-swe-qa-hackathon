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
      res.json(store.join(req.params.incidentId, body.inviteToken, body.name, body.role));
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
      for (const device of devices) {
        const attributes = device.type === 'drone'
          ? ['heartbeat', 'global_position', 'attitude', 'battery', 'flight_status', 'video']
          : ['heartbeat', 'dock'];
        for (const attribute of attributes) {
          const topic = `${'flytbase'}/${device.id}/telemetry/${attribute}`;
          const payload = retained.get(topic);
          if (payload !== undefined) {
            telemetry.push({
              topic,
              deviceId: device.id,
              attribute,
              payload,
              serverTimestamp: new Date(retained.getTimestamp(topic) ?? Date.now()).toISOString(),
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
      res.json({ incident });
    } catch (error) {
      sendError(res, error);
    }
  });

  r.post('/:incidentId/end', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'owner token required' });
      const incident = store.end(req.params.incidentId, token);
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
      res.json(store.getPublicHistory(req.params.incidentId, token));
    } catch (error) {
      sendError(res, error);
    }
  });

  return r;
}
