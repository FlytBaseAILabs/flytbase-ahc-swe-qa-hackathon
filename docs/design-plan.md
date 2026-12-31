# Live Incident Response: Design Plan

## 1. Architecture and data model

The existing cockpit remains the simulator-backed drone view. The backend becomes
the incident coordination boundary; it owns incidents, participants, scoped
invites, incident state, and the append-only event log. The React frontend shows
only state and events authorized for the current incident.

Core entities:

- `Incident`: `id`, generated owner-only secret, title/location, status, start/end
  server timestamps, current center/area, and optional metadata.
- `Participant`: `id`, display name, organization/role label, last-known location,
  connection state, join/leave timestamps, and incident id.
- `DroneSnapshot`: incident-scoped association to an existing simulator drone;
  current state, dynamic telemetry fields, position, video state, warnings, and
  freshness metadata.
- `Contribution`: short text/report, optional media reference, location or area
  context, author, targets, and server timestamps.
- `MapMarker` / `MapArea`: point or polygon with owner, incident id, active
  status/revision, and context.
- `Message`: direct, group, or broadcast body, sender, recipients/group, incident
  id, delivery/acknowledgment state, and server timestamps.
- `Event`: append-only incident fact used for live updates and history.

Every mutable entity is represented by an event rather than overwritten in the
record. The event envelope is:
`{ sequence, incidentId, type, serverTimestamp, actorId?, payload }`.

`sequence` is a monotonic per-incident integer assigned by the backend.
`serverTimestamp` is the backend clock in ISO-8601 form. Events are persisted
before broadcast, in backend-owned append-only JSON Lines storage, and the same
sequence is used for replay and late-join catch-up. The closed record is
immutable. This is a deliberately simpler persistent store than a database and
matches the no-external-dependencies starter.

Current UI state may use retained projections for fast reads, but the event log is
authoritative for history and replay. Storage is flushed before a REST mutation
returns success. Restart replay reconstructs incident and current-state projections
from disk; within a Docker restart, a persistent named volume is used.

## 2. REST contract

The existing `/api/control/*` routes remain for simulator control and fault
injection. Add incident routes under `/api/incidents`:

- `POST /api/incidents` - create an incident; owner receives an incident-scoped
  invite token. Maps to FR-1.1 and FR-1.2.
- `POST /api/incidents/:incidentId/join` - name-only join using an invite token;
  creates or resumes the participant. Maps to FR-1.3 and FR-1.6.
- `GET /api/incidents/:incidentId/snapshot` - authorized snapshot: incident,
  participants, drones, markers, messages, and the live ordering cursor. Maps to
  FR-2.1 through FR-2.4 and FR-5.1.
- `POST /api/incidents/:incidentId/participants/:participantId/location` -
  update a participant position. Maps to FR-2.2.
- `POST /api/incidents/:incidentId/contributions` - share a report, image, or
  observation with context. Maps to FR-4.1 and FR-4.4.
- `POST /api/incidents/:incidentId/messages` - broadcast, direct, or group
  message. Maps to FR-4.2.
- `POST /api/incidents/:incidentId/markers` - create or update point/area markers.
  Maps to FR-4.3 and FR-4.4.
- `POST /api/incidents/:incidentId/end` - owner ends the incident. Maps to FR-1.5.
- `GET /api/incidents/:incidentId/history` - replay authorized events while active;
  permit read-only replay after close. Maps to FR-5.1 through FR-5.3.
- `GET /api/incidents/:incidentId/events?after=<sequence>` - catch-up REST route
  for clients recovering from a network gap.

Mutations return the assigned event and updated server sequence. `4xx` distinguishes
bad invite, wrong incident, unauthorized participant, and closed incident.

## 3. Socket.IO contract

Socket.IO is used for low-latency state and event delivery. Handshakes carry
`incidentId`, scoped invite token, participant id, and viewer intent. An untrusted
guest may subscribe only to its incident.

- Existing device topic names remain unchanged for simulator data.
- Add `incident:subscribe` / `incident:unsubscribe` to join or leave an incident room.
- Server events: `incident:snapshot`, `incident:event`, `participant:update`,
  `drone:update`, `contribution:create`, `marker:update`, `message:create`, and
  `incident:closed`.
- `incident:event` contains the append-only envelope. Clients send the last
  received per-incident sequence and receive missed events before live updates.
- A new or reconnecting client first receives snapshot plus events after its
  sequence, deduplicates by sequence, and then resumes room delivery.
- Guests receive no device or incident list outside their authorized incident.
- Access revocation and incident close cause a server-side disconnect and UI
  unavailable state.

## 4. Invite links and guest isolation

An owner receives a high-entropy, unguessable invite URL such as
`/join/<incidentId>/<token>`. The token is scoped to the exact incident and is not
an account or organization credential. The server stores only a hash of the token,
requires it for join and socket authorization, and rotates it only by explicit
owner action (not required for the MVP).

Guests enter with name and optional role only. They cannot list incidents,
drones, or data outside the invite scope. A participant cannot receive control
API commands. Ending an incident invalidates all live subscriptions and leaves
only a read-only, incident-scoped closed history for explicitly authorized
reviewers. The MVP treats any valid invite token as a reviewer for closed history;
two more weeks might add reviewer-specific links.

This satisfies FR-1.2, FR-1.3, FR-1.5, FR-1.6, and §8.4. It deliberately uses
name-only identity and no permanent accounts.

## 5. Freshness contract (§8.1)

The backend timestamps source updates, not just browser receipt. Every live item
is displayed with exactly one state:

| State | Threshold/meaning |
|---|---|
| Live | Viewer and source connected; update age `< 3 s` for 1-2 Hz telemetry and `< 10 s` for participant heartbeats |
| Delayed | Source/socket connected but update age `3-10 s` for telemetry or `10-30 s` for participant heartbeats |
| Stale | Source existed and last update age is at/above delayed threshold, up to a disconnected state |
| Disconnected | Viewer socket or known source socket is disconnected |
| Unavailable | Never existed, removed, ended, or not reported by the simulator |

Thresholds are consistent across the product and include a visible last-seen
timestamp. Stale values remain visible in a muted/explicit “Stale” card, never
without a label. Video freeze is detected from connection/frame/update state:
the tile is Delayed after 5 seconds, Stale after 15 seconds, and Disconnected
when the stream/socket is gone. Incident or participant snapshots use
Disconnected only when the relevant source or viewer is disconnected. "Old" and
"disconnected" data are never given live styling.

The frontend suppresses live/last-seen assumptions during `reconnecting`,
`disconnected`, or clock unknown. REST catch-up and Socket.IO replay preserve
sequence; UI freshness is derived from the server timestamp plus local receive
time, not text arrival order.

## 6. Eight-phase build plan

1. **Incident foundation** — data model, append-only persisted event log, incident
   create/join/end REST routes, snapshot and invite enforcement. Maps to FR-1.x,
   FR-5.2, FR-5.3, §8.4, and §8.5.
2. **Incident shell and joining** — incident status/duration, name-only join,
   scoped invite route, participant list, mobile-first shell. Maps to FR-1.3,
   FR-1.4, FR-2.1, and §8.2.
3. **Shared live map** — incident center, participant positions, drone positions,
   dynamic incident and participant markers, stale handling. Maps to FR-2.2,
   FR-2.3, FR-2.4, and §8.1.
4. **Drone and telemetry panel** — dynamic telemetry rendering, one place for
   state/video/warnings/freshness, common simulator adapter. Maps to FR-3.1,
   FR-3.2, FR-3.3, and §8.1.
5. **Contributions and communication** — reports, short broadcasts, direct/group
   messages, point/area markers, contextual references and acknowledgments.
   Maps to FR-4.1 through FR-4.4.
6. **Replay and history** — late join snapshot/catch-up, sequence replay, immutable
   event timeline, closed-record view. Maps to FR-5.1 through FR-5.3.
7. **Network, freshness, and isolation hardening** — reconnect catch-up,
   deduplication, threshold UI, bandwidth priority, socket and invite isolation,
   end-of-incident revocation. Maps to §8.1 through §8.5.
8. **Testing system and release evidence** — browser journey, API/data, geospatial,
   media, real-time multi-user, recovery, injected bugs, evidence report. Covers
   all assignment levels and product moments.

## 7. Assumptions

- Name-only join is acceptable; real identities, accounts, and roles are out of scope.
- The incident owner is represented by the browser that created the incident.
- A participant location is simulated or manually updated; live device location
  from real phones is outside the product.
- Real thermal cameras, drone control, and mission planning are out of scope.
- The app is a local Docker demonstration, with browser network access.
- Dynamic simulator telemetry is JSON-like and unknown fields are rendered safely
  rather than filtered by a fixed frontend schema.
- Persistence means service restarts, not host failure or distributed durability.
- The existing video remains ordinary media, with freshness derived from player
  and stream state.

## 8. Testing system

The Phase 6 runner is `npm run e2e` (`e2e/run.ts`). It expects the backend,
simulator, MediaMTX, and Vite frontend to be running. `BASE_URL` and `API_URL`
can override `http://127.0.0.1:5173` and `http://127.0.0.1:4000`. It uses one
headless Chromium instance with isolated owner, guest, and late-joiner browser
contexts, then serially checks:

- Level 1: the owner/guest journey and phone-width layout;
- Level 2: telemetry and map coordinates against `/api/control/state`, incident
  snapshots against rendered telemetry, and decoded video frame progress against
  simulator video state;
- Level 3: cross-incident and organization-data denial, delayed/dropped telemetry,
  video freeze, reconnect replay/deduplication, late-join catch-up, and closed
  read-only history.

The freshness oracle is implemented separately from the frontend helper. It uses
source/API timestamps, simulator values, connection state, and independent
thresholds documented in the JSON report. A development-only, opt-in Cesium probe
returns actual rendered entity coordinates and UI telemetry state so the runner
can compare them with external simulator/API truth; it is enabled only in browser
contexts created by the runner. The runner refuses to start while existing faults
are active, records every injected fault, clears those faults in cleanup, closes
incidents it created, and reports `healthy` only when assertions and cleanup pass.

`npm run e2e:install` installs Chromium. Reports and bounded screenshots are
written under `artifacts/e2e/<timestamp>/`; raw traces are intentionally omitted
because browser traces can retain scoped bearer tokens. `E2E_OUTPUT_DIR` can
choose another directory. `npm test` also exercises the pure oracle tests, and
`npm run typecheck` checks the runner in addition to the four workspaces.

## 9. What to cut if time runs short

Cut in this order, preserving the core live incident loop:

- Defer rich media uploads and real image/thermal features.
- Defer direct/group chat polish; keep broadcast and direct message.
- Defer complex group membership and token rotation.
- Defer advanced history search, summaries, reports, and route playback.
- Defer long-duration performance and load automation.
- Preserve one-incident join/end, live map, dynamic telemetry, one broadcast,
  points/areas, late replay, freshness states, and closed read-only history.
