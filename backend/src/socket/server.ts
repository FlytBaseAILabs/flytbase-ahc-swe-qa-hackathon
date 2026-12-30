import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { CLIENT_EVENTS, SIM_EVENTS } from '@cockpit/protocol';
import type { Command, CommandAck, PublishMessage } from '@cockpit/protocol';
import type { RetainedStore } from './retained.js';
import type { FaultController } from '../control/faults.js';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type { IncidentStore } from '../incidents/store.js';

export interface SocketDeps {
  simSharedSecret: string;
  corsOrigin: string[];
  retained: RetainedStore;
  incidentStore: IncidentStore;
  onIncidentSnapshot?: (incidentId: string, token: string, afterSequence: number) => Promise<{
    incident: import('@cockpit/protocol').Incident;
    eventSequence: number;
    devices: import('@cockpit/protocol').DeviceInfo[];
    telemetry: import('@cockpit/protocol').IncidentTelemetrySnapshot[];
    simulator: 'connected' | 'disconnected';
    markers: import('@cockpit/protocol').IncidentMarker[];
    messages: import('@cockpit/protocol').IncidentMessage[];
    observations: import('@cockpit/protocol').IncidentObservation[];
    events: import('@cockpit/protocol').IncidentEvent[];
    summary: import('@cockpit/protocol').IncidentSummary;
  }>;
  onCommand: (cmd: Command) => Promise<CommandAck>;
  onSimStatus: (connected: boolean) => void;
  /** Set after construction so the controller can kick sockets through the hub. */
  faults?: () => FaultController | undefined;
}

export interface SocketHub {
  io: Server;
  publish: (msg: PublishMessage) => void;
  kickClients: () => void;
  kickSimulator: () => void;
}

export function attachSocket(httpServer: HttpServer, deps: SocketDeps): SocketHub {
  const origin = deps.corsOrigin.includes('*') ? '*' : deps.corsOrigin;
  const io = new Server(httpServer, { cors: { origin } });

  const faults = () => deps.faults?.();
  const emitLatestIncidentEvent = (incidentId: string) => {
    const event = deps.incidentStore.latestEvent(incidentId);
    if (!event) return;
    for (const socket of io.of('/').sockets.values()) {
      if (!socket.rooms.has(`incident:${incidentId}`)) continue;
      const token = socket.handshake.auth.participantToken;
      if (typeof token === 'string' && deps.incidentStore.eventVisibleToParticipant(incidentId, event, token)) {
        socket.emit(INCIDENT_EVENTS.EVENT, event);
      }
    }
  };

  const publish = (msg: PublishMessage) => {
    const f = faults();
    if (f?.shouldDrop(msg.topic)) return;
    if (!msg.topic.endsWith('/alerts')) deps.retained.set(msg.topic, msg.payload);
    const emit = () => {
      io.of('/').to(msg.topic).emit(msg.topic, msg.payload);
      const match = /^[^/]+\/([^/]+)\/telemetry\/(.+)$/.exec(msg.topic);
      const sentAt = Date.now();
      const retainedAt = deps.retained.getTimestamp(msg.topic) ?? sentAt;
      const update = {
        topic: msg.topic,
        payload: msg.payload,
        serverTimestamp: new Date(sentAt).toISOString(),
        serverAgeMs: Math.max(0, sentAt - retainedAt),
        source: 'connected' as const,
        deviceId: match?.[1],
        attribute: match?.[2],
      };
      for (const incidentId of deps.incidentStore.activeIds()) {
        io.of('/').to(`incident:${incidentId}`).emit(INCIDENT_EVENTS.TELEMETRY, update);
      }
    };
    const delay = f?.delayFor() ?? 0;
    if (delay > 0) setTimeout(emit, delay);
    else emit();
  };

  io.of('/').use((socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    const incidentId = socket.handshake.auth?.incidentId;
    const participantToken = socket.handshake.auth?.participantToken;
    if (incidentId || participantToken) {
      if (typeof incidentId !== 'string' || typeof participantToken !== 'string') {
        return next(new Error('invalid incident access'));
      }
      try {
        const access = deps.incidentStore.authenticate(incidentId, participantToken);
        socket.data.incidentId = incidentId;
        socket.data.incidentAccess = access;
        if (access.kind !== 'invite') socket.data.participantId = access.participantId;
      } catch {
        return next(new Error('invalid incident access'));
      }
    }
    next();
  });

  io.of('/').on('connection', (socket) => {
    const incidentId = socket.data.incidentId as string | undefined;
    if (incidentId) {
      const participantId = socket.data.participantId as string | undefined;
      if (participantId) {
        deps.incidentStore.markConnected(incidentId, participantId);
        io.in(`incident:${incidentId}`).emit(INCIDENT_EVENTS.PARTICIPANTS, deps.incidentStore.get(incidentId));
        emitLatestIncidentEvent(incidentId);
      }
      socket.on(INCIDENT_EVENTS.SUBSCRIBE, async (request?: { afterSequence?: number }) => {
        socket.join(`incident:${incidentId}`);
        try {
          const afterSequence = Number.isSafeInteger(request?.afterSequence) && (request?.afterSequence ?? -1) >= 0
            ? request!.afterSequence!
            : 0;
          const snapshot = deps.onIncidentSnapshot
            ? await deps.onIncidentSnapshot(incidentId, socket.handshake.auth.participantToken, afterSequence)
            : {
                ...deps.incidentStore.getSnapshot(incidentId, socket.handshake.auth.participantToken),
                devices: [],
                telemetry: [],
                simulator: 'disconnected' as const,
                markers: [],
                messages: [],
                observations: [],
                events: deps.incidentStore.eventsAfter(incidentId, socket.handshake.auth.participantToken, afterSequence),
                summary: deps.incidentStore.summary(incidentId, socket.handshake.auth.participantToken),
              };
          socket.emit(INCIDENT_EVENTS.SNAPSHOT, snapshot);
          socket.emit(INCIDENT_EVENTS.DEVICES, snapshot.devices);
        } catch (error) {
          socket.emit(INCIDENT_EVENTS.CLOSED, {
            incident: deps.incidentStore.get(incidentId),
            error: (error as Error).message,
          });
        }
      });
      socket.on(INCIDENT_EVENTS.UNSUBSCRIBE, () => {
        socket.leave(`incident:${incidentId}`);
      });
      socket.on('disconnect', () => {
        if (participantId) {
          deps.incidentStore.markDisconnected(incidentId, participantId);
          io.in(`incident:${incidentId}`).emit(INCIDENT_EVENTS.PARTICIPANTS, deps.incidentStore.get(incidentId));
          emitLatestIncidentEvent(incidentId);
        }
      });
    }

    socket.on(CLIENT_EVENTS.SUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string') return;
      if (socket.data.incidentId) return;
      socket.join(topic);
      const last = deps.retained.get(topic);
      if (last !== undefined) socket.emit(topic, last);
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (socket.data.incidentId) return;
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(CLIENT_EVENTS.COMMAND, async (cmd: Command, ack?: (a: CommandAck) => void) => {
      const reply = (a: CommandAck) => ack?.(a);
      if (socket.data.incidentId) return reply({ ok: false, error: 'guest connections cannot control drones' });
      if (!cmd || typeof cmd.deviceId !== 'string' || typeof cmd.type !== 'string') {
        return reply({ ok: false, error: 'invalid command' });
      }
      reply(await deps.onCommand(cmd));
    });
  });

  const sim = io.of('/sim');
  sim.use((socket, next) => {
    if (socket.handshake.auth?.secret !== deps.simSharedSecret) return next(new Error('unauthorized'));
    if (faults()?.simRefused()) return next(new Error('unavailable'));
    next();
  });
  sim.on('connection', (socket) => {
    deps.onSimStatus(true);
    socket.on(SIM_EVENTS.PUBLISH, (msg: PublishMessage) => {
      if (msg && typeof msg.topic === 'string') publish(msg);
    });
    socket.on('disconnect', () => deps.onSimStatus(sim.sockets.size > 0));
  });

  return {
    io,
    publish,
    kickClients: () => io.of('/').disconnectSockets(true),
    kickSimulator: () => sim.disconnectSockets(true),
  };
}
