export const ORG_ID = 'flytbase';

export type FlightStatus = 'standby' | 'taking_off' | 'in_flight' | 'landing';

export type DroneAttribute =
  | 'heartbeat'
  | 'global_position'
  | 'attitude'
  | 'battery'
  | 'flight_status'
  | 'alerts'
  | 'video';

export type DockAttribute = 'heartbeat' | 'dock';

export type TelemetryAttribute = DroneAttribute | DockAttribute;

export const DRONE_ATTRIBUTES: DroneAttribute[] = [
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
];

export const DOCK_ATTRIBUTES: DockAttribute[] = ['heartbeat', 'dock'];

export function topic(orgId: string, deviceId: string, attribute: TelemetryAttribute): string {
  return `${orgId}/${deviceId}/telemetry/${attribute}`;
}

export interface ParsedTopic {
  orgId: string;
  deviceId: string;
  attribute: TelemetryAttribute;
}

export function parseTopic(t: string): ParsedTopic | null {
  const parts = t.split('/');
  if (parts.length !== 4 || parts[2] !== 'telemetry') return null;
  return { orgId: parts[0], deviceId: parts[1], attribute: parts[3] as TelemetryAttribute };
}

export interface HeartbeatPayload {
  connected: boolean;
  system_time: number;
  device_heartbeat_timestamp: number;
}

export interface GlobalPositionPayload {
  position: {
    latitude: number;
    longitude: number;
    height: number;
    elevation: number;
    gps_satellites: number;
  };
  speed: { horizontal: number; vertical: number };
  home_position: { latitude: number; longitude: number; distance: number };
  timestamp: number;
}

export interface AttitudePayload {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface BatteryPayload {
  percent: number;
  voltage: number;
  temperature: number;
  remaining_flight_time: number;
}

export interface FlightStatusPayload {
  flight_status: FlightStatus;
  mode: 'auto' | 'manual';
  in_air: boolean;
  armed: boolean;
}

export interface AlertPayload {
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  timestamp: number;
}

export interface VideoPayload {
  enabled: boolean;
  url: string | null;
}

export type DockStatus = 'closed' | 'opening' | 'open' | 'closing';

export interface DockPayload {
  status: DockStatus;
  dock_location: { latitude: number; longitude: number; altitude: number };
  weather: {
    temperature: number;
    humidity: number;
    rainfall: number;
    wind: { speed: number; direction: number };
  };
}

export type CommandType = 'takeoff' | 'land';

export interface Command {
  deviceId: string;
  type: CommandType;
}

export interface CommandAck {
  ok: boolean;
  error?: string;
}

export interface SimControl {
  action: 'start' | 'stop' | 'reset';
  speed?: number;
}

export interface VideoControl {
  action: 'start' | 'stop';
  deviceId?: string;
}

export interface DeviceInfo {
  id: string;
  type: 'drone' | 'dock';
  name: string;
  dockId?: string;
  droneId?: string;
}

export interface DroneSnapshot {
  id: string;
  status: FlightStatus;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
}

export interface SimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, DroneSnapshot>;
}

export const DEVICES_TOPIC = 'devices';

export interface AddDroneRequest {
  name?: string;
  latitude?: number;
  longitude?: number;
}

export interface PublishMessage {
  topic: string;
  payload: unknown;
}

export const CLIENT_EVENTS = {
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
  COMMAND: 'command',
} as const;

export const SIM_EVENTS = {
  PUBLISH: 'publish',
} as const;

export type FaultKind =
  | 'socket-kick'
  | 'socket-refuse'
  | 'socket-delay'
  | 'socket-drop'
  | 'sim-offline'
  | 'video-freeze'
  | 'video-stutter'
  | 'video-degrade'
  | 'video-flicker';

export const FAULT_KINDS: FaultKind[] = [
  'socket-kick',
  'socket-refuse',
  'socket-delay',
  'socket-drop',
  'sim-offline',
  'video-freeze',
  'video-stutter',
  'video-degrade',
  'video-flicker',
];

export type InjectedBugKind =
  | 'double-join'
  | 'frozen-video-live'
  | 'stale-position-live'
  | 'telemetry-swapped-between-drones'
  | 'duplicate-markers-after-reconnect'
  | 'out-of-order-timeline';

export const INJECTED_BUG_KINDS: InjectedBugKind[] = [
  'double-join',
  'frozen-video-live',
  'stale-position-live',
  'telemetry-swapped-between-drones',
  'duplicate-markers-after-reconnect',
  'out-of-order-timeline',
];

export interface InjectedBugRequest {
  kind: InjectedBugKind;
  enabled: boolean;
}

export interface FaultRequest {
  kind: FaultKind;
  /** Video faults only: one drone, or every drone when omitted. */
  deviceId?: string;
  /** How long the fault stays active. Omitted = until cleared (kick is instantaneous). */
  seconds?: number;
  /** socket-delay: milliseconds; socket-drop: percent 0..100; video-flicker: restart period in seconds. */
  value?: number;
}

export interface ActiveFault {
  kind: FaultKind;
  deviceId?: string;
  /** Epoch ms when it clears itself, or null when it stays until cleared. */
  until: number | null;
  value?: number;
}

export type IncidentStatus = 'active' | 'closed';
export type ParticipantJoinState = 'joined' | 'left';
export type ParticipantConnection = 'connected' | 'disconnected';

export interface IncidentParticipant {
  id: string;
  name: string;
  role: string;
  joinedAt: string;
  leftAt: string | null;
  joinState: ParticipantJoinState;
  connection: ParticipantConnection;
  location?: {
    latitude: number;
    longitude: number;
    serverTimestamp: string;
  };
}

export interface Incident {
  id: string;
  title: string;
  status: IncidentStatus;
  createdAt: string;
  endedAt: string | null;
  ownerParticipantId: string;
  participants: IncidentParticipant[];
}

export interface IncidentCreateRequest {
  title?: string;
  ownerName?: string;
  ownerRole?: string;
}

export interface IncidentCreateResponse {
  incident: Incident;
  inviteToken: string;
  ownerToken: string;
  invitePath: string;
}

export interface IncidentJoinRequest {
  inviteToken: string;
  name: string;
  role?: string;
}

export interface IncidentJoinResponse {
  incident: Incident;
  participant: IncidentParticipant;
  participantToken: string;
}

export interface IncidentHistory {
  incident: Incident;
  events: IncidentEvent[];
  markers?: IncidentMarker[];
  messages?: IncidentMessage[];
  observations?: IncidentObservation[];
  summary?: IncidentSummary;
}

export interface IncidentSummary {
  elapsedSeconds: number;
  participantJoins: number;
  participantLeaves: number;
  activeMarkers: IncidentMarker[];
  recentMessages: IncidentMessage[];
  latestObservations: IncidentObservation[];
}

export interface IncidentEvent {
  sequence: number;
  incidentId: string;
  type:
    | 'incident.created'
    | 'participant.joined'
    | 'participant.connection'
    | 'participant.left'
    | 'incident.closed'
    | 'marker.created'
    | 'marker.updated'
    | 'marker.superseded'
    | 'marker.closed'
    | 'message.created'
    | 'message.acknowledged'
    | 'observation.created';
  serverTimestamp: string;
  payload: unknown;
}

export interface IncidentSocketSnapshot {
  incident: Incident;
  eventSequence: number;
  devices: DeviceInfo[];
  telemetry: IncidentTelemetrySnapshot[];
  simulator: 'connected' | 'disconnected';
  markers: IncidentMarker[];
  messages: IncidentMessage[];
  observations: IncidentObservation[];
  events: IncidentEvent[];
  summary: IncidentSummary;
}

export type MapMarkerStatus = 'active' | 'superseded' | 'closed';
export interface IncidentMarker {
  id: string;
  kind: 'point' | 'area';
  label: string;
  status: MapMarkerStatus;
  latitude: number;
  longitude: number;
  radiusMeters?: number;
  area?: Array<{ latitude: number; longitude: number }>;
  supersedesId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  serverTimestamp: string;
}

export type MessageScope = 'broadcast' | 'group' | 'direct';
export interface IncidentMessage {
  id: string;
  body: string;
  scope: MessageScope;
  recipientIds: string[];
  groupName?: string;
  senderId: string;
  senderName: string;
  contextMarkerId?: string;
  createdAt: string;
  acknowledgedBy: Array<{ participantId: string; participantName: string; acknowledgedAt: string }>;
  highVisibility: boolean;
}

export interface IncidentObservation {
  id: string;
  text: string;
  latitude: number;
  longitude: number;
  photoDataUrl?: string;
  photoName?: string;
  authorId: string;
  authorName: string;
  markerId?: string;
  createdAt: string;
  serverTimestamp: string;
}

export interface IncidentCommunicationSnapshot {
  markers: IncidentMarker[];
  messages: IncidentMessage[];
  observations: IncidentObservation[];
}

export interface IncidentMarkerRequest {
  kind: 'point' | 'area';
  label: string;
  latitude?: number;
  longitude?: number;
  radiusMeters?: number;
  area?: Array<{ latitude: number; longitude: number }>;
  supersedesId?: string;
}

export interface IncidentMessageRequest {
  body: string;
  scope: MessageScope;
  recipientIds?: string[];
  groupName?: string;
  contextMarkerId?: string;
  highVisibility?: boolean;
}

export interface IncidentObservationRequest {
  text: string;
  latitude: number;
  longitude: number;
  photoDataUrl?: string;
  photoName?: string;
  markerId?: string;
}

export type FreshnessState = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export interface IncidentTelemetrySnapshot {
  topic: string;
  deviceId: string;
  attribute: TelemetryAttribute | string;
  payload: unknown;
  serverTimestamp: string;
  serverAgeMs: number;
  source: 'connected' | 'disconnected';
}

export interface IncidentLiveUpdate {
  topic: string;
  payload: unknown;
  serverTimestamp: string;
  serverAgeMs: number;
  source: 'connected' | 'disconnected';
}

export interface ParticipantLocationRequest {
  latitude: number;
  longitude: number;
}

export const INCIDENT_EVENTS = {
  SUBSCRIBE: 'IncidentSubscribe',
  UNSUBSCRIBE: 'IncidentUnsubscribe',
  SNAPSHOT: 'IncidentSnapshot',
  PARTICIPANTS: 'IncidentParticipants',
  CLOSED: 'IncidentClosed',
  DEVICES: 'IncidentDevices',
  TELEMETRY: 'IncidentTelemetry',
  MARKER: 'IncidentMarker',
  MESSAGE: 'IncidentMessage',
  ACKNOWLEDGED: 'IncidentAcknowledged',
  OBSERVATION: 'IncidentObservation',
  EVENT: 'IncidentEvent',
} as const;
