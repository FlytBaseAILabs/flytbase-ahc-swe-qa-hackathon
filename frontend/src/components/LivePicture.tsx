import { Suspense, lazy, useEffect, useState } from 'react';
import { DEVICES_TOPIC, freshnessOf } from '@cockpit/protocol';
import type { DeviceInfo, Freshness } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { config } from '../config';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import { VideoTile } from './VideoTile';

const CesiumMap=lazy(() => import('./CesiumMap').then((m) => ({ default: m.CesiumMap })));
const NOT_READINGS=['video', 'heartbeat'];/**not shown as readings */
const LOW_BATTERY=25;

/** connect to live drone data */
export function useLiveDrones(incidentKey: string): void {
  const devices=useTelemetryStore((s) => s.devices);
  const setDevices=useTelemetryStore((s) => s.setDevices);

  useEffect(() => {
    socketClient.connect(config.apiUrl, config.orgId, incidentKey);
    const unsubscribe=socketClient.subscribe(DEVICES_TOPIC, (payload) => {
      if (Array.isArray(payload)) setDevices(payload as DeviceInfo[]);
    });
    apiFetch<{ devices: DeviceInfo[] }>('/api/devices')
      .then((res) => {
        if (useTelemetryStore.getState().devices.length === 0) setDevices(res.devices);
      })
      .catch(() => undefined);
    return () => {
      unsubscribe();
      socketClient.disconnect();
    };
  }, [setDevices, incidentKey]);

  useDeviceSubscriptions(devices, config.orgId);
}

/** current time and connection, updated twice a second */
export function useClock() {
  const [clock, setClock]=useState({ now: Date.now(), connected: false });
  useEffect(() => {
    const tick=() => setClock({ now: Date.now(), connected: socketClient.status === 'connected' });
    tick();
    const timer=setInterval(tick, 500);
    return () => clearInterval(timer);
  }, []);
  return clock;
}

/** label that shows state and age */
export function FreshLabel({ state, ageMs }: { state: Freshness; ageMs: number | null }) {
  const age=ageMs === null || state === 'live' ? '' : ` · ${Math.max(0, Math.round(ageMs / 1000))}s old`;
  return <span className={`fresh fresh-${state}`} data-freshness={state}>{state}{age}</span>;
}

/** turn any payload into rows, so new fields show by themselves */
function toRows(value: unknown, name=''): Array<[string, string]> {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).filter(([k]) => k !== 'timestamp').flatMap(([k, v]) => toRows(v, name ? `${name} ${k}` : k));
  }
  const isPlace=/latitude|longitude/.test(name);
  const text=typeof value === 'number' ? (Number.isInteger(value) ? String(value) : value.toFixed(isPlace ? 5 : 1)) : String(value);
  return [[name.replaceAll('_', ' '), text]];
}

/** drones and everything about the selected one */
export function DronePanel() {
  const { now, connected }=useClock();
  const { devices, data, updatedAt, selectedDeviceId, select, panTo }=useTelemetryStore();
  const drones=devices.filter((d) => d.type === 'drone');
  const drone=drones.find((d) => d.id === selectedDeviceId) ?? drones[0];

  function fresh(id: string, attribute: string) {
    const at=updatedAt[id]?.[attribute] ?? null;
    return <FreshLabel state={freshnessOf({ updatedAt: at, now, connected })} ageMs={at === null ? null : now - at} />;
  }

  const readings=drone ? Object.entries(data[drone.id] ?? {}).filter(([k]) => !NOT_READINGS.includes(k)) : [];
  const battery=drone ? data[drone.id]?.battery?.percent : undefined;

  return (
    <>
      <section className="panel">
        <h2>Drones ({drones.length})</h2>
        <ul className="device-list">
          {drones.map((d) => (
            <li key={d.id}>
              <button
                className={`device-row drone-button ${d.id === drone?.id ? 'selected' : ''}`}
                onClick={() => {
                  select(d.id);
                  panTo(d.id);
                }}
              >
                <span className="device-main device-name">{d.name}</span>
                {fresh(d.id, 'global_position')}
              </button>
            </li>
          ))}
        </ul>
      </section>
      {drone && (
        <section className="panel" aria-label={`${drone.name} details`}>
          <h2>{drone.name}</h2>
          {battery !== undefined && battery < LOW_BATTERY && <p role="alert">Battery low: {Math.round(battery)}%. This view may end soon.</p>}
          {readings.length === 0 && <p>No readings from this drone yet</p>}
          {readings.map(([attribute, payload]) => (
            <div key={attribute} className="reading" data-reading={attribute}>
              <div className="reading-title">{attribute.replaceAll('_', ' ')} {fresh(drone.id, attribute)}</div>
              <dl>
                {toRows(payload).map(([label, text]) => (
                  <div key={label}><dt>{label}</dt><dd>{text}</dd></div>
                ))}
              </dl>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

/** map with drones and video on top */
export function LiveMap() {
  return (
    <div className="incident-map">
      <Suspense fallback={<div className="map-loading">Loading map…</div>}>
        <CesiumMap />
      </Suspense>
      <VideoTile />
    </div>
  );
}
