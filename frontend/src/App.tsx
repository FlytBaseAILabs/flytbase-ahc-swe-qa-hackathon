import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { BugSwitchesProvider } from './bug-switches';
import { CockpitPage } from './pages/CockpitPage';
import { IncidentJoinPage } from './pages/IncidentJoinPage';
import { IncidentPage } from './pages/IncidentPage';

export function App() {
  return (
    <BugSwitchesProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<CockpitPage />} />
          <Route path="/join/:incidentId/:inviteToken" element={<IncidentJoinPage />} />
          <Route path="/incident/:incidentId" element={<IncidentPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </BugSwitchesProvider>
  );
}
