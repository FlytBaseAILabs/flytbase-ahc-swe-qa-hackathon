import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { IncidentStore } from '../src/incidents/store';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('IncidentStore persistence and replay', () => {
  it('restores sequence, participants, communication, and closed history from the event log', () => {
    const directory = mkdtempSync(join(tmpdir(), 'incident-replay-'));
    directories.push(directory);
    const logPath = join(directory, 'incidents.jsonl');
    const first = new IncidentStore(logPath);
    const created = first.create('Warehouse Fire', 'Commander', 'Owner');
    const joined = first.join(created.incident.id, created.inviteToken, 'Fire Lead', 'Fire');
    const marker = first.createMarker(created.incident.id, joined.participantToken, {
      kind: 'point',
      label: 'Gate',
      latitude: 18.5,
      longitude: 73.8,
    });
    const message = first.createMessage(created.incident.id, joined.participantToken, {
      body: 'Keep gate clear',
      scope: 'broadcast',
      highVisibility: true,
    });
    first.acknowledgeMessage(created.incident.id, message.id, joined.participantToken);
    first.end(created.incident.id, created.ownerToken);

    const restored = new IncidentStore(logPath);
    const history = restored.getPublicHistory(created.incident.id, joined.participantToken);
    expect(history.incident.status).toBe('closed');
    expect(history.incident.participants.map((participant) => participant.name)).toContain('Fire Lead');
    expect(history.markers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: marker.id, status: 'active' }),
    ]));
    expect(history.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: message.id, acknowledgedBy: [expect.objectContaining({ participantName: 'Fire Lead' })] }),
    ]));
    expect(history.events.map((event) => event.sequence)).toEqual(
      history.events.map((event) => event.sequence).slice().sort((a, b) => a - b),
    );
    expect(restored.eventsAfter(created.incident.id, joined.participantToken, 2).length).toBeGreaterThan(0);
    expect(restored.summary(created.incident.id, joined.participantToken).activeMarkers).toHaveLength(1);
  });
});
