# Live Incident Response — Submission Design

## Architecture

Docker Compose runs the Express/Socket.IO backend, deterministic drone simulator,
and MediaMTX video service. A Vite-served React/TypeScript frontend uses Cesium
for the shared incident map. The backend owns incident-scoped access, REST
snapshots, Socket.IO rooms, and the persisted append-only event log (per-incident
sequence plus server timestamp). Playwright drives isolated owner, guest, and
late-joiner browser contexts against the running stack.

## Test harness: independent evidence

The runner reports requirement-linked checks in three levels:

- **L1 — entry and usability:** owner/guest join is exactly once; the room fits a
  390 px viewport.
- **L2 — live operational picture:** telemetry and rendered drone coordinates
  match simulator/control API truth; decoded video frames advance when live and
  stop when frozen; independent freshness thresholds verify live, delayed,
  stale, and disconnected transitions.
- **L3 — coordination and recovery:** shared marker/message, cross-incident and
  organization-data denial, late-join timeline, reconnect replay/deduplication,
  and closed read-only history.

DOM assertions alone can pass while the product is wrong. The oracle compares
rendered telemetry/map coordinates to simulator and incident API values, checks
freshness from server age plus monotonic elapsed time (not the UI helper), and
checks actual decoded video frame counts rather than a “live” label or advancing
media clock. The opt-in Cesium probe exposes rendered entity coordinates and
store state for comparison; it is an observation channel, not the oracle.

## Defects versus test races

**Product defects fixed.** During a video freeze, `currentTime` advanced although
decoded frames stopped at 66. The UI had treated metadata age/socket state as
evidence of a stale stream; it now tracks decoded-frame progress and stall state.
For telemetry, a run showed “delayed” at 11,067 ms and the UI/oracle used
different timestamp bases; unrelated telemetry could also make an old position
look fresh. The backend now supplies `serverAgeMs`, both sides advance it with a
monotonic clock, and position freshness follows `global_position` updates.
Thresholds remain 3 s to delayed and 10 s to stale; the healthy run observed
stale at 11,046 ms.

**Harness races fixed.** Headless WHEP playback needs startup time, so video
checks wait for a live label and decoded frames before fault injection. The
guest’s Cesium probe can initialize after the page; the marker check waits for
the probe and both expected entities. Reconnect checks previously sampled while
three members were still reconnecting; they now wait for owner, guest, and late
joiner before comparing each timeline to API events. In the clean run, all three
UI sequences matched API sequences 1–19 and the marker list contained one ID.

## Phase 7 blind mutation evidence

The runner never reads bug-switch state. The external campaign enables one bug
at a time and runs the same E2E checks. The recorded campaign has a **healthy
clean baseline** and **6/6 intended catches**:

| Injected bug | Intended check and observed evidence |
|---|---|
| `double-join` | `L1.owner-guest-join`: 2 requests created 2 guest IDs. |
| `frozen-video-live` | `L2.video-freeze-detection`: label stayed live while 71 decoded frames were unchanged for 4,547 ms. |
| `stale-position-live` | `L2.telemetry-freshness-transitions`: position remained live at 3,517 ms lag. |
| `telemetry-swapped-between-drones` | `L2.telemetry-drone-attribution`: UI/map position was 150 m from API and simulator truth. |
| `duplicate-markers-after-reconnect` | `L3.reconnect-replay-deduplication`: API expected one marker; UI rendered an extra `-replay-copy`. |
| `out-of-order-timeline` | `L3.late-join-catchup`: API sequences 1–13; UI displayed 12–1, then 13. |

The telemetry-swap run also recorded an ancillary video-freeze check failure
while frames continued advancing; the intended attribution check independently
caught the mutation. Campaign evidence: [campaign.json](../artifacts/e2e/phase7/2026-12-30T18-04-40.115Z/campaign.json).
