import { useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { IncidentJoinResponse } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { useInjectedBug } from '../bug-switches';

export function IncidentJoinPage() {
  const doubleJoinBug = useInjectedBug('double-join');
  const { incidentId, inviteToken } = useParams();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [error, setError] = useState('');
  const [joining, setJoining] = useState(false);

  const join = async (event: FormEvent) => {
    event.preventDefault();
    if (!incidentId || !inviteToken || !name.trim()) return;
    setJoining(true);
    setError('');
    try {
      const result = await apiFetch<IncidentJoinResponse>(`/api/incidents/${incidentId}/join`, {
        method: 'POST',
        body: { inviteToken, name: name.trim(), role: role.trim() || undefined },
      });
      sessionStorage.setItem(`incident-participant-token:${incidentId}`, result.participantToken);
      sessionStorage.setItem(`incident-participant-id:${incidentId}`, result.participant.id);
      navigate(`/incident/${incidentId}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setJoining(false);
    }
  };

  return (
    <main className="incident-entry">
      <form className="incident-card" onSubmit={join}>
        <h1>Join live incident</h1>
        <p className="muted">No account or app installation is required.</p>
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            required
            data-testid="incident-name"
          />
        </label>
        <label>
          Role
          <input
            value={role}
            onChange={(e) => setRole(e.target.value)}
            maxLength={40}
            placeholder="Fire chief, Police, Paramedic..."
            data-testid="incident-role"
          />
        </label>
        {error && <div className="incident-error" role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={joining && !doubleJoinBug} type="submit" data-testid="incident-join">
          {joining ? 'Joining...' : 'Join incident'}
        </button>
      </form>
    </main>
  );
}
