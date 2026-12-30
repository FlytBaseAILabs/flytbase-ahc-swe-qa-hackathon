import { Suspense, lazy, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type {
  Incident,
  IncidentHistory,
  IncidentSocketSnapshot,
  IncidentLiveUpdate,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { config } from '../config';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import { TelemetryPanel } from '../components/TelemetryPanel';
import { VideoTile } from '../components/VideoTile';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

export function IncidentPage() {
  const { incidentId } = useParams();
  const navigate = useNavigate();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [error, setError] = useState('');
  const [invitePath, setInvitePath] = useState('');
  const [left, setLeft] = useState(false);
  const [elapsed, setElapsed] = useState('00:00');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');

  const ownerToken = incidentId ? sessionStorage.getItem(`incident-owner-token:${incidentId}`) : null;
  const participantToken = incidentId ? sessionStorage.getItem(`incident-participant-token:${incidentId}`) : null;
  const inviteToken = incidentId ? sessionStorage.getItem(`incident-invite-token:${incidentId}`) : null;
  const participantId = incidentId ? sessionStorage.getItem(`incident-participant-id:${incidentId}`) : null;
  const accessToken = ownerToken || participantToken;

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

    const load = async () => {
      try {
        const snapshot = await apiFetch<IncidentSocketSnapshot>(
          `/api/incidents/${incidentId}/snapshot`,
          { token: accessToken },
        );
        setIncident(snapshot.incident);
        useTelemetryStore.getState().setDevices(snapshot.devices);
        for (const item of snapshot.telemetry) {
          const parts = item.topic.split('/');
          if (parts.length === 4) {
            useTelemetryStore.getState().applyPayload(item.deviceId, parts[3] as import('@cockpit/protocol').TelemetryAttribute, item.payload);
            useTelemetryStore.getState().setSourceConnection(item.deviceId, item.source === 'connected');
          }
        }
      } catch (e) {
        if ((e as Error).message === 'incident has ended' || (e as Error).message === 'incident access ended') {
          try {
            const history = await apiFetch<IncidentHistory>(`/api/incidents/${incidentId}/history`, { token: accessToken });
            setIncident(history.incident);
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
      const snapshot = payload as IncidentSocketSnapshot;
      setIncident(snapshot.incident);
      useTelemetryStore.getState().setDevices(snapshot.devices);
      for (const item of snapshot.telemetry) {
        const parts = item.topic.split('/');
        if (parts.length === 4) {
          useTelemetryStore.getState().applyPayload(item.deviceId, parts[3] as import('@cockpit/protocol').TelemetryAttribute, item.payload);
          useTelemetryStore.getState().setSourceConnection(item.deviceId, item.source === 'connected');
        }
      }
    });
    const offParticipants = socketClient.onEvent(INCIDENT_EVENTS.PARTICIPANTS, (payload) => {
      setIncident(payload as Incident);
    });
    const offClosed = socketClient.onEvent(INCIDENT_EVENTS.CLOSED, (payload) => {
      setIncident((payload as { incident: Incident }).incident);
      useTelemetryStore.getState().reset();
    });
    const offDevices = socketClient.onEvent(INCIDENT_EVENTS.DEVICES, (payload) => {
      useTelemetryStore.getState().setDevices(payload as import('@cockpit/protocol').DeviceInfo[]);
    });
    const offTelemetry = socketClient.onEvent(INCIDENT_EVENTS.TELEMETRY, (payload) => {
      const update = payload as IncidentLiveUpdate & { deviceId?: string; attribute?: string };
      if (!update.deviceId || !update.attribute) return;
      useTelemetryStore.getState().applyPayload(
        update.deviceId,
        update.attribute as import('@cockpit/protocol').TelemetryAttribute,
        update.payload,
      );
      useTelemetryStore.getState().setSourceConnection(update.deviceId, update.source === 'connected');
    });
    socketClient.emit(INCIDENT_EVENTS.SUBSCRIBE);

    return () => {
      offSnapshot();
      offParticipants();
      offClosed();
      offDevices();
      offTelemetry();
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

  return (
    <main className="incident-page">
      <header className="incident-header">
        <button className="btn-ghost" onClick={() => navigate('/')}>Cockpit</button>
        <div>
          <h1>{incident?.title ?? 'Live incident'}</h1>
          <span className={`incident-status incident-status-${incident?.status ?? 'active'}`} data-testid="incident-status">
            {incident?.status === 'closed' ? 'Closed' : 'Active'}
          </span>
          <span className="incident-elapsed" data-testid="incident-elapsed">{elapsed}</span>
        </div>
        {ownerToken && incident?.status === 'active' && (
          <button className="btn btn-danger" onClick={end} data-testid="incident-end">End incident</button>
        )}
      </header>

      {error && <div className="incident-error" role="alert">{error}</div>}
      {left && <div className="incident-notice">You have left this incident. Live access has stopped.</div>}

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

      <div className="incident-live-grid">
        <main className="incident-map">
          <Suspense fallback={<div className="map-loading">Loading incident map…</div>}>
            <CesiumMap participants={incident?.participants ?? []} />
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
