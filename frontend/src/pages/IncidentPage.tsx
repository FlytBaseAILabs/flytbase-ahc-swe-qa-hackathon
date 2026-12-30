import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { INCIDENT_EVENTS } from '@cockpit/protocol';
import type {
  Incident,
  IncidentHistory,
  IncidentSocketSnapshot,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { config } from '../config';
import { socketClient } from '../socket/socket-client';

export function IncidentPage() {
  const { incidentId } = useParams();
  const navigate = useNavigate();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [error, setError] = useState('');
  const [invitePath, setInvitePath] = useState('');
  const [left, setLeft] = useState(false);

  const ownerToken = incidentId ? sessionStorage.getItem(`incident-owner-token:${incidentId}`) : null;
  const participantToken = incidentId ? sessionStorage.getItem(`incident-participant-token:${incidentId}`) : null;
  const inviteToken = incidentId ? sessionStorage.getItem(`incident-invite-token:${incidentId}`) : null;
  const participantId = incidentId ? sessionStorage.getItem(`incident-participant-id:${incidentId}`) : null;
  const accessToken = ownerToken || participantToken;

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
      setIncident((payload as IncidentSocketSnapshot).incident);
    });
    const offParticipants = socketClient.onEvent(INCIDENT_EVENTS.PARTICIPANTS, (payload) => {
      setIncident(payload as Incident);
    });
    const offClosed = socketClient.onEvent(INCIDENT_EVENTS.CLOSED, (payload) => {
      setIncident((payload as { incident: Incident }).incident);
    });
    socketClient.emit(INCIDENT_EVENTS.SUBSCRIBE);

    return () => {
      offSnapshot();
      offParticipants();
      offClosed();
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

  return (
    <main className="incident-page">
      <header className="incident-header">
        <button className="btn-ghost" onClick={() => navigate('/')}>Cockpit</button>
        <div>
          <h1>{incident?.title ?? 'Live incident'}</h1>
          <span className={`incident-status incident-status-${incident?.status ?? 'active'}`} data-testid="incident-status">
            {incident?.status === 'closed' ? 'Closed' : 'Active'}
          </span>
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

      <section className="panel incident-participants">
        <h2>Participants</h2>
        <ul>
          {incident?.participants.map((participant) => (
            <li key={participant.id} data-testid={`incident-participant-${participant.id}`}>
              <strong>{participant.name}</strong>
              <span>{participant.role}</span>
              <span className={`participant-state participant-${participant.connection}`}>
                {participant.joinState === 'left'
                  ? 'left'
                  : participant.connection}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
