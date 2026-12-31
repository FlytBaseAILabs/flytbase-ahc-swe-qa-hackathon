import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { createApp } from '../src/app';
import { DEVICES_TOPIC, topic } from '@cockpit/protocol';

const SIM_SECRET = 'sim-secret';
let app: ReturnType<typeof createApp>;
let baseUrl = '';
let incidentLogDir = '';

beforeAll(async () => {
  incidentLogDir = mkdtempSync(join(tmpdir(), 'flytbase-incidents-'));
  app = createApp({
    simSharedSecret: SIM_SECRET,
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4', '/samples/sample-2.mp4'],
    incidentLogDir,
  });
  await new Promise<void>((r) => app.httpServer.listen(0, r));
  const addr = app.httpServer.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => {
  app.io.close();
  app.httpServer.close();
  rmSync(incidentLogDir, { recursive: true, force: true });
});

function connect(auth: Record<string, unknown>, ns = '/'): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(`${baseUrl}${ns}`, { auth, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}

describe('http', () => {
  it('serves health without auth and the dashboard page', async () => {
    const h = await request(app.app).get('/api/health');
    expect(h.status).toBe(200);
    expect(h.body.simulator).toBe('disconnected');
    const d = await request(app.app).get('/dashboard');
    expect(d.status).toBe(200);
    expect(d.text).toContain('Cockpit Control Panel');
  });

  it('validates control bodies and reports 502 when the simulator is unreachable', async () => {
    expect((await request(app.app).post('/api/control/sim').send({ action: 'bogus' })).status).toBe(400);
    expect((await request(app.app).post('/api/control/command').send({ deviceId: 'drone-1', type: 'fly' })).status).toBe(400);
    expect((await request(app.app).post('/api/control/command').send({ deviceId: 'drone-1', type: 'takeoff' })).status).toBe(502);
  });

  it('keeps injected bugs off by default and switches them independently of environment faults', async () => {
    expect((await request(app.app).get('/api/control/bugs')).body).toEqual({ bugs: [] });
    expect((await request(app.app).post('/api/control/bugs').send({
      kind: 'double-join',
      enabled: true,
    })).body).toEqual({ bugs: ['double-join'] });
    expect((await request(app.app).get('/api/control/fault')).body.faults).toEqual([]);
    expect((await request(app.app).post('/api/control/bugs').send({
      kind: 'not-a-bug',
      enabled: true,
    })).status).toBe(400);
    expect((await request(app.app).delete('/api/control/bugs')).body).toEqual({ bugs: [] });
  });

  it('creates scoped incidents, joins guests, isolates them, and closes live access', async () => {
    const createdA = await request(app.app).post('/api/incidents').send({
      title: 'Warehouse Fire',
      ownerName: 'Site Commander',
      ownerRole: 'Owner',
    });
    expect(createdA.status).toBe(201);

    const createdB = await request(app.app).post('/api/incidents').send({ title: 'Flood' });
    expect(createdB.status).toBe(201);

    const joined = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/join`)
      .send({ inviteToken: createdA.body.inviteToken, name: 'Fire Lead', role: 'Fire' });
    expect(joined.status).toBe(200);

    const participantToken = joined.body.participantToken;
    const participants = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/participants`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(participants.status).toBe(200);
    expect(participants.body.participants.map((p: { name: string }) => p.name)).toContain('Fire Lead');

    const located = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/participants/${joined.body.participant.id}/location`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ latitude: 18.5204, longitude: 73.8567 });
    expect(located.status).toBe(200);
    expect(located.body.incident.participants.find((p: { id: string }) => p.id === joined.body.participant.id).location)
      .toEqual(expect.objectContaining({ latitude: 18.5204, longitude: 73.8567 }));

    const marker = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/markers`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ kind: 'point', label: 'Tank 2', latitude: 18.5204, longitude: 73.8567 });
    expect(marker.status).toBe(201);
    expect(marker.body.marker.status).toBe('active');

    const superseding = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/markers`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({
        kind: 'point',
        label: 'Tank 2 - moved',
        latitude: 18.521,
        longitude: 73.857,
        supersedesId: marker.body.marker.id,
      });
    expect(superseding.status).toBe(201);

    const snapshotWithContext = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/snapshot`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(snapshotWithContext.status).toBe(200);
    expect(snapshotWithContext.body.markers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: marker.body.marker.id, status: 'superseded' }),
      expect.objectContaining({ label: 'Tank 2 - moved', status: 'active' }),
    ]));
    const catchUp = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/events?after=0`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(catchUp.status).toBe(200);
    expect(catchUp.body.events.map((event: { sequence: number }) => event.sequence)).toEqual(
      catchUp.body.events.map((event: { sequence: number }) => event.sequence).slice().sort((a: number, b: number) => a - b),
    );
    const cursor = catchUp.body.events[0].sequence;
    const incremental = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/events?after=${cursor}`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(incremental.body.events.every((event: { sequence: number }) => event.sequence > cursor)).toBe(true);
    const invalidCursor = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/events?after=-1`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(invalidCursor.status).toBe(400);

    const message = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/messages`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ body: 'All crews pull back', scope: 'broadcast', highVisibility: true });
    expect(message.status).toBe(201);

    const ack = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/messages/${message.body.message.id}/acknowledge`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(ack.status).toBe(200);
    expect(ack.body.acknowledgement.participantId).toBe(joined.body.participant.id);

    const observation = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/observations`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({
        text: 'Cylinder venting behind building C',
        latitude: 18.5204,
        longitude: 73.8567,
        markerId: superseding.body.marker.id,
      });
    expect(observation.status).toBe(201);

    const wrongIncident = await request(app.app)
      .get(`/api/incidents/${createdB.body.incident.id}/snapshot`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(wrongIncident.status).toBe(403);

    const wrongControl = await request(app.app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${participantToken}`);
    expect(wrongControl.status).toBe(403);

    const ended = await request(app.app)
      .post(`/api/incidents/${createdA.body.incident.id}/end`)
      .set('Authorization', `Bearer ${createdA.body.ownerToken}`);
    expect(ended.status).toBe(200);
    expect(ended.body.incident.status).toBe('closed');

    const liveAfterEnd = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/snapshot`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(liveAfterEnd.status).toBe(410);

    const history = await request(app.app)
      .get(`/api/incidents/${createdA.body.incident.id}/history`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(history.status).toBe(200);
    expect(history.body.incident.status).toBe('closed');
  });
});

describe('socket', () => {
  it('refuses a simulator without the shared secret', async () => {
    await expect(connect({ secret: 'wrong' }, '/sim')).rejects.toThrow('unauthorized');
  });

  it('accepts clients without auth, fans out publishes and replays retained values', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const client = await connect({ 'org-id': 'flytbase' });
    const t = topic('flytbase', 'drone-1', 'battery');

    const first = new Promise<unknown>((r) => client.once(t, r));
    client.emit('Subscribe', { topic: t });
    sim.emit('publish', { topic: t, payload: { percent: 77 } });
    expect(await first).toEqual({ percent: 77 });

    sim.emit('publish', { topic: DEVICES_TOPIC, payload: [{ id: 'drone-1', type: 'drone', name: 'Drone 1' }] });
    await new Promise((r) => setTimeout(r, 50));

    const late = await connect({});
    const replayedBattery = new Promise<unknown>((r) => late.once(t, r));
    const replayedDevices = new Promise<unknown>((r) => late.once(DEVICES_TOPIC, r));
    late.emit('Subscribe', { topic: t });
    late.emit('Subscribe', { topic: DEVICES_TOPIC });
    expect(await replayedBattery).toEqual({ percent: 77 });
    expect(await replayedDevices).toEqual([{ id: 'drone-1', type: 'drone', name: 'Drone 1' }]);

    const ack = await new Promise<{ ok: boolean; error?: string }>((r) => late.emit('command', { deviceId: 'drone-1' }, r));
    expect(ack.ok).toBe(false);

    sim.close();
    client.close();
    late.close();
  });

  it('isolates incident sockets and rejects guest control subscriptions', async () => {
    const created = await request(app.app).post('/api/incidents').send({ title: 'Scoped Incident' });
    const joined = await request(app.app)
      .post(`/api/incidents/${created.body.incident.id}/join`)
      .send({ inviteToken: created.body.inviteToken, name: 'Police Lead', role: 'Police' });
    const guest = await connect({
      incidentId: created.body.incident.id,
      participantToken: joined.body.participantToken,
    });

    const snapshot = new Promise<unknown>((resolve) => guest.once('IncidentSnapshot', resolve));
    guest.emit('IncidentSubscribe');
    expect(await snapshot).toEqual(expect.objectContaining({
      incident: expect.objectContaining({ id: created.body.incident.id, status: 'active' }),
    }));

    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const live = new Promise<unknown>((resolve) => guest.once('IncidentTelemetry', resolve));
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'battery'),
      payload: { percent: 64 },
    });
    expect(await live).toEqual(expect.objectContaining({
      topic: topic('flytbase', 'drone-1', 'battery'),
      payload: { percent: 64 },
      source: 'connected',
    }));

    const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) =>
      guest.emit('command', { deviceId: 'drone-1', type: 'takeoff' }, resolve)
    );
    expect(ack).toEqual({ ok: false, error: 'guest connections cannot control drones' });

    sim.close();
    guest.close();
  });
});
