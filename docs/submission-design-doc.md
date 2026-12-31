# Live Incident Response: Submission Design

## 1. How I structured the build and directed the agents

I used numbered phases. Each agent received one phase, requirement IDs,
and expected evidence. I reviewed the result before starting the next phase.
I did not accept one whole-product answer.

The build moved from incident access and data, to map and telemetry, to
communication, replay, recovery, and testing. I directed changes toward
independent evidence, diagnostics, and explicit stale states.

## 2. Product architecture and main simplifications

Express and Socket.IO provide the backend. It owns incidents, participants,
markers, messages, freshness, and an append-only event log. The simulator
publishes drone data. React and Cesium show the map. MediaMTX serves video.

I kept name-only joins and scoped invite links. I used no accounts or database.
The JSON Lines event log is enough for demo replay and restart, but not
distributed or durable storage. I kept the starter cockpit and added incident
boundaries and sequence catch-up.

## 3. Testing system architecture and how it decides correct behaviour

Vitest covers backend, simulator, frontend helpers, protocol, and pure oracles.
Playwright runs isolated owner, guest, and late-joiner contexts. The E2E runner
reads API and simulator truth.

A green DOM label is not enough. The runner compares:

- rendered telemetry and Cesium coordinates with API and simulator truth;
- decoded video frame progress with live or frozen media;
- server age and independent freshness thresholds;
- marker and message state across users;
- event sequences across late join and reconnect;
- closed history and denied mutations.

The runner writes JSON and screenshots. It does not read bug switch state.

## 4. Why map, video, live data and multi-user are hard to test, and my answer

Maps can look correct while entities or drone attribution are wrong. I use an
opt-in Cesium probe and compare rendered coordinates with external truth.

Video clock text can move while decoded frames are frozen. I wait for WHEP
startup, then compare frame counts and stable frame periods. This check is
sometimes flaky.

Telemetry can be old, delayed, stale, or disconnected. I use independent server
age, source connection, and monotonic elapsed time. I do not use the UI helper
as the oracle.

Multiple users add replay and timing risks. I wait for all contexts to connect,
then compare marker IDs and event sequences.

## 5. Levels and categories covered, and not covered

L1 covers mobile layout and the join/journey flow. L2 covers API data, map
coordinates, video, and telemetry. L3 covers multi-user sharing, late join,
reconnect, isolation, and closed history.

I did not add reliable load testing, soak testing, formal accessibility audits,
real account security, or thermal video support. I did not verify production-scale
network loss or distributed persistence.

## 6. Injected bugs

| Bug | Level | How caught | Evidence |
|---|---|---|---|
| `double-join` | L1 | Counted join requests and guests. | 2 guest IDs, not 1. |
| `frozen-video-live` | L2 | Compared frame progress with label. | Frame count stopped (at 71 and 65) but the label stayed live. |
| `stale-position-live` | L2 | Independent lag crossed delayed threshold. | UI remained live near 3.5 s lag. |
| `telemetry-swapped-between-drones` | L2 | Compared API, simulator, UI and map. | UI/map error was about 150 m. |
| `duplicate-markers-after-reconnect` | L3 | Compared API and rendered marker IDs. | Extra `-replay-copy` marker appeared. |
| `out-of-order-timeline` | L3 | Compared API and UI sequences. | UI showed 12 through 1, then 13. |

The latest campaign caught all 6 injected bugs.

## 7. Problems I faced and how I solved them

| Problem | Kind | Cause and fix |
|---|---|---|
| npm missing on Mac | Setup | No local Node/npm; use Docker or Node 20 local setup. |
| Missing Rollup after mixed Docker/Mac installs | Setup | Restore dependencies. |
| Agent edited wrong folder | Setup | Name exact files and review the diff. |
| E2E used 4010 instead of 5173 | Setup | Docker and Node use different ports; Node E2E uses 5173. |
| Video freeze looked healthy | Product/test | UI lacked frame progress; runner now waits for and compares frames. |
| Telemetry freshness looked wrong | Product/test | Mixed clock bases; use server age and independent monotonic thresholds. |
| Map probe/reconnect sampled early | Test | Wait for Cesium and every participant. |
| Double-join did not trigger first | Test/campaign | The test initially used one normal click, so it did not reproduce a rapid double submit. I added a 300 ms join-route delay and two physical mouse clicks. |
| Campaign interrupted with bug on | Setup | Clear switches before every run and in the final cleanup block. |

The video-freeze check is sometimes flaky. It is not guaranteed on every run.

## 8. Test results

- Unit and oracle suite: 52/52 passed on 31 December 2026.
- Repository typecheck: passed.
- Latest clean E2E report: 14/14 passed.
- Latest mutation campaign: 6/6 caught.
- Clean run used the Node/Vite frontend on port 5173.

Earlier exploratory runs were unhealthy when injected faults or timing affected
a check. I report the latest clean and campaign evidence.

## 9. Cost and flakiness

I kept no AI-token or billing record, so I cannot state agent cost. Local runs
used Docker, Chromium, and existing dependencies. The E2E test runner calls no AI model.

WHEP startup, media timing, Cesium startup, and reconnect timing cause flakiness.
Startup waits, bounded polling, independent oracles, and participant-ready waits
reduce false failures. Video freeze still needs repetition.

## 10. Tools and models

I used TypeScript, React, Vite, Vitest, Playwright, Docker, Express, Socket.IO,
Cesium, MediaMTX, and VS Code Copilot coding agents. I used Claude and Gemini
for planning and prompts. I used [MODEL] as the Copilot model.

## 11. Next two weeks

I would add load, soak, repeated network, and repeated video runs. I would add
stable screenshot baselines and a test-quality dashboard.

I would add richer reports and stronger identity and permission testing.
Real distributed persistence would remain outside the no-database MVP.
