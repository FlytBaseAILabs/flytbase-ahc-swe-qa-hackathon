# Copilot repository instructions

## Purpose

This repository is the FlytBase Live Incident Response assignment. The product is a
live, multi-user incident response space built on the supplied drone cockpit.

## Technology constraints

- Keep the existing stack: TypeScript, React 18, Vite, Express 4, Socket.IO 4.8,
  Zustand, Cesium, protocol types, and Vitest.
- Shared types and protocol definitions belong in `protocol/src/index.ts`.
- Services must not import from each other. Share behavior through the protocol
  package, REST, Socket.IO, and the simulator interface.
- Keep TypeScript type-safe. Do not add `any`, authentication, a database service,
  or a new service unless the approved design explicitly requires it.
- Follow existing package, naming, test placement, and Docker patterns.
- Keep the simulator deterministic; use `simulator/src/rng.ts`, never
  `Math.random()`.
- Do not alter existing command, fault, topic, or socket behavior except where the
  approved phase requires it.

## Agent workflow

- Work one numbered phase at a time. Do not begin the next phase in the same
  turn or without approval.
- Before the first edit of any phase, show: objective, files to change, requirement
  IDs, test approach, and risks. Wait for explicit approval.
- After approval, make only the phase scope. Keep changes surgical and complete.
- Do not write application code until the design phase is approved.
- Map every feature or behavior change to one or more requirement IDs:
  `FR-1.1` through `FR-5.3`, and the relevant `§8.x` section.
- For every implementation phase, identify stale/disconnected/unavailable behavior
  and ensure it is never presented as live.
- Add or update focused Vitest coverage for behavior introduced or fixed.
- Preserve existing behavior and use existing helpers and patterns.
- Keep temporary evidence, screenshots, scripts, and secrets out of source files
  and commits.

## Live-data rules

- Use freshness metadata for incident, participant, drone, telemetry, video,
  marker, and message data.
- Never relabel stale or disconnected data as live. Show the last known value only
  when the UI clearly marks it stale or unavailable.
- Reconcile viewer connection state separately from source connection state.
- Do not replay alerts or incident events as if they are new after reconnect.
- Prefer retained snapshots for the current state and append-only events for
  history; both must include sequence and server timestamps.

## Verification

- After every code-changing phase, run:

  ```bash
  npm run typecheck
  npm test
  ```

- Also run the smallest relevant manual or browser check for the changed behavior.
- Report failures explicitly. Do not claim success from a build or unit test when
  the user-visible flow was not verified.
- At phase boundaries, summarize changed files, requirement mappings, test
  evidence, and the next proposed phase.
