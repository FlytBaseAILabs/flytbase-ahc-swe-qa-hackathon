import { DEVICES_TOPIC, parseTopic } from '@cockpit/protocol';
import type { AlertPayload, DeviceInfo, FlightStatusPayload, GlobalPositionPayload, PublishMessage } from '@cockpit/protocol';

type Note=(type: 'drone_event' | 'drone_moved', data: Record<string, string>) => void;

const SAVE_DRONE_M=100;/**save drone position after 100 m */

/** turns live drone data into history lines, only when something changes */
export function createDroneLog(note: Note) {
  const names=new Map<string, string>();
  const status=new Map<string, string>();
  const places=new Map<string, GlobalPositionPayload['position']>();
  let online: boolean | null=null;

  function onPublish({ topic, payload }: PublishMessage) {
    if (topic === DEVICES_TOPIC) {
      const devices=(Array.isArray(payload) ? payload : []) as DeviceInfo[];
      const drones=devices.filter((d) => d.type === 'drone');
      if (names.size > 0) {
        for (const d of drones) if (!names.has(d.id)) note('drone_event', { text: `${d.name} was added` });
        for (const [id, name] of names) if (!drones.some((d) => d.id === id)) note('drone_event', { text: `${name} was removed` });
      }
      names.clear();
      for (const d of drones) names.set(d.id, d.name);
      return;
    }
    const t=parseTopic(topic);
    if (!t) return;
    const name=names.get(t.deviceId) ?? t.deviceId;
    if (t.attribute === 'flight_status') {
      const now=(payload as FlightStatusPayload).flight_status;
      const before=status.get(t.deviceId);
      status.set(t.deviceId, now);
      if (before && before !== now) note('drone_event', { text: `${name} is now ${now.replaceAll('_', ' ')}` });
    }
    if (t.attribute === 'alerts') {
      const alert=payload as AlertPayload;
      if (alert.level !== 'info') note('drone_event', { text: `${name} ${alert.level}: ${alert.message}` });/**info only repeats the status */
    }
    if (t.attribute === 'global_position') {
      const p=(payload as GlobalPositionPayload).position;
      const old=places.get(t.deviceId);
      const metres=old ? Math.hypot(p.latitude - old.latitude, (p.longitude - old.longitude) * Math.cos((p.latitude * Math.PI) / 180)) * 111_320 : 0;
      if (!old || metres >= SAVE_DRONE_M) {
        places.set(t.deviceId, p);
        if (old) note('drone_moved', { drone: name, latitude: String(p.latitude), longitude: String(p.longitude) });
      }
    }
  }

  function onSimStatus(connected: boolean) {
    if (online !== null && online !== connected) note('drone_event', { text: connected ? 'Drone data is back' : 'Drone data was lost' });
    online=connected;
  }

  return { onPublish, onSimStatus };
}
