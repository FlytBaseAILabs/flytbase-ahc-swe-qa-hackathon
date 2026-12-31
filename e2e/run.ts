import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
  coordinateErrorMeters,
  observedFreshness,
  TELEMETRY_AGE_LIMITS_MS,
  uniqueOrderedSequences,
  VIDEO_AGE_LIMITS_MS,
} from './oracles.js';

type CheckStatus = 'passed' | 'failed' | 'skipped' | 'blocked';
type RunStatus = 'healthy' | 'unhealthy' | 'blocked';

interface CheckRecord {
  id: string;
  level: 1 | 2 | 3;
  requirements: string[];
  status: CheckStatus;
  durationMs: number;
  evidence?: unknown;
  error?: string;
}

interface MapProbe {
  entities: Array<{ id: string; latitude: number; longitude: number }>;
  telemetry: Record<string, Record<string, unknown>>;
  receivedAt: Record<string, Record<string, { ageMsAtReceipt: number; receivedAtMonotonicMs: number }>>;
  sourceConnected: Record<string, boolean>;
  selectedDeviceId: string | null;
}

interface IncidentParticipant {
  id: string;
  name: string;
  joinState: 'joined' | 'left';
  connection: 'connected' | 'disconnected';
  location?: { latitude: number; longitude: number; serverTimestamp: string };
}

interface IncidentSnapshot {
  incident: { id: string; status: 'active' | 'closed'; participants: IncidentParticipant[] };
  eventSequence: number;
  telemetry: Array<{
    deviceId: string;
    attribute: string;
    payload: Record<string, unknown>;
    serverTimestamp: string;
    serverAgeMs: number;
    source: 'connected' | 'disconnected';
  }>;
  markers: Array<{ id: string; label: string; latitude: number; longitude: number; status: string }>;
  messages: Array<{ id: string; body: string }>;
  events: Array<{ sequence: number; type: string }>;
  summary: { recentMessages: Array<{ id: string; body: string }> };
}

interface ControlState {
  running: boolean;
  tick: number;
  drones: Record<string, { latitude: number; longitude: number; battery: number }>;
}

interface BrowserMember {
  context: BrowserContext;
  page: Page;
}

const BASE_URL = (process.env.BASE_URL ?? 'http://127.0.0.1:5173').replace(/\/$/, '');
const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
const startedAt = new Date();
const outputDir = process.env.E2E_OUTPUT_DIR ??
  join(process.cwd(), 'artifacts', 'e2e', startedAt.toISOString().replaceAll(':', '-'));
const report = {
  schemaVersion: 1,
  runId: startedAt.toISOString(),
  status: 'blocked' as RunStatus,
  environment: { baseUrl: BASE_URL, apiUrl: API_URL },
  freshnessOracle: {
    telemetry: TELEMETRY_AGE_LIMITS_MS,
    video: VIDEO_AGE_LIMITS_MS,
    source: 'independent age/connection checks; does not import frontend freshness code',
  },
  checks: [] as CheckRecord[],
  artifacts: [] as string[],
  startedAt: startedAt.toISOString(),
  completedAt: '',
};
const injectedFaults = new Set<string>();
const managedIncidents = new Map<string, string>();
const members: BrowserMember[] = [];
let browser: Browser | undefined;
let environmentReady = false;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function api<T = unknown>(
  path: string,
  options: { method?: string; token?: string; body?: unknown; allowStatus?: number[] } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(`${API_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const body = await response.json() as T;
  if (!response.ok && !options.allowStatus?.includes(response.status)) {
    throw new Error(`${options.method ?? 'GET'} ${path} returned ${response.status}: ${JSON.stringify(body)}`);
  }
  return { status: response.status, body };
}

async function check<T>(
  id: string,
  level: 1 | 2 | 3,
  requirements: string[],
  action: () => Promise<T>,
): Promise<T | undefined> {
  const started = Date.now();
  try {
    const evidence = await action();
    report.checks.push({ id, level, requirements, status: 'passed', durationMs: Date.now() - started, evidence });
    return evidence;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    report.checks.push({ id, level, requirements, status: 'failed', durationMs: Date.now() - started, error: message });
    await clearInjectedFaults();
    await captureAll(`${id}-failed`);
    return undefined;
  }
}

async function capture(page: Page, name: string): Promise<void> {
  const file = join(outputDir, `${name}.png`);
  try {
    await page.screenshot({ path: file, timeout: 5_000 });
    report.artifacts.push(basename(file));
  } catch {
    report.artifacts.push(`${basename(file)} (capture unavailable)`);
  }
}

async function captureAll(name: string): Promise<void> {
  for (const [index, member] of members.entries()) {
    if (!member.page.isClosed()) await capture(member.page, `${name}-${index + 1}`);
  }
}

async function newMember(viewport = { width: 1280, height: 900 }): Promise<BrowserMember> {
  assert(browser, 'browser is not launched');
  const context = await browser.newContext({ viewport });
  await context.addInitScript(() => {
    sessionStorage.setItem('cockpit-e2e', '1');
  });
  const member = { context, page: await context.newPage() };
  members.push(member);
  return member;
}

async function waitFor<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  description: string,
  timeoutMs = 12_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let latest: T | undefined;
  while (Date.now() < end) {
    latest = await read();
    if (accept(latest)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out waiting for ${description}; last value: ${JSON.stringify(latest)}`);
}

async function incidentSnapshot(incidentId: string, token: string): Promise<IncidentSnapshot> {
  return (await api<IncidentSnapshot>(`/api/incidents/${incidentId}/snapshot`, { token })).body;
}

async function mapProbeIfReady(page: Page): Promise<MapProbe | null> {
  return page.evaluate(() => {
    const e2eWindow = window as Window & { __cockpitE2EMapSnapshot?: () => MapProbe };
    return e2eWindow.__cockpitE2EMapSnapshot?.() ?? null;
  });
}

async function readMapProbe(page: Page): Promise<MapProbe> {
  const probe = await mapProbeIfReady(page);
  assert(probe, 'read-only Cesium probe is unavailable; run the Vite development frontend');
  return probe;
}

async function incidentEventSequences(page: Page): Promise<number[]> {
  return page.locator('[data-testid^="incident-event-"]').evaluateAll((nodes) =>
    nodes.map((node) => Number(node.getAttribute('data-testid')?.replace('incident-event-', ''))),
  );
}

async function mediaState(page: Page): Promise<{
  currentTime: number;
  totalVideoFrames: number;
  readyState: number;
  paused: boolean;
  width: number;
  height: number;
}> {
  return page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>('video[data-testid="video-player"]');
    return video
      ? {
          currentTime: video.currentTime,
          totalVideoFrames: video.getVideoPlaybackQuality().totalVideoFrames,
          readyState: video.readyState,
          paused: video.paused,
          width: video.videoWidth,
          height: video.videoHeight,
        }
      : { currentTime: 0, totalVideoFrames: 0, readyState: 0, paused: true, width: 0, height: 0 };
  });
}

async function waitForFrozenVideoObservation(page: Page, stableForMs: number, timeoutMs: number): Promise<{
  label: string;
  media: Awaited<ReturnType<typeof mediaState>>;
  stableForMs: number;
}> {
  const deadline = Date.now() + timeoutMs;
  let previousFrameCount: number | undefined;
  let unchangedSince = Date.now();
  let latest: {
    label: string;
    media: Awaited<ReturnType<typeof mediaState>>;
    stableForMs: number;
  } | undefined;

  while (Date.now() < deadline) {
    const [label, media] = await Promise.all([
      page.getByTestId('video-state').innerText(),
      mediaState(page),
    ]);
    const sampledAt = Date.now();
    if (media.totalVideoFrames !== previousFrameCount) {
      previousFrameCount = media.totalVideoFrames;
      unchangedSince = sampledAt;
    }
    latest = {
      label: label.trim().toLowerCase(),
      media,
      stableForMs: sampledAt - unchangedSince,
    };
    if (latest.stableForMs >= stableForMs && latest.label !== 'live') return latest;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for frozen video frames and a non-live label; last value: ${JSON.stringify(latest)}`);
}

function parseDisplayedNumber(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseFloat(value.replace(/[^\d.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function telemetryItem(snapshot: IncidentSnapshot, deviceId: string, attribute: string) {
  return snapshot.telemetry.find((item) => item.deviceId === deviceId && item.attribute === attribute);
}

function activeFreshnessLabel(page: Page): Promise<string> {
  return page.getByTestId('telemetry-freshness').innerText().then((text) => text.trim().split(/\s+/)[0].toLowerCase());
}

function incidentFreshnessLabel(page: Page): Promise<string> {
  return page.getByTestId('incident-freshness').innerText().then((text) => text.trim().split(/\s+/).at(-1)!.toLowerCase());
}

async function uiSocketStatus(page: Page): Promise<string> {
  const text = await page.getByTestId('incident-live-ribbon').innerText();
  const match = /Socket\s+(connected|reconnecting|disconnected)/i.exec(text);
  return match?.[1].toLowerCase() ?? 'unknown';
}

function mapEntity(probe: MapProbe, id: string) {
  return probe.entities.find((entity) => entity.id === id);
}

async function clearInjectedFaults(): Promise<string[]> {
  const errors: string[] = [];
  for (const key of injectedFaults) {
    const [kind, deviceId] = key.split(':');
    const query = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
    try {
      await api(`/api/control/fault/${encodeURIComponent(kind)}${query}`, { method: 'DELETE' });
      injectedFaults.delete(key);
    } catch (error) {
      errors.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

async function closeManagedIncidents(): Promise<string[]> {
  const errors: string[] = [];
  for (const [incidentId, ownerToken] of managedIncidents) {
    try {
      await api(`/api/incidents/${incidentId}/end`, { method: 'POST', token: ownerToken });
      managedIncidents.delete(incidentId);
    } catch (error) {
      errors.push(`${incidentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

async function run(): Promise<void> {
  await mkdir(outputDir, { recursive: true });

  try {
    const [healthResult, controlResult, faultResult] = await Promise.all([
      api<{ status: string; simulator: string; video: string }>('/api/health'),
      api<ControlState>('/api/control/state'),
      api<{ faults: Array<{ kind: string; deviceId?: string }> }>('/api/control/fault'),
    ]);
    assert(healthResult.body.status === 'ok', 'backend health is not ok');
    assert(healthResult.body.simulator === 'connected', 'simulator must be connected before the run');
    assert(healthResult.body.video === 'up', 'MediaMTX must be up before the run');
    assert(controlResult.body.running, 'simulator must be running before the run');
    assert(faultResult.body.faults.length === 0, 'pre-existing faults make this run inconclusive; clear them first');
    report.checks.push({
      id: 'environment.preflight',
      level: 1,
      requirements: ['§8.1', '§8.3'],
      status: 'passed',
      durationMs: 0,
      evidence: {
        simulator: healthResult.body.simulator,
        video: healthResult.body.video,
        droneCount: Object.keys(controlResult.body.drones).length,
        preExistingFaults: 0,
      },
    });

    browser = await chromium.launch({ headless: true });
    environmentReady = true;
    const owner = await newMember({ width: 390, height: 844 });
    await owner.page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await owner.page.getByTestId('start-incident').click();
    await owner.page.waitForURL(/\/incident\/[^/]+$/);
    const incidentId = new URL(owner.page.url()).pathname.split('/').at(-1)!;
    const ownerCredentials = await owner.page.evaluate((id) => ({
      ownerToken: sessionStorage.getItem(`incident-owner-token:${id}`),
      inviteToken: sessionStorage.getItem(`incident-invite-token:${id}`),
    }), incidentId);
    assert(ownerCredentials.ownerToken && ownerCredentials.inviteToken, 'owner session did not retain scoped credentials');
    managedIncidents.set(incidentId, ownerCredentials.ownerToken);
    await waitFor(
      () => owner.page.getByTestId('incident-status').innerText(),
      (text) => text.toLowerCase() === 'active',
      'owner incident room',
    );
    await capture(owner.page, 'owner-mobile-room');

    const guest = await newMember();
    await guest.page.goto(new URL(`/join/${incidentId}/${ownerCredentials.inviteToken}`, BASE_URL).toString());
    await guest.page.getByTestId('incident-name').fill('E2E Guest');
    await guest.page.getByTestId('incident-role').fill('Responder');
    let joinRequestCount = 0;
    guest.page.on('request', (request) => {
      if (request.method() === 'POST' &&
        new URL(request.url()).pathname === `/api/incidents/${incidentId}/join`) {
        joinRequestCount += 1;
      }
    });
    await guest.page.route('**/api/incidents/*/join', async (route) => {
      const request = route.request();
      if (request.method() === 'POST' &&
        new URL(request.url()).pathname === `/api/incidents/${incidentId}/join`) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await route.continue();
    });
    const joinButton = guest.page.getByTestId('incident-join');
    const joinBounds = await joinButton.boundingBox();
    assert(joinBounds, 'join button is not visible for the double-click test');
    const clickX = joinBounds.x + joinBounds.width / 2;
    const clickY = joinBounds.y + joinBounds.height / 2;
    await guest.page.mouse.click(clickX, clickY);
    await guest.page.mouse.click(clickX, clickY);
    await guest.page.waitForURL(new RegExp(`/incident/${incidentId}$`));
    const guestCredentials = await guest.page.evaluate((id) => ({
      participantId: sessionStorage.getItem(`incident-participant-id:${id}`),
      participantToken: sessionStorage.getItem(`incident-participant-token:${id}`),
    }), incidentId);
    assert(guestCredentials.participantId && guestCredentials.participantToken, 'guest session did not retain participant credentials');

    await check('L1.mobile-room-layout', 1, ['FR-2.1', '§8.2'], async () => {
      const layout = await owner.page.evaluate(() => ({
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        mapBounds: document.querySelector<HTMLElement>('[data-testid="map-canvas"]')?.getBoundingClientRect().toJSON(),
      }));
      assert(layout.documentWidth <= layout.viewportWidth + 1, `mobile layout overflows horizontally: ${JSON.stringify(layout)}`);
      assert(layout.mapBounds && layout.mapBounds.width > 0 && layout.mapBounds.height > 0, 'map canvas has no visible area');
      return layout;
    });

    await check('L1.owner-guest-join', 1, ['FR-1.1', 'FR-1.3', 'FR-1.4'], async () => {
      const joinState = await waitFor(async () => {
        const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
        const matchingGuests = snapshot.incident.participants.filter((item) => item.name === 'E2E Guest');
        return { snapshot, matchingGuests };
      }, (value) => value.matchingGuests.length === joinRequestCount, 'every double-click join request to reach API state');
      const { snapshot, matchingGuests } = joinState;
      assert(joinRequestCount === 1 && matchingGuests.length === 1 && snapshot.incident.participants.length === 2,
        `double-click join did not create exactly one guest: ${JSON.stringify({
          joinRequestCount,
          matchingGuestIds: matchingGuests.map((participant) => participant.id),
          participants: snapshot.incident.participants.map(({ id, name }) => ({ id, name })),
        })}`);
      assert(matchingGuests[0]?.id === guestCredentials.participantId, 'guest session is not the single participant recorded by the API');
      await waitFor(
        () => owner.page.getByTestId(`incident-participant-${guestCredentials.participantId}`).count(),
        (count) => count === 1,
        'guest participant in owner UI',
      );
      return {
        participantCount: snapshot.incident.participants.length,
        guestId: guestCredentials.participantId,
        joinRequestCount,
        matchingGuestIds: matchingGuests.map((participant) => participant.id),
      };
    });

    const markerLabel = `E2E marker ${startedAt.getTime()}`;
    const markerCoordinates = { latitude: 37.422, longitude: -122.084 };
    await guest.page.getByTestId('incident-location-lat').fill(String(markerCoordinates.latitude));
    await guest.page.getByTestId('incident-location-lon').fill(String(markerCoordinates.longitude));
    await guest.page.getByTestId('incident-location-update').click();
    await guest.page.getByTestId('incident-marker-label').fill(markerLabel);
    await guest.page.getByLabel('Marker latitude').fill(String(markerCoordinates.latitude));
    await guest.page.getByLabel('Marker longitude').fill(String(markerCoordinates.longitude));
    await guest.page.getByTestId('incident-marker-create').click();

    await owner.page.getByTestId('incident-message-body').fill('E2E shared update');
    await owner.page.getByTestId('incident-message-send').click();

    await check('L3.shared-marker-message', 3, ['FR-4.1', 'FR-4.2', 'FR-4.4'], async () => {
      const snapshot = await waitFor(
        () => incidentSnapshot(incidentId, ownerCredentials.ownerToken!),
        (value) => value.markers.some((marker) => marker.label === markerLabel) &&
          value.messages.some((message) => message.body === 'E2E shared update'),
        'shared marker and message in API truth',
      );
      const marker = snapshot.markers.find((item) => item.label === markerLabel)!;
      const guestParticipant = snapshot.incident.participants.find((item) => item.id === guestCredentials.participantId);
      assert(guestParticipant?.location, 'guest location is missing from API truth');

      const guestProbe = await waitFor(
        () => mapProbeIfReady(guest.page),
        (value) => Boolean(value &&
          mapEntity(value, `marker:${marker.id}`) &&
          mapEntity(value, `participant:${guestCredentials.participantId}`)),
        'guest Cesium probe with marker and participant entities',
      );
      assert(guestProbe, 'guest Cesium probe became unavailable after readiness check');
      const renderedMarker = mapEntity(guestProbe, `marker:${marker.id}`)!;
      const renderedParticipant = mapEntity(guestProbe, `participant:${guestCredentials.participantId}`)!;
      const markerErrorMeters = coordinateErrorMeters(renderedMarker, marker);
      const participantErrorMeters = coordinateErrorMeters(renderedParticipant, guestParticipant.location);
      assert(markerErrorMeters < 20, `rendered marker is ${markerErrorMeters.toFixed(1)}m from API truth`);
      assert(participantErrorMeters < 20, `rendered participant is ${participantErrorMeters.toFixed(1)}m from API truth`);
      return {
        markerId: marker.id,
        markerErrorMeters,
        participantErrorMeters,
        messages: snapshot.messages.length,
      };
    });

    const control = (await api<ControlState>('/api/control/state')).body;
    const droneId = Object.keys(control.drones)[0];
    assert(droneId, 'simulator has no drone state');
    await check('L2.telemetry-map-alignment', 2, ['FR-2.2', 'FR-3.1', 'FR-3.2'], async () => {
      const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
      const battery = telemetryItem(snapshot, droneId, 'battery');
      assert(battery, `incident API has no battery payload for ${droneId}`);
      const expectedBattery = control.drones[droneId].battery;
      const probe = await waitFor(
        () => readMapProbe(owner.page),
        (value) => Boolean(value.telemetry[droneId]?.battery),
        `${droneId} telemetry in UI state`,
      );
      const uiBattery = probe.telemetry[droneId].battery as { percent?: number };
      const displayedBattery = parseDisplayedNumber(await owner.page.getByTestId('telemetry-battery').textContent());
      assert(typeof uiBattery.percent === 'number', 'UI telemetry store has no battery percentage');
      assert(displayedBattery !== undefined, 'battery value is not visible in telemetry panel');
      const apiBatteryPercent = battery.payload.percent;
      assert(typeof apiBatteryPercent === 'number', 'API battery payload has no percentage');
      assert(Math.abs(apiBatteryPercent - expectedBattery) <= 1, 'API battery does not match simulator truth');
      assert(Math.abs(uiBattery.percent - apiBatteryPercent) <= 1, 'UI telemetry does not match incident API truth');
      assert(Math.abs(displayedBattery - uiBattery.percent) <= 1, 'visible battery does not match rendered UI state');
      const simPosition = control.drones[droneId];
      const map = await waitFor(
        () => readMapProbe(owner.page),
        (value) => Boolean(mapEntity(value, droneId)),
        `${droneId} rendered map entity`,
      );
      const renderedDrone = mapEntity(map, droneId)!;
      const mapErrorMeters = coordinateErrorMeters(renderedDrone, simPosition);
      assert(mapErrorMeters < 100, `drone map position is ${mapErrorMeters.toFixed(1)}m from simulator truth`);
      return { droneId, expectedBattery, uiBattery: uiBattery.percent, displayedBattery, mapErrorMeters };
    });

    await check('L2.telemetry-drone-attribution', 2, ['FR-3.1', 'FR-3.2'], async () => {
      const truth = (await api<ControlState>('/api/control/state')).body;
      const droneIds = Object.keys(truth.drones).slice(0, 2);
      assert(droneIds.length === 2, `two drones are required to verify telemetry ownership; found ${droneIds.length}`);
      const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
      const probe = await waitFor(
        () => readMapProbe(owner.page),
        (value) => droneIds.every((id) => value.telemetry[id]?.global_position && mapEntity(value, id)),
        'both drone telemetry records and map entities',
      );
      const comparisons = droneIds.map((id) => {
        const apiItem = telemetryItem(snapshot, id, 'global_position');
        const apiPosition = apiItem?.payload.position as { latitude?: unknown; longitude?: unknown } | undefined;
        const uiPayload = probe.telemetry[id]?.global_position as {
          position?: { latitude?: unknown; longitude?: unknown };
        } | undefined;
        const uiPosition = uiPayload?.position;
        const simulatorPosition = truth.drones[id];
        const renderedDrone = mapEntity(probe, id);
        const toCoordinate = (position: { latitude?: unknown; longitude?: unknown } | undefined, source: string) => {
          assert(position && typeof position.latitude === 'number' && typeof position.longitude === 'number',
            `${id} ${source} has no valid global position`);
          return { latitude: position.latitude, longitude: position.longitude };
        };
        const apiCoordinate = toCoordinate(apiPosition, 'API truth');
        const uiCoordinate = toCoordinate(uiPosition, 'UI telemetry');
        assert(simulatorPosition && renderedDrone, `${id} simulator or map state is missing`);
        return {
          droneId: id,
          apiPosition: apiCoordinate,
          uiPosition: uiCoordinate,
          simulatorPosition: { latitude: simulatorPosition.latitude, longitude: simulatorPosition.longitude },
          renderedPosition: { latitude: renderedDrone.latitude, longitude: renderedDrone.longitude },
          uiErrorMeters: coordinateErrorMeters(uiCoordinate, apiCoordinate),
          apiSimulatorErrorMeters: coordinateErrorMeters(apiCoordinate, simulatorPosition),
          mapErrorMeters: coordinateErrorMeters(renderedDrone, apiCoordinate),
        };
      });
      const pairSeparationMeters = coordinateErrorMeters(comparisons[0].apiPosition, comparisons[1].apiPosition);
      assert(pairSeparationMeters > 100,
        `test drones are not separated enough to distinguish attribution: ${pairSeparationMeters.toFixed(1)}m`);
      for (const comparison of comparisons) {
        assert(comparison.apiSimulatorErrorMeters < 100,
          `${comparison.droneId} API position differs from simulator truth: ${JSON.stringify(comparison)}`);
        assert(comparison.uiErrorMeters < 100 && comparison.mapErrorMeters < 100,
          `${comparison.droneId} telemetry is attributed to the wrong drone: ${JSON.stringify(comparison)}`);
      }
      return { comparisons, pairSeparationMeters };
    });

    await check('L2.video-frame-alignment', 2, ['FR-3.3', '§8.1'], async () => {
      const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
      const video = telemetryItem(snapshot, droneId, 'video')?.payload as { enabled?: boolean } | undefined;
      assert(video?.enabled, `simulator/API says ${droneId} video is not enabled`);
      await waitFor(
        () => mediaState(owner.page),
        (state) => state.readyState >= 2 && state.width > 0 && state.height > 0,
        'decoded video frame',
        15_000,
      );
      const stateLabel = await waitFor(
        () => owner.page.getByTestId('video-state').innerText(),
        (value) => value.trim().toLowerCase() === 'live',
        'video UI state to become live',
        10_000,
      );
      const before = await mediaState(owner.page);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const after = await mediaState(owner.page);
      assert(after.totalVideoFrames > before.totalVideoFrames, 'decoded video frame count did not advance');
      return { before, after, stateLabel: stateLabel.trim().toLowerCase(), apiEnabled: video.enabled };
    });

    const isolationIncident = (await api<{ incident: { id: string }; ownerToken: string }>('/api/incidents', {
      method: 'POST',
      body: { title: `E2E isolation ${startedAt.getTime()}` },
    })).body;
    managedIncidents.set(isolationIncident.incident.id, isolationIncident.ownerToken);
    await check('L3.guest-isolation', 3, ['FR-1.6', '§8.4'], async () => {
      const wrongIncident = await api(`/api/incidents/${isolationIncident.incident.id}/snapshot`, {
        token: guestCredentials.participantToken!,
        allowStatus: [403],
      });
      const orgControl = await api('/api/control/state', {
        token: guestCredentials.participantToken!,
        allowStatus: [403],
      });
      assert(wrongIncident.status === 403, `guest received incident B with status ${wrongIncident.status}`);
      assert(orgControl.status === 403, `guest received organization control state with status ${orgControl.status}`);
      return { crossIncidentStatus: wrongIncident.status, organizationControlStatus: orgControl.status };
    });

    await check('L2.video-freeze-detection', 2, ['FR-3.3', '§8.1'], async () => {
      const liveLabel = await waitFor(
        () => owner.page.getByTestId('video-state').innerText(),
        (value) => value.trim().toLowerCase() === 'live',
        'video UI state to become live before freeze injection',
        20_000,
      );
      const before = await mediaState(owner.page);
      assert(before.readyState >= 2, 'video must have decoded frames before freeze injection');
      await api('/api/control/fault', {
        method: 'POST',
        body: { kind: 'video-freeze', deviceId: droneId, seconds: 12 },
      });
      injectedFaults.add(`video-freeze:${droneId}`);
      const frozenObservation = await waitForFrozenVideoObservation(owner.page, 3_000, 10_000);
      const frozenState = frozenObservation.label;
      const frozenAt = frozenObservation.media;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const frozenAfter = await mediaState(owner.page);
      assert(frozenAfter.totalVideoFrames === frozenAt.totalVideoFrames,
        `decoded video frames kept arriving after the stream was frozen (${frozenAt.totalVideoFrames} -> ${frozenAfter.totalVideoFrames})`);
      await api(`/api/control/fault/video-freeze?deviceId=${encodeURIComponent(droneId)}`, { method: 'DELETE' });
      injectedFaults.delete(`video-freeze:${droneId}`);
      await waitFor(
        () => owner.page.getByTestId('video-state').innerText(),
        (value) => value.trim().toLowerCase() === 'live',
        'video recovery after clearing freeze',
        12_000,
      );
      return {
        initialLabel: liveLabel.trim().toLowerCase(),
        frozenState,
        before,
        frozenAt,
        frozenStableForMs: frozenObservation.stableForMs,
        frozenAfter,
        recoveredLabel: 'live',
        faultKind: 'video-freeze',
        deviceId: droneId,
      };
    });

    await check('L2.telemetry-freshness-transitions', 2, ['FR-3.2', '§8.1'], async () => {
      const freshnessSnapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
      const freshnessSnapshotReceivedAt = performance.now();
      const baselineItem = telemetryItem(freshnessSnapshot, droneId, 'global_position');
      assert(baselineItem, 'API truth has no global-position timestamp for freshness checks');
      const baselineAge = baselineItem.serverAgeMs + performance.now() - freshnessSnapshotReceivedAt;
      const viewerConnected = await uiSocketStatus(owner.page) === 'connected';
      const baselineExpected = observedFreshness(
        baselineAge,
        viewerConnected,
        baselineItem.source === 'connected',
      );
      const baselineActual = await activeFreshnessLabel(owner.page);
      assert(viewerConnected && baselineExpected === 'live' && baselineActual === baselineExpected,
        `baseline freshness mismatch: viewerConnected=${viewerConnected}, expected ${baselineExpected}, UI showed ${baselineActual}`);

      await api('/api/control/fault', {
        method: 'POST',
        body: { kind: 'socket-delay', value: 3_500, seconds: 15 },
      });
      injectedFaults.add('socket-delay');
      const delayed = await waitFor(async () => {
        const [snapshot, probe] = await Promise.all([
          incidentSnapshot(incidentId, ownerCredentials.ownerToken!),
          readMapProbe(owner.page),
        ]);
        const currentPayload = telemetryItem(snapshot, droneId, 'global_position')?.payload;
        const source = telemetryItem(snapshot, droneId, 'global_position')?.source;
        const displayedPayload = probe.telemetry[droneId]?.global_position as { timestamp?: number } | undefined;
        const currentTimestamp = currentPayload?.timestamp;
        const displayedTimestamp = displayedPayload?.timestamp;
        const lagMs = typeof currentTimestamp === 'number' && typeof displayedTimestamp === 'number'
          ? Math.max(0, currentTimestamp - displayedTimestamp)
          : null;
        return {
          lagMs,
          source,
          viewerConnected: await uiSocketStatus(owner.page) === 'connected',
          actual: await activeFreshnessLabel(owner.page),
        };
      }, (value) => value.lagMs !== null &&
        observedFreshness(value.lagMs, value.viewerConnected, value.source === 'connected') === 'delayed' &&
        value.actual === 'delayed',
      'UI freshness to reach delayed after the independent lag threshold', 4_000);
      const delayedExpected = observedFreshness(delayed.lagMs, delayed.viewerConnected, delayed.source === 'connected');
      assert(delayedExpected === 'delayed', `oracle classified delayed telemetry as ${delayedExpected}`);
      assert(delayed.actual === delayedExpected,
        `independent oracle expected ${delayedExpected} at ${delayed.lagMs}ms lag, UI showed ${delayed.actual}`);
      await api('/api/control/fault/socket-delay', { method: 'DELETE' });
      injectedFaults.delete('socket-delay');
      await waitFor(async () => {
        const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
        const latest = telemetryItem(snapshot, droneId, 'global_position');
        const probe = await readMapProbe(owner.page);
        const shown = probe.telemetry[droneId]?.global_position as { timestamp?: number } | undefined;
        return latest && typeof latest.payload.timestamp === 'number' && typeof shown?.timestamp === 'number'
          ? Math.max(0, latest.payload.timestamp - shown.timestamp)
          : Number.POSITIVE_INFINITY;
      }, (lag) => lag < TELEMETRY_AGE_LIMITS_MS.live, 'telemetry recovery to live', 12_000);

      await api('/api/control/fault', {
        method: 'POST',
        body: { kind: 'socket-drop', value: 100, seconds: 20 },
      });
      injectedFaults.add('socket-drop');
      const stale = await waitFor(async () => {
        const latestSnapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
        const snapshotReceivedAt = performance.now();
        const latest = telemetryItem(latestSnapshot, droneId, 'global_position');
        assert(latest, 'API global-position telemetry disappeared during a drop fault');
        const ageMs = latest.serverAgeMs + performance.now() - snapshotReceivedAt;
        const actual = await activeFreshnessLabel(owner.page);
        const viewerConnected = await uiSocketStatus(owner.page) === 'connected';
        const expected = observedFreshness(ageMs, viewerConnected, latest.source === 'connected');
        assert(expected !== 'stale' || actual !== 'live',
          `UI reported live while independent telemetry age was stale at ${ageMs}ms`);
        assert(ageMs < TELEMETRY_AGE_LIMITS_MS.delayed + 1_000 || actual === 'stale',
          `UI remained ${actual} more than one second after telemetry became stale at ${ageMs}ms`);
        return {
          ageMs,
          actual,
          source: latest.source,
          viewerConnected,
        };
      }, (value) =>
        observedFreshness(value.ageMs, value.viewerConnected, value.source === 'connected') === 'stale' &&
        value.actual === 'stale',
      'UI freshness to reach stale within one refresh interval of the independent age threshold',
      TELEMETRY_AGE_LIMITS_MS.delayed + 2_000);
      const staleExpected = observedFreshness(stale.ageMs, stale.viewerConnected, stale.source === 'connected');
      assert(staleExpected === 'stale', `oracle classified dropped telemetry as ${staleExpected}`);
      assert(stale.actual === staleExpected,
        `independent oracle expected stale at ${stale.ageMs}ms age, UI showed ${stale.actual}`);
      await api('/api/control/fault/socket-drop', { method: 'DELETE' });
      injectedFaults.delete('socket-drop');
      await waitFor(async () => {
        const snapshot = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
        const snapshotReceivedAt = performance.now();
        const item = telemetryItem(snapshot, droneId, 'global_position');
        return item
          ? observedFreshness(item.serverAgeMs + performance.now() - snapshotReceivedAt, true, item.source === 'connected')
          : 'unavailable';
      }, (state) => state === 'live', 'telemetry recovery after dropped updates', 8_000);
      await api('/api/control/fault', {
        method: 'POST',
        body: { kind: 'socket-refuse', seconds: 7 },
      });
      injectedFaults.add('socket-refuse');
      const disconnected = await waitFor(
        () => activeFreshnessLabel(owner.page),
        (state) => state === 'disconnected',
        'viewer disconnect freshness',
        3_000,
      );
      await waitFor(
        () => uiSocketStatus(owner.page),
        (status) => status === 'connected',
        'owner socket recovery after refusal window',
        12_000,
      );
      await waitFor(
        () => uiSocketStatus(guest.page),
        (status) => status === 'connected',
        'guest socket recovery after refusal window',
        12_000,
      );
      await api('/api/control/fault/socket-refuse', { method: 'DELETE' });
      injectedFaults.delete('socket-refuse');
      return {
        baseline: baselineActual,
        delayedLagMs: delayed.lagMs,
        delayed: delayed.actual,
        staleAgeMs: stale.ageMs,
        stale: stale.actual,
        disconnected,
      };
    });

    await guest.page.getByTestId('incident-message-body').fill('E2E reconnect replay');
    await guest.page.getByTestId('incident-message-send').click();
    const lateJoiner = await newMember();
    await lateJoiner.page.goto(new URL(`/join/${incidentId}/${ownerCredentials.inviteToken}`, BASE_URL).toString());
    await lateJoiner.page.getByTestId('incident-name').fill('E2E Late Joiner');
    await lateJoiner.page.getByTestId('incident-role').fill('Reviewer');
    await lateJoiner.page.getByTestId('incident-join').click();
    await lateJoiner.page.waitForURL(new RegExp(`/incident/${incidentId}$`));
    const lateCredentials = await lateJoiner.page.evaluate((id) => ({
      participantToken: sessionStorage.getItem(`incident-participant-token:${id}`),
    }), incidentId);
    assert(lateCredentials.participantToken, 'late joiner did not receive a participant token');

    await check('L3.late-join-catchup', 3, ['FR-5.1', 'FR-5.2', '§8.5'], async () => {
      await waitFor(
        () => lateJoiner.page.getByTestId('incident-summary').count(),
        (count) => count === 1,
        'late-join summary',
      );
      const snapshot = await incidentSnapshot(incidentId, lateCredentials.participantToken!);
      const marker = snapshot.markers.find((item) => item.label === markerLabel);
      const message = snapshot.messages.find((item) => item.body === 'E2E shared update');
      assert(marker && message, 'late-join API snapshot omitted prior marker or message');
      assert(await lateJoiner.page.getByTestId(`incident-message-${message.id}`).count() === 1,
        'late joiner did not render the prior message exactly once');
      const apiEvents = snapshot.events.map(({ sequence, type }) => ({ sequence, type }));
      const expectedSequences = apiEvents.map((event) => event.sequence).sort((a, b) => a - b);
      const timelineState = await waitFor(
        async () => ({ apiEvents, uiSequences: await incidentEventSequences(lateJoiner.page) }),
        (value) => JSON.stringify(value.uiSequences) === JSON.stringify(expectedSequences),
        'late-join timeline to match API event sequence',
      );
      const sequences = timelineState.uiSequences;
      assert(uniqueOrderedSequences(sequences), `late-join timeline is duplicated or out of order: ${sequences}`);
      return {
        markerId: marker.id,
        messageId: message.id,
        timelineEventCount: sequences.length,
        apiEvents: timelineState.apiEvents,
        uiSequences: timelineState.uiSequences,
      };
    });

    await check('L3.reconnect-replay-deduplication', 3, ['FR-5.2', '§8.3', '§8.5'], async () => {
      const before = await incidentSnapshot(incidentId, ownerCredentials.ownerToken!);
      await api('/api/control/fault', { method: 'POST', body: { kind: 'socket-kick' } });
      const reconnectState = await waitFor(async () => {
        const [snapshot, ownerSocket, guestSocket, lateJoinerSocket, ownerSequences, guestSequences, lateJoinerSequences] =
          await Promise.all([
            incidentSnapshot(incidentId, ownerCredentials.ownerToken!),
            uiSocketStatus(owner.page),
            uiSocketStatus(guest.page),
            uiSocketStatus(lateJoiner.page),
            incidentEventSequences(owner.page),
            incidentEventSequences(guest.page),
            incidentEventSequences(lateJoiner.page),
          ]);
        const activeParticipants = snapshot.incident.participants.filter((participant) => participant.joinState === 'joined');
        const apiEvents = snapshot.events.map(({ sequence, type }) => ({ sequence, type }));
        const expectedSequences = apiEvents.map((event) => event.sequence).sort((a, b) => a - b);
        const uiSequences = {
          owner: ownerSequences,
          guest: guestSequences,
          lateJoiner: lateJoinerSequences,
        };
        return {
          apiEvents,
          apiEventSequence: snapshot.eventSequence,
          participantConnections: activeParticipants.map(({ name, connection }) => ({ name, connection })),
          socketStatuses: { owner: ownerSocket, guest: guestSocket, lateJoiner: lateJoinerSocket },
          uiSequences,
          messages: snapshot.messages,
          markers: snapshot.markers,
          expectedSequences,
        };
      }, (value) => {
        const allConnected = Object.values(value.socketStatuses).every((status) => status === 'connected') &&
          value.participantConnections.every((participant) => participant.connection === 'connected');
        const allTimelinesMatch = Object.values(value.uiSequences).every((sequences) =>
          JSON.stringify(sequences) === JSON.stringify(value.expectedSequences));
        return allConnected && allTimelinesMatch;
      }, 'reconnect API and all UI event sequences to match', 12_000);
      const sequences = reconnectState.uiSequences.owner;
      assert(uniqueOrderedSequences(sequences), `owner timeline duplicated or reordered events after reconnect: ${JSON.stringify({
        apiEvents: reconnectState.apiEvents,
        uiSequences: reconnectState.uiSequences,
      })}`);
      const expectedMarkerIds = reconnectState.markers
        .filter((marker) => marker.status === 'active')
        .map((marker) => `marker:${marker.id}`)
        .sort();
      const mapProbe = await waitFor(
        () => mapProbeIfReady(owner.page),
        (value) => Boolean(value && expectedMarkerIds.every((id) => value.entities.some((entity) => entity.id === id))),
        'active API markers to appear on the map after reconnect',
      );
      assert(mapProbe, 'map probe became unavailable after reconnect');
      const renderedMarkerIds = mapProbe.entities
        .filter((entity) => entity.id.startsWith('marker:'))
        .map((entity) => entity.id)
        .sort();
      assert(JSON.stringify(renderedMarkerIds) === JSON.stringify(expectedMarkerIds),
        `rendered markers differ from API after reconnect: ${JSON.stringify({ expectedMarkerIds, renderedMarkerIds })}`);
      for (const message of reconnectState.messages) {
        const count = await owner.page.getByTestId(`incident-message-${message.id}`).count();
        assert(count <= 1, `message ${message.id} rendered ${count} times after reconnect`);
      }
      assert(reconnectState.apiEventSequence >= before.eventSequence, 'event cursor moved backwards');
      return {
        beforeSequence: before.eventSequence,
        afterSequence: reconnectState.apiEventSequence,
        apiEvents: reconnectState.apiEvents,
        uiSequences: reconnectState.uiSequences,
        markerIds: renderedMarkerIds,
        participantConnections: reconnectState.participantConnections,
      };
    });

    await check('L3.closed-history-read-only', 3, ['FR-1.5', 'FR-5.3', '§8.4', '§8.5'], async () => {
      await owner.page.getByTestId('incident-end').click();
      const closed = await waitFor(
        () => incidentSnapshot(incidentId, ownerCredentials.ownerToken!).catch(async () => {
          const history = await api<IncidentSnapshot>(`/api/incidents/${incidentId}/history`, { token: ownerCredentials.ownerToken! });
          return history.body;
        }),
        (snapshot) => snapshot.incident.status === 'closed',
        'closed incident history',
      );
      await waitFor(
        () => owner.page.getByTestId('incident-status').innerText(),
        (status) => status.toLowerCase() === 'closed',
        'closed state in owner UI',
      );
      await waitFor(
        () => lateJoiner.page.getByTestId('incident-status').innerText(),
        (status) => status.toLowerCase() === 'closed',
        'closed state in late-joiner UI',
      );
      const history = await api<IncidentSnapshot>(`/api/incidents/${incidentId}/history`, { token: ownerCredentials.ownerToken! });
      const lateHistory = await api<IncidentSnapshot>(`/api/incidents/${incidentId}/history`, {
        token: lateCredentials.participantToken!,
      });
      const live = await api(`/api/incidents/${incidentId}/snapshot`, {
        token: ownerCredentials.ownerToken!,
        allowStatus: [410],
      });
      const mutation = await api(`/api/incidents/${incidentId}/messages`, {
        method: 'POST',
        token: guestCredentials.participantToken!,
        body: { body: 'must not be accepted', scope: 'broadcast' },
        allowStatus: [410],
      });
      assert(history.status === 200 && history.body.incident.status === 'closed', 'closed history is unavailable');
      assert(lateHistory.status === 200 && lateHistory.body.incident.status === 'closed', 'late joiner cannot read closed history');
      assert(live.status === 410, `closed incident still serves live snapshot (${live.status})`);
      assert(mutation.status === 410, `closed incident accepted a write (${mutation.status})`);
      assert(await owner.page.getByTestId('incident-message-send').count() === 0, 'closed owner UI still offers live messaging');
      assert(await lateJoiner.page.getByTestId('incident-message-send').count() === 0, 'closed late-joiner UI still offers live messaging');
      assert((await incidentFreshnessLabel(owner.page)) === 'unavailable', 'closed owner UI still labels telemetry live');
      const closedSequences = await waitFor(
        () => owner.page.locator('[data-testid^="incident-event-"]').evaluateAll((nodes) =>
          nodes.map((node) => Number(node.getAttribute('data-testid')?.replace('incident-event-', ''))),
        ),
        (actual) => JSON.stringify(actual) === JSON.stringify(history.body.events.map((event) => event.sequence)),
        'closed timeline to match persistent event history',
      );
      await capture(owner.page, 'owner-closed-history');
      return {
        closedStatus: closed.incident.status,
        historyEvents: history.body.events.length,
        lateHistoryEvents: lateHistory.body.events.length,
        timelineEvents: closedSequences.length,
        liveSnapshotStatus: live.status,
        mutationStatus: mutation.status,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const preflightPassed = report.checks.some((item) => item.id === 'environment.preflight' && item.status === 'passed');
    report.checks.push({
      id: environmentReady || preflightPassed ? 'runner.unhandled' : 'environment.preflight',
      level: environmentReady || preflightPassed ? 3 : 1,
      requirements: environmentReady || preflightPassed ? ['FR/§6/§8'] : ['§8.1', '§8.3'],
      status: environmentReady || preflightPassed ? 'failed' : 'blocked',
      durationMs: 0,
      error: message,
    });
    report.status = environmentReady || preflightPassed ? 'unhealthy' : 'blocked';
    await captureAll('runner-unhandled');
  } finally {
    const faultCleanupErrors = await clearInjectedFaults();
    if (faultCleanupErrors.length > 0) {
      report.checks.push({
        id: 'cleanup.faults',
        level: 3,
        requirements: ['§8.1', '§8.3'],
        status: 'failed',
        durationMs: 0,
        error: faultCleanupErrors.join('; '),
      });
    } else if (report.checks.some((item) => item.id === 'environment.preflight' && item.status === 'passed')) {
      try {
        const remaining = await api<{ faults: Array<{ kind: string }> }>('/api/control/fault');
        assert(remaining.body.faults.length === 0, `fault cleanup left active faults: ${JSON.stringify(remaining.body.faults)}`);
        report.checks.push({
          id: 'cleanup.faults',
          level: 3,
          requirements: ['§8.1', '§8.3'],
          status: 'passed',
          durationMs: 0,
          evidence: { remainingFaults: 0 },
        });
      } catch (error) {
        report.checks.push({
          id: 'cleanup.faults',
          level: 3,
          requirements: ['§8.1', '§8.3'],
          status: 'failed',
          durationMs: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const incidentCleanupErrors = await closeManagedIncidents();
    if (incidentCleanupErrors.length > 0) {
      report.checks.push({
        id: 'cleanup.incidents',
        level: 3,
        requirements: ['FR-1.5', '§8.5'],
        status: 'failed',
        durationMs: 0,
        error: incidentCleanupErrors.join('; '),
      });
    }
    for (const member of members) await member.context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);

    if (environmentReady && report.checks.some((item) => item.id === 'environment.preflight' && item.status === 'passed')) {
      const failures = report.checks.filter((item) => item.status === 'failed');
      report.status = failures.length === 0 ? 'healthy' : 'unhealthy';
    } else {
      report.status = 'blocked';
    }
    report.completedAt = new Date().toISOString();
    await writeFile(join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`E2E ${report.status}: ${join(outputDir, 'report.json')}`);
    for (const item of report.checks) {
      console.log(`${item.status.toUpperCase()} L${item.level} ${item.id}${item.error ? ` — ${item.error}` : ''}`);
    }
    if (report.status === 'unhealthy') process.exitCode = 1;
    if (report.status === 'blocked') process.exitCode = 2;
  }
}

void run();
