import { Router, type Response } from 'express';
import type { Server } from 'socket.io';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type {
  IncidentCreateRequest,
  IncidentJoinRequest,
} from '@cockpit/protocol';
import type { IncidentStore } from './store.js';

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

export function incidentRouter(store: IncidentStore, io: Server): Router {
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

  r.get('/:incidentId/snapshot', (req, res) => {
    try {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: 'incident access token required' });
      const snapshot = store.getSnapshot(req.params.incidentId, token);
      res.json(snapshot);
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
