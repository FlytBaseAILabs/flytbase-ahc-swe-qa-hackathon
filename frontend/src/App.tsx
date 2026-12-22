import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { CockpitPage } from './pages/CockpitPage';
import { HistoryPage } from './pages/HistoryPage';
import { IncidentPage, JoinPage, StartPage } from './pages/IncidentPages';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<CockpitPage />} />
        <Route path="/start" element={<StartPage />} />
        <Route path="/join/:linkCode" element={<JoinPage />} />
        <Route path="/incident" element={<IncidentPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
