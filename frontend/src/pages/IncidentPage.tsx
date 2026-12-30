import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type {
  DeviceInfo,
  Incident,
  IncidentHistory,
  IncidentSocketSnapshot,
  IncidentLiveUpdate,
  IncidentMarker,
  IncidentMessage,
  IncidentObservation,
  IncidentEvent,
  IncidentSummary,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { useInjectedBug } from '../bug-switches';
import { config } from '../config';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import { TelemetryPanel } from '../components/TelemetryPanel';
import { VideoTile } from '../components/VideoTile';
import { classifyFreshness, freshnessAgeMs } from '../freshness';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

export function IncidentPage() {
  const duplicateMarkersBug = useInjectedBug('duplicate-markers-after-reconnect');
  const outOfOrderTimelineBug = useInjectedBug('out-of-order-timeline');
  const stalePositionBug = useInjectedBug('stale-position-live');
  const telemetrySwapBug = useInjectedBug('telemetry-swapped-between-drones');
  const { incidentId } = useParams();
  const navigate = useNavigate();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [error, setError] = useState('');
  const [invitePath, setInvitePath] = useState('');
  const [left, setLeft] = useState(false);
  const [elapsed, setElapsed] = useState('00:00');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [markers, setMarkers] = useState<IncidentMarker[]>([]);
  const [messages, setMessages] = useState<IncidentMessage[]>([]);
  const [observations, setObservations] = useState<IncidentObservation[]>([]);
  const [markerLabel, setMarkerLabel] = useState('');
  const [markerLat, setMarkerLat] = useState('');
  const [markerLon, setMarkerLon] = useState('');
  const [messageBody, setMessageBody] = useState('');
  const [messageScope, setMessageScope] = useState<'broadcast' | 'group' | 'direct'>('broadcast');
  const [messageRecipient, setMessageRecipient] = useState('');
  const [messageHighVisibility, setMessageHighVisibility] = useState(false);
  const [observationText, setObservationText] = useState('');
  const [observationLat, setObservationLat] = useState('');
  const [observationLon, setObservationLon] = useState('');
  const [observationPhoto, setObservationPhoto] = useState<string | undefined>();
  const [timeline, setTimeline] = useState<IncidentEvent[]>([]);
  const [summary, setSummary] = useState<IncidentSummary | null>(null);
  const replayCursorRef = useRef(0);
  const seenSequencesRef = useRef(new Set<number>());
  const hasConnectedRef = useRef(false);
  const disconnectedAfterConnectRef = useRef(false);
  const reconnectedRef = useRef(false);
  const [socketStatus, setSocketStatus] = useState(socketClient.status);
  const telemetryFreshness = useTelemetryStore((state) => {
    const selectedId = state.selectedDeviceId;
    if (!selectedId) return 'unavailable';
    const selected = state.devices.find((device) => device.id === selectedId);
    const droneId = selected?.type === 'drone' ? selected.id : selected?.droneId;
    const positionReceivedAt = droneId ? state.receivedAt[droneId]?.global_position : undefined;
    if (stalePositionBug) {
      if (!positionReceivedAt) return 'unavailable';
      return socketStatus === 'connected' ? 'live' : 'disconnected';
    }
    return classifyFreshness(
      freshnessAgeMs(positionReceivedAt),
      socketStatus === 'connected',
      droneId ? state.sourceConnected[droneId] !== false : false,
      !!positionReceivedAt,
      incident?.status === 'closed',
    );
  });

  useEffect(() => {
    if (socketStatus === 'connected') {
      if (hasConnectedRef.current && disconnectedAfterConnectRef.current) reconnectedRef.current = true;
      hasConnectedRef.current = true;
      disconnectedAfterConnectRef.current = false;
    } else if (hasConnectedRef.current) {
      disconnectedAfterConnectRef.current = true;
    }
  }, [socketStatus]);

  const ownerToken = incidentId ? sessionStorage.getItem(`incident-owner-token:${incidentId}`) : null;
  const participantToken = incidentId ? sessionStorage.getItem(`incident-participant-token:${incidentId}`) : null;
  const inviteToken = incidentId ? sessionStorage.getItem(`incident-invite-token:${incidentId}`) : null;
  const participantId = incidentId ? sessionStorage.getItem(`incident-participant-id:${incidentId}`) : null;
  const accessToken = ownerToken || participantToken;

  const telemetryTargetDeviceId = (deviceId: string, devices: DeviceInfo[]): string => {
    if (!telemetrySwapBug) return deviceId;
    const pair = devices.filter((device) => device.type === 'drone').slice(0, 2).map((device) => device.id);
    if (deviceId === pair[0]) return pair[1] ?? deviceId;
    if (deviceId === pair[1]) return pair[0] ?? deviceId;
    return deviceId;
  };

  const applyIncidentEvent = (event: IncidentEvent) => {
    if (!Number.isSafeInteger(event.sequence) || seenSequencesRef.current.has(event.sequence)) return;
    seenSequencesRef.current.add(event.sequence);
    setTimeline((current) => {
      const next = [...current.filter((item) => item.sequence !== event.sequence), event];
      return outOfOrderTimelineBug ? next : next.sort((a, b) => a.sequence - b.sequence);
    });
    const payload = event.payload as Record<string, unknown>;
    if (event.type === 'marker.created' || event.type === 'marker.updated') {
      const marker = payload.marker as IncidentMarker;
      setMarkers((current) => [...current.filter((item) => item.id !== marker.id), marker]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    } else if (event.type === 'marker.superseded' || event.type === 'marker.closed') {
      const markerId = payload.markerId as string;
      setMarkers((current) => current.map((marker) => marker.id === markerId
        ? { ...marker, status: event.type === 'marker.closed' ? 'closed' : 'superseded', updatedAt: event.serverTimestamp }
        : marker));
    } else if (event.type === 'message.created') {
      const message = payload.message as IncidentMessage;
      setMessages((current) => [...current.filter((item) => item.id !== message.id), message]);
    } else if (event.type === 'message.acknowledged') {
      const messageId = payload.messageId as string;
      const acknowledgement = payload.acknowledgement as IncidentMessage['acknowledgedBy'][number];
      setMessages((current) => current.map((message) => message.id === messageId
        ? {
            ...message,
            acknowledgedBy: [
              ...message.acknowledgedBy.filter((item) => item.participantId !== acknowledgement.participantId),
              acknowledgement,
            ],
          }
        : message));
    } else if (event.type === 'observation.created') {
      const observation = payload.observation as IncidentObservation;
      setObservations((current) => [...current.filter((item) => item.id !== observation.id), observation]);
    }
  };

  const applySnapshot = (snapshot: IncidentSocketSnapshot) => {
    setIncident(snapshot.incident);
    const snapshotMarkers = snapshot.markers ?? [];
    const activeMarker = snapshotMarkers.find((marker) => marker.status === 'active');
    const displayedMarkers = duplicateMarkersBug && reconnectedRef.current && activeMarker
      ? [...snapshotMarkers, { ...activeMarker, id: `${activeMarker.id}-replay-copy` }]
      : snapshotMarkers;
    setMarkers(displayedMarkers);
    setMessages(snapshot.messages ?? []);
    setObservations(snapshot.observations ?? []);
    setSummary(snapshot.summary ?? null);
    useTelemetryStore.getState().setDevices(snapshot.devices);
    for (const item of snapshot.telemetry) {
      const parts = item.topic.split('/');
      if (parts.length === 4) {
        const deviceId = telemetryTargetDeviceId(item.deviceId, snapshot.devices);
        useTelemetryStore.getState().applyPayload(deviceId, parts[3] as import('@cockpit/protocol').TelemetryAttribute, item.payload, item.serverAgeMs);
        useTelemetryStore.getState().setSourceConnection(deviceId, item.source === 'connected');
      }
    }
    const snapshotEvents = snapshot.events ?? [];
    for (const event of outOfOrderTimelineBug ? [...snapshotEvents].reverse() : snapshotEvents) {
      applyIncidentEvent(event);
    }
    replayCursorRef.current = Math.max(replayCursorRef.current, snapshot.eventSequence);
  };

  useEffect(() => {
    return socketClient.onStatus(setSocketStatus);
  }, []);

  useEffect(() => {
    if (!incident) return;
    const updateElapsed = () => {
      const start = Date.parse(incident.createdAt);
      const end = incident.status === 'closed' && incident.endedAt
        ? Date.parse(incident.endedAt)
        : Date.now();
      const seconds = Math.max(0, Math.floor((end - start) / 1000));
      const hours = Math.floor(seconds / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      const remainder = seconds % 60;
      setElapsed(hours > 0
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
        : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`);
    };
    updateElapsed();
    if (incident.status === 'closed') return;
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [incident]);

  useEffect(() => {
    if (!incidentId || !accessToken) {
      setError('A scoped incident token is required.');
      return;
    }
    replayCursorRef.current = 0;
    seenSequencesRef.current.clear();
    useTelemetryStore.getState().reset();
    setIncident(null);
    setMarkers([]);
    setMessages([]);
    setObservations([]);
    setTimeline([]);
    setSummary(null);
    setError('');

    const load = async () => {
      try {
        const snapshot = await apiFetch<IncidentSocketSnapshot>(
          `/api/incidents/${incidentId}/snapshot`,
          { token: accessToken },
        );
        applySnapshot(snapshot);
      } catch (e) {
        if ((e as Error).message === 'incident has ended' || (e as Error).message === 'incident access ended') {
          try {
            const history = await apiFetch<IncidentHistory>(`/api/incidents/${incidentId}/history`, { token: accessToken });
            useTelemetryStore.getState().reset();
            setIncident(history.incident);
            setMarkers(history.markers ?? []);
            setMessages(history.messages ?? []);
            setObservations(history.observations ?? []);
            setSummary(history.summary ?? null);
            for (const event of history.events) applyIncidentEvent(event);
          } catch (historyError) {
            setError((historyError as Error).message);
          }
        } else {
          setError((e as Error).message);
        }
      }
    };
    void load();

    socketClient.connect(config.apiUrl, '', { incidentId, participantToken: accessToken });
    const offSnapshot = socketClient.onEvent(INCIDENT_EVENTS.SNAPSHOT, (payload) => {
      applySnapshot(payload as IncidentSocketSnapshot);
    });
    const offParticipants = socketClient.onEvent(INCIDENT_EVENTS.PARTICIPANTS, (payload) => {
      setIncident(payload as Incident);
    });
    const offClosed = socketClient.onEvent(INCIDENT_EVENTS.CLOSED, (payload) => {
      setIncident((payload as { incident: Incident }).incident);
      useTelemetryStore.getState().reset();
      socketClient.disconnect();
    });
    const offDevices = socketClient.onEvent(INCIDENT_EVENTS.DEVICES, (payload) => {
      useTelemetryStore.getState().setDevices(payload as import('@cockpit/protocol').DeviceInfo[]);
    });
    const offTelemetry = socketClient.onEvent(INCIDENT_EVENTS.TELEMETRY, (payload) => {
      const update = payload as IncidentLiveUpdate & { deviceId?: string; attribute?: string };
      if (!update.deviceId || !update.attribute) return;
      const deviceId = telemetryTargetDeviceId(update.deviceId, useTelemetryStore.getState().devices);
      useTelemetryStore.getState().applyPayload(
        deviceId,
        update.attribute as import('@cockpit/protocol').TelemetryAttribute,
        update.payload,
        update.serverAgeMs,
      );
      useTelemetryStore.getState().setSourceConnection(deviceId, update.source === 'connected');
    });
    const offMarker = socketClient.onEvent(INCIDENT_EVENTS.MARKER, (payload) => {
      const marker = (payload as { marker: IncidentMarker }).marker;
      setMarkers((current) => [
        ...current.filter((item) => item.id !== marker.id),
        marker,
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    });
    const offMessage = socketClient.onEvent(INCIDENT_EVENTS.MESSAGE, (payload) => {
      const message = (payload as { message: IncidentMessage }).message;
      setMessages((current) => [...current.filter((item) => item.id !== message.id), message]);
    });
    const offAcknowledged = socketClient.onEvent(INCIDENT_EVENTS.ACKNOWLEDGED, (payload) => {
      const update = payload as { messageId: string; acknowledgement: IncidentMessage['acknowledgedBy'][number] };
      setMessages((current) => current.map((message) => message.id === update.messageId
        ? {
            ...message,
            acknowledgedBy: [
              ...message.acknowledgedBy.filter((item) => item.participantId !== update.acknowledgement.participantId),
              update.acknowledgement,
            ],
          }
        : message));
    });
    const offObservation = socketClient.onEvent(INCIDENT_EVENTS.OBSERVATION, (payload) => {
      const observation = (payload as { observation: IncidentObservation }).observation;
      setObservations((current) => [...current.filter((item) => item.id !== observation.id), observation]);
    });
    const offEvent = socketClient.onEvent(INCIDENT_EVENTS.EVENT, (payload) => {
      applyIncidentEvent(payload as IncidentEvent);
    });
    const offRoom = socketClient.subscribeIncident(incidentId, accessToken, () => replayCursorRef.current);

    return () => {
      offSnapshot();
      offParticipants();
      offClosed();
      offDevices();
      offTelemetry();
      offMarker();
      offMessage();
      offAcknowledged();
      offObservation();
      offEvent();
      offRoom();
      socketClient.disconnect();
    };
  }, [incidentId, accessToken]);

  const leave = async () => {
    if (!incidentId || !participantId || !participantToken) return;
    try {
      await apiFetch(`/api/incidents/${incidentId}/participants/${participantId}/leave`, {
        method: 'POST',
        token: participantToken,
      });
      setLeft(true);
      socketClient.disconnect();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const end = async () => {
    if (!incidentId || !ownerToken) return;
    try {
      const result = await apiFetch<{ incident: Incident }>(`/api/incidents/${incidentId}/end`, {
        method: 'POST',
        token: ownerToken,
      });
      setIncident(result.incident);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const updateLocation = async () => {
    if (!incidentId || !participantId || !participantToken || incident?.status !== 'active') return;
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      setError('Enter a valid latitude and longitude.');
      return;
    }
    try {
      await apiFetch<{ incident: Incident }>(
        `/api/incidents/${incidentId}/participants/${participantId}/location`,
        { method: 'POST', token: participantToken, body: { latitude: lat, longitude: lon } },
      );
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const createMarker = async () => {
    if (!incidentId || !accessToken || incident?.status !== 'active') return;
    const latitudeValue = Number(markerLat);
    const longitudeValue = Number(markerLon);
    if (!markerLabel.trim() || !Number.isFinite(latitudeValue) || !Number.isFinite(longitudeValue)) {
      setError('Marker label, latitude, and longitude are required.');
      return;
    }
    try {
      await apiFetch<{ marker: IncidentMarker }>(`/api/incidents/${incidentId}/markers`, {
        method: 'POST',
        token: accessToken,
        body: { kind: 'point', label: markerLabel.trim(), latitude: latitudeValue, longitude: longitudeValue, radiusMeters: 100 },
      });
      setMarkerLabel('');
      setMarkerLat('');
      setMarkerLon('');
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const sendMessage = async () => {
    if (!incidentId || !accessToken || incident?.status !== 'active') return;
    const recipientIds = messageScope === 'broadcast'
      ? []
      : messageRecipient
        ? [messageRecipient]
        : [];
    try {
      await apiFetch<{ message: IncidentMessage }>(`/api/incidents/${incidentId}/messages`, {
        method: 'POST',
        token: accessToken,
        body: {
          body: messageBody,
          scope: messageScope,
          recipientIds,
          highVisibility: messageHighVisibility,
        },
      });
      setMessageBody('');
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const acknowledgeMessage = async (messageId: string) => {
    if (!incidentId || !accessToken) return;
    try {
      await apiFetch(`/api/incidents/${incidentId}/messages/${messageId}/acknowledge`, {
        method: 'POST',
        token: accessToken,
      });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const createObservation = async () => {
    if (!incidentId || !accessToken || incident?.status !== 'active') return;
    const latitudeValue = Number(observationLat);
    const longitudeValue = Number(observationLon);
    if (!observationText.trim() || !Number.isFinite(latitudeValue) || !Number.isFinite(longitudeValue)) {
      setError('Observation text, latitude, and longitude are required.');
      return;
    }
    try {
      await apiFetch<{ observation: IncidentObservation }>(`/api/incidents/${incidentId}/observations`, {
        method: 'POST',
        token: accessToken,
        body: {
          text: observationText.trim(),
          latitude: latitudeValue,
          longitude: longitudeValue,
          photoDataUrl: observationPhoto,
        },
      });
      setObservationText('');
      setObservationLat('');
      setObservationLon('');
      setObservationPhoto(undefined);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <main className="incident-page">
      <header className="incident-header">
        <button className="btn-ghost" onClick={() => navigate('/')}>Cockpit</button>
        <div>
          <h1>{incident?.title ?? 'Live incident'}</h1>
          <span className={`incident-status incident-status-${incident?.status ?? 'loading'}`} data-testid="incident-status">
            {!incident ? 'Loading' : incident.status === 'closed' ? 'Closed' : 'Active'}
          </span>
          <span className="incident-elapsed" data-testid="incident-elapsed">{elapsed}</span>
        </div>
        {ownerToken && incident?.status === 'active' && (
          <button className="btn btn-danger" onClick={end} data-testid="incident-end">End incident</button>
        )}
      </header>

      {error && <div className="incident-error" role="alert">{error}</div>}
      {left && <div className="incident-notice">You have left this incident. Live access has stopped.</div>}
      <div className="incident-live-ribbon" data-testid="incident-live-ribbon">
        <span className={`badge badge-${socketStatus === 'connected' ? 'connected' : 'disconnected'}`}>
          Socket {socketStatus}
        </span>
        <span className={`freshness freshness-${telemetryFreshness}`} data-testid="incident-freshness">
          Telemetry {telemetryFreshness}
        </span>
        {messages.filter((message) => message.highVisibility).slice(-1).map((message) => (
          <strong key={message.id} className="incident-ribbon-alert">{message.body}</strong>
        ))}
      </div>

      {summary && (
        <section className="panel incident-summary" data-testid="incident-summary">
          <h2>{incident?.status === 'closed' ? 'Incident summary' : 'Catch-up summary'}</h2>
          <p>
            Running for {Math.floor(summary.elapsedSeconds / 60)} min;
            {' '}{summary.participantJoins + 1} participants joined;
            {' '}{summary.participantLeaves} left;
            {' '}{summary.activeMarkers.length} active map markers.
          </p>
          {summary.recentMessages.length > 0 && (
            <p><strong>Recent update:</strong> {summary.recentMessages[summary.recentMessages.length - 1].body}</p>
          )}
          {summary.latestObservations.length > 0 && (
            <p><strong>Latest observation:</strong> {summary.latestObservations[summary.latestObservations.length - 1].text}</p>
          )}
        </section>
      )}

      {ownerToken && incident?.status === 'active' && (
        <section className="panel incident-link">
          <h2>Invite link</h2>
          <button
            className="btn-ghost"
            data-testid="incident-copy-link"
            onClick={async () => {
              if (inviteToken) {
                const path = `/join/${incidentId}/${inviteToken}`;
                setInvitePath(path);
                void navigator.clipboard?.writeText(`${window.location.origin}${path}`);
              }
            }}
          >
            Copy invite link
          </button>
          {invitePath && <code>{window.location.origin}{invitePath}</code>}
        </section>
      )}

      {participantToken && incident?.status === 'active' && (
        <button className="btn-ghost incident-leave" onClick={leave} data-testid="incident-leave">
          Leave incident
        </button>
      )}

      {participantToken && incident?.status === 'active' && (
        <section className="panel incident-location">
          <h2>Update my location</h2>
          <div className="incident-location-fields">
            <input
              aria-label="Latitude"
              type="number"
              step="0.000001"
              value={latitude}
              onChange={(e) => setLatitude(e.target.value)}
              placeholder="Latitude"
              data-testid="incident-location-lat"
            />
            <input
              aria-label="Longitude"
              type="number"
              step="0.000001"
              value={longitude}
              onChange={(e) => setLongitude(e.target.value)}
              placeholder="Longitude"
              data-testid="incident-location-lon"
            />
            <button className="btn-ghost" onClick={updateLocation} data-testid="incident-location-update">
              Update
            </button>
          </div>
        </section>
      )}

      {incident?.status === 'active' && (
        <div className="incident-communication-grid">
          <section className="panel">
            <h2>Map marker</h2>
            <div className="communication-fields">
              <input aria-label="Marker label" value={markerLabel} onChange={(e) => setMarkerLabel(e.target.value)} placeholder="Tank, boundary, staging..." data-testid="incident-marker-label" />
              <input aria-label="Marker latitude" type="number" value={markerLat} onChange={(e) => setMarkerLat(e.target.value)} placeholder="Latitude" />
              <input aria-label="Marker longitude" type="number" value={markerLon} onChange={(e) => setMarkerLon(e.target.value)} placeholder="Longitude" />
              {accessToken && <button className="btn-ghost" onClick={createMarker} data-testid="incident-marker-create">Add point</button>}
            </div>
          </section>

          {accessToken && (
            <section className="panel">
              <h2>Message</h2>
              <div className="communication-fields">
                <select aria-label="Message scope" value={messageScope} onChange={(e) => setMessageScope(e.target.value as typeof messageScope)} data-testid="incident-message-scope">
                  <option value="broadcast">Everyone</option>
                  <option value="group">Selected group</option>
                  <option value="direct">One participant</option>
                </select>
                {messageScope !== 'broadcast' && (
                  <select aria-label="Recipient" value={messageRecipient} onChange={(e) => setMessageRecipient(e.target.value)} data-testid="incident-message-recipient">
                    <option value="">Select participant</option>
                    {incident.participants.filter((participant) => participant.id !== participantId).map((participant) =>
                      <option key={participant.id} value={participant.id}>{participant.name} · {participant.role}</option>
                    )}
                  </select>
                )}
                <input aria-label="Message" value={messageBody} onChange={(e) => setMessageBody(e.target.value)} placeholder="Short update or order" maxLength={500} data-testid="incident-message-body" />
                <label className="high-visibility">
                  <input type="checkbox" checked={messageHighVisibility} onChange={(e) => setMessageHighVisibility(e.target.checked)} />
                  High visibility
                </label>
                <button className="btn-ghost" onClick={sendMessage} data-testid="incident-message-send">Send</button>
              </div>
            </section>
          )}
        </div>
      )}

      {incident?.status === 'active' && accessToken && (
        <section className="panel">
          <h2>Photo / observation</h2>
          <div className="communication-fields">
            <input aria-label="Observation" value={observationText} onChange={(e) => setObservationText(e.target.value)} placeholder="What was observed" maxLength={500} data-testid="incident-observation-text" />
            <input aria-label="Observation latitude" type="number" value={observationLat} onChange={(e) => setObservationLat(e.target.value)} placeholder="Latitude" />
            <input aria-label="Observation longitude" type="number" value={observationLon} onChange={(e) => setObservationLon(e.target.value)} placeholder="Longitude" />
            <input
              aria-label="Photo"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => setObservationPhoto(typeof reader.result === 'string' ? reader.result : undefined);
                reader.readAsDataURL(file);
              }}
              data-testid="incident-observation-photo"
            />
            <button className="btn-ghost" onClick={createObservation} data-testid="incident-observation-share">Share</button>
          </div>
        </section>
      )}

      <div className="incident-messages">
        {messages.map((message) => (
          <section key={message.id} className={`panel incident-message ${message.highVisibility ? 'incident-message-alert' : ''}`} data-testid={`incident-message-${message.id}`}>
            <div className="incident-message-meta">
              <strong>{message.senderName}</strong>
              <span>{message.scope === 'broadcast' ? 'Everyone' : message.scope === 'group' ? message.groupName || 'Selected group' : 'Direct'}</span>
              {message.highVisibility && <span className="message-alert-pill">Alert</span>}
            </div>

            <p>{message.body}</p>
            <div className="incident-acknowledgements">
              <span>{message.acknowledgedBy.length ? `Received: ${message.acknowledgedBy.map((item) => item.participantName).join(', ')}` : 'No acknowledgements'}</span>
              {incident?.status === 'active' && accessToken && (
                <button className="btn-ghost btn-small" onClick={() => acknowledgeMessage(message.id)} data-testid={`incident-ack-${message.id}`}>Acknowledge</button>
              )}
            </div>
          </section>
        ))}
        {observations.map((observation) => (
          <section key={observation.id} className="panel incident-observation" data-testid={`incident-observation-${observation.id}`}>
            <strong>{observation.authorName}</strong>
            <p>{observation.text}</p>
            <small>{observation.latitude.toFixed(5)}, {observation.longitude.toFixed(5)}</small>
            {observation.photoDataUrl && <img src={observation.photoDataUrl} alt={observation.photoName || 'Incident observation'} />}
          </section>
        ))}
      </div>

      <section className="panel incident-timeline" data-testid="incident-timeline">
        <h2>Incident timeline · {timeline.length} events</h2>
        {timeline.length === 0 ? (
          <p className="muted">No recorded events yet.</p>
        ) : (
          <ol>
            {timeline.map((event) => (
              <li key={event.sequence} data-testid={`incident-event-${event.sequence}`}>
                <time dateTime={event.serverTimestamp}>{new Date(event.serverTimestamp).toLocaleTimeString()}</time>
                <span>{event.type.replaceAll('.', ' ')}</span>
                <small>#{event.sequence}</small>
              </li>
            ))}
          </ol>
        )}
      </section>

      <div className="incident-live-grid">
        <main className="incident-map">
          <Suspense fallback={<div className="map-loading">Loading incident map…</div>}>
            <CesiumMap
              participants={incident?.participants ?? []}
              markers={markers}
              observations={observations}
            />
          </Suspense>
          <VideoTile />
        </main>
        <aside className="incident-live-side">
          <TelemetryPanel />
          <section className="panel incident-participants">
            <h2>Participants</h2>
            <ul>
              {incident?.participants.map((participant) => (
                <li key={participant.id} data-testid={`incident-participant-${participant.id}`}>
                  <div>
                    <strong>{participant.name}</strong>
                    <span>{participant.role}</span>
                    {participant.location && (
                      <small>
                        {participant.location.latitude.toFixed(5)}, {participant.location.longitude.toFixed(5)}
                      </small>
                    )}
                  </div>
                  <span className={`participant-state participant-${participant.connection}`}>
                    {participant.joinState === 'left'
                      ? 'left'
                      : participant.connection}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>
    </main>
  );
}
