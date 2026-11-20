import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { Disc } from 'lucide-react';
import { JukeboxAudioProvider } from './engines/jukebox/JukeboxAudioEngine.js';
import { apiRequest, queryClient } from './lib/api.js';
import Layout from './components/Layout.js';
import Setup from './pages/Setup.js';
import Login from './pages/Login.js';
import Home from './pages/Home.js';
import Library from './pages/Library.js';
import Download from './pages/Download.js';
import Rooms from './pages/Rooms.js';
import Join from './pages/Join.js';
import RoomSession from './pages/RoomSession.js';
import Settings from './pages/Settings.js';
import Users from './pages/Users.js';

export function App() {
  const [setupCompleted, setSetupCompleted] = useState<boolean | null>(null);

  useEffect(() => {
    apiRequest<{ setupCompleted?: boolean; isSetup?: boolean }>('/api/setup/status')
      .then((res) => setSetupCompleted(Boolean(res.setupCompleted ?? res.isSetup)))
      .catch(() => setSetupCompleted(true));
  }, []);

  if (setupCompleted === null) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#08090E] text-white">
        <Disc className="w-7 h-7 animate-spin text-[#F472B6]" />
      </div>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <JukeboxAudioProvider>
        <BrowserRouter>
          <Routes>
            <Route
              path="/setup"
              element={
                setupCompleted ? (
                  <Navigate to="/" replace />
                ) : (
                  <Setup onSetupComplete={() => setSetupCompleted(true)} />
                )
              }
            />
            <Route path="/login" element={setupCompleted ? <Login /> : <Navigate to="/setup" replace />} />
            <Route path="/join" element={<Join />} />
            <Route path="/rooms/:sessionId" element={<RoomSession />} />

            <Route
              path="/"
              element={setupCompleted ? <Layout /> : <Navigate to="/setup" replace />}
            >
              <Route index element={<Home />} />
              <Route path="library" element={<Library />} />
              <Route path="download" element={<Download />} />
              <Route path="rooms" element={<Rooms />} />
              <Route path="settings" element={<Settings />} />
              <Route path="users" element={<Users />} />
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </JukeboxAudioProvider>
    </QueryClientProvider>
  );
}

export default App;
