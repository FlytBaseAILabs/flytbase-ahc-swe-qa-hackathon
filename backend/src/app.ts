import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import type { Command, CommandAck } from '@cockpit/protocol';
import { controlRouter } from './control/router.js';
import { BugSwitches } from './control/bug-switches.js';
import { FaultController } from './control/faults.js';
import { SimClient } from './control/sim-client.js';
import { VideoController } from './control/video.js';
import { RetainedStore } from './socket/retained.js';
import { attachSocket } from './socket/server.js';
import { IncidentStore } from './incidents/store.js';
import { incidentRouter } from './incidents/router.js';

export interface AppOptions {
  simSharedSecret: string;
  simUrl: string;
  corsOrigin: string[];
  orgId: string;
  videoApiUrl: string;
  videoRtspInternal: string;
  videoWhepPublicUrl: string;
  videoSampleFiles: string[];
  incidentLogDir?: string;
}

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp(opts: AppOptions) {
  const app = express();
  const httpServer = createServer(app);
  const retained = new RetainedStore();
  const sim = new SimClient(opts.simUrl);
  const bugs = new BugSwitches();
  const startedAt = Date.now();
  const incidentStore = new IncidentStore(join(opts.incidentLogDir ?? join(process.cwd(), 'data', 'incidents'), 'incidents.jsonl'));
  let simConnected = false;
  let faults: FaultController | undefined;

  const hub = attachSocket(httpServer, {
    simSharedSecret: opts.simSharedSecret,
    corsOrigin: opts.corsOrigin,
    retained,
    incidentStore,
    onIncidentSnapshot: async (incidentId, token, afterSequence) => {
      const snapshot = incidentStore.getSnapshot(incidentId, token);
      let devices: import('@cockpit/protocol').DeviceInfo[] = [];
      try {
        devices = await sim.devices();
      } catch {
        devices = [];
      }
      const telemetry: import('@cockpit/protocol').IncidentTelemetrySnapshot[] = [];
      const snapshotAt = Date.now();
      for (const device of devices) {
        const attributes = device.type === 'drone'
          ? ['heartbeat', 'global_position', 'attitude', 'battery', 'flight_status', 'video']
          : ['heartbeat', 'dock'];
        for (const attribute of attributes) {
          const topic = `${opts.orgId}/${device.id}/telemetry/${attribute}`;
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
              source: simConnected ? 'connected' : 'disconnected',
            });
          }
        }
      }
      return {
        ...snapshot,
        devices,
        telemetry,
        simulator: simConnected ? 'connected' : 'disconnected',
        ...incidentStore.communication(incidentId, token),
        events: incidentStore.eventsAfter(incidentId, token, afterSequence),
        summary: incidentStore.summary(incidentId, token),
      };
    },
    onCommand: async (cmd: Command): Promise<CommandAck> => {
      try {
        return await sim.command(cmd);
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    onSimStatus: (connected) => {
      simConnected = connected;
    },
    faults: () => faults,
  });

  const video = new VideoController({
    apiUrl: opts.videoApiUrl,
    rtspInternal: opts.videoRtspInternal,
    whepPublicUrl: opts.videoWhepPublicUrl,
    sampleFiles: opts.videoSampleFiles,
    orgId: opts.orgId,
    publish: hub.publish,
  });

  faults = new FaultController({
    kickClients: hub.kickClients,
    kickSimulator: hub.kickSimulator,
    video,
    droneIds: async () => (await sim.devices()).filter((d) => d.type === 'drone').map((d) => d.id),
  });

  app.use(cors({ origin: opts.corsOrigin.includes('*') ? '*' : opts.corsOrigin }));
  app.use(express.json());
  app.use((req, res, next) => {
    const authorization = req.get('authorization');
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined;
    const incidentToken = req.get('x-incident-token')?.trim() || bearer;
    if (incidentToken && incidentStore.isIncidentToken(incidentToken)) {
      if (req.path === '/api/devices' || req.path.startsWith('/api/control')) {
        return res.status(403).json({ error: 'incident guests cannot access organization control data' });
      }
    }
    next();
  });
  app.use((req, _res, next) => {
    if (req.method !== 'GET') console.log(`[backend] ${req.method} ${req.path} from ${req.ip} ua=${(req.get('user-agent') ?? '').slice(0, 40)} ref=${req.get('referer') ?? '-'}`);
    next();
  });

  app.get('/api/health', async (_req, res) => {
    res.json({
      status: 'ok',
      simulator: simConnected ? 'connected' : 'disconnected',
      video: (await video.isUp()) ? 'up' : 'down',
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
  });

  app.get('/api/devices', async (_req, res) => {
    try {
      const devices = await sim.devices();
      res.json({ devices, orgId: opts.orgId });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.use('/api/control', controlRouter(sim, video, faults, bugs));
  app.use('/api/incidents', incidentRouter(
    incidentStore,
    hub.io,
    sim,
    retained,
    () => simConnected,
  ));

  app.get('/dashboard', (_req, res) => res.sendFile(join(publicDir, 'dashboard.html')));
  app.use('/dashboard', express.static(publicDir));
  app.get('/', (_req, res) => res.redirect('/dashboard'));

  return { app, httpServer, io: hub.io, publish: hub.publish, sim, video, retained, faults, bugs, incidentStore };
}
