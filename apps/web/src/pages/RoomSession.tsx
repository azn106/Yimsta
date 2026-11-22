import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { io, type Socket } from 'socket.io-client';
import { Disc, Monitor, Music } from 'lucide-react';
import type {
  ClientRole,
  PlaybackCommand,
  PlaybackSyncPulse,
  SessionStateDto,
  SocketJoinRoomAck,
} from '@yimsta/contracts';
import {
  applyTextCase,
  DEFAULT_LYRICS_SETTINGS,
  getAlignmentClass,
  getFontFamilyStyle,
  parseLrc,
  resolveLyricsSettings,
  type LyricsAppearanceSettings,
} from '@yimsta/shared';
import { apiRequest, ApiRequestError } from '../lib/api.js';
import { getGuestToken } from '../lib/auth.js';
import { AutoResponsiveLyrics } from '../components/AutoResponsiveLyrics.js';
import GuestRoom from '../components/GuestRoom.js';
import HostRemoteView from '../components/HostRemoteView.js';
import StageView from '../components/StageView.js';

export default function RoomSession() {
  const { sessionId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const rawRole = searchParams.get('role');
  const role: ClientRole =
    rawRole === 'stage' || rawRole === 'host_remote' || rawRole === 'display' || rawRole === 'guest'
      ? rawRole
      : 'guest';

  const [sessionState, setSessionState] = useState<SessionStateDto | null>(null);
  const [latestPulse, setLatestPulse] = useState<PlaybackSyncPulse | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isClosed, setIsClosed] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const fenceTokenRef = useRef<number>(1);

  const guestMeta = useMemo(() => {
    try {
      const raw = sessionStorage.getItem(`yimsta_guest_meta_${sessionId}`);
      if (raw) {
        return JSON.parse(raw) as {
          controllerId: string;
          displayName: string;
          clientType: 'singer' | 'display';
          roomCode: string;
        };
      }
    } catch {}
    return {
      controllerId: 'guest',
      displayName: 'Guest',
      clientType: 'singer' as const,
      roomCode: '',
    };
  }, [sessionId]);

  const fetchState = useCallback(async () => {
    if (!sessionId) return;
    try {
      const res = await apiRequest<{ state: SessionStateDto }>(`/api/karaoke/sessions/${sessionId}/state`, {
        sessionId,
      });
      setSessionState(res.state);
      fenceTokenRef.current = res.state.session.fenceToken;
      if (res.state.session.status === 'closed') {
        setIsClosed(true);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load room state');
    }
  }, [sessionId]);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  useEffect(() => {
    if (!sessionId) return;
    const guestJwt = getGuestToken(sessionId);
    // If no JavaScript token is present, the browser still sends the HttpOnly
    // yimsta_token cookie with this same-origin Socket.IO handshake.
    const socket = io('/karaoke', {
      auth: guestJwt ? { guestJwt } : {},
      withCredentials: true,
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;

    const joinRoom = () => {
      socket.emit(
        'room:join',
        { sessionId, role, controllerId: guestMeta.controllerId },
        (ack: SocketJoinRoomAck) => {
          if (ack?.ok && ack.state) {
            setSessionState(ack.state);
            fenceTokenRef.current = ack.fenceToken ?? ack.state.session.fenceToken;
          } else if (ack?.error) {
            setErrorMsg(ack.error);
          }
        },
      );
    };

    socket.on('connect', () => {
      setIsConnected(true);
      joinRoom();
    });

    socket.on('disconnect', () => setIsConnected(false));

    socket.on('room:state', (next: SessionStateDto) => {
      setSessionState(next);
      fenceTokenRef.current = next.session.fenceToken;
      if (next.session.status === 'closed') {
        setIsClosed(true);
      }
    });

    socket.on('playback:sync', (pulse: PlaybackSyncPulse) => {
      setLatestPulse(pulse);
    });

    socket.on('room:closed', () => {
      setIsClosed(true);
    });

    socket.on('room:error', (payload: { message?: string }) => {
      if (payload?.message) setErrorMsg(payload.message);
    });

    const applyFenceTokenUpdate = (nextToken: number) => {
      if (nextToken > fenceTokenRef.current) {
        fenceTokenRef.current = nextToken;
      }
      setSessionState((prev) => {
        if (!prev || prev.session.fenceToken >= nextToken) return prev;
        return {
          ...prev,
          session: { ...prev.session, fenceToken: nextToken },
          playback: { ...prev.playback, fenceToken: nextToken },
        };
      });
    };

    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    if (role === 'stage' || role === 'host_remote') {
      heartbeatTimer = setInterval(() => {
        if (socket.connected) {
          socket.emit(
            'host:heartbeat',
            { sessionId, fenceToken: fenceTokenRef.current },
            (ack?: { ok?: boolean; fenceToken?: number; error?: string }) => {
              if (ack?.ok && typeof ack.fenceToken === 'number') {
                applyFenceTokenUpdate(ack.fenceToken);
              } else if (ack && ack.ok === false) {
                void fetchState();
              }
            },
          );
        } else {
          apiRequest<{ fenceToken?: number }>(`/api/karaoke/sessions/${sessionId}/heartbeat`, {
            method: 'POST',
            body: JSON.stringify({ fenceToken: fenceTokenRef.current }),
          })
            .then((res) => {
              if (typeof res?.fenceToken === 'number') {
                applyFenceTokenUpdate(res.fenceToken);
              }
            })
            .catch((err) => {
              if (err instanceof ApiRequestError && err.code === 'STALE_FENCE_TOKEN') {
                void fetchState();
              }
            });
        }
      }, 15_000);
    }

    return () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      socket.emit('room:leave', { sessionId });
      socket.disconnect();
      socketRef.current = null;
    };
  }, [sessionId, role, guestMeta.controllerId, navigate, fetchState]);

  const sendCommand = useCallback(
    async (cmd: PlaybackCommand) => {
      if (role === 'guest' || role === 'display') {
        throw new Error('This role cannot control playback');
      }
      const execute = (token: number) =>
        apiRequest<{ state: SessionStateDto }>(`/api/karaoke/sessions/${sessionId}/command`, {
          method: 'POST',
          body: JSON.stringify({ ...cmd, fenceToken: token }),
        });

      try {
        const res = await execute(fenceTokenRef.current);
        setSessionState(res.state);
        fenceTokenRef.current = res.state.session.fenceToken;
      } catch (err) {
        if (err instanceof ApiRequestError && err.code === 'STALE_FENCE_TOKEN') {
          const latest = await apiRequest<{ state: SessionStateDto }>(
            `/api/karaoke/sessions/${sessionId}/state`,
            { sessionId },
          );
          setSessionState(latest.state);
          fenceTokenRef.current = latest.state.session.fenceToken;
          const retryRes = await execute(latest.state.session.fenceToken);
          setSessionState(retryRes.state);
          fenceTokenRef.current = retryRes.state.session.fenceToken;
          return;
        }
        throw err;
      }
    },
    [sessionId, role],
  );

  const handleCloseRoom = useCallback(async () => {
    await apiRequest(`/api/karaoke/sessions/${sessionId}/close`, { method: 'POST' });
    setIsClosed(true);
    navigate('/rooms');
  }, [sessionId, navigate]);

  if (errorMsg && !sessionState) {
    return (
      <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-6">
        <div className="max-w-sm w-full bg-[#12131D] border border-white/10 rounded-3xl p-6 text-center space-y-4">
          <h2 className="text-lg font-black">Room Unavailable</h2>
          <p className="text-xs text-zinc-400">{errorMsg}</p>
          <button
            type="button"
            onClick={() => navigate(role === 'stage' || role === 'host_remote' ? '/rooms' : '/join')}
            className="px-5 py-2.5 rounded-xl bg-[#F472B6] text-white text-xs font-bold"
          >
            Go Back
          </button>
        </div>
      </div>
    );
  }

  if (!sessionState) {
    return (
      <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center">
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <Disc className="w-5 h-5 animate-spin text-[#F472B6]" />
          <span>Joining room...</span>
        </div>
      </div>
    );
  }

  if (role === 'guest') {
    return (
      <GuestRoom
        sessionId={sessionId}
        roomCode={sessionState.session.roomCode || guestMeta.roomCode}
        guestUsername={guestMeta.displayName}
        controllerId={guestMeta.controllerId}
        queue={sessionState.queue}
        onRefreshState={fetchState}
        isSessionClosed={isClosed || sessionState.session.status === 'closed'}
      />
    );
  }

  if (role === 'display') {
    return (
      <ReadOnlyDisplayView
        sessionId={sessionId}
        state={sessionState}
        pulse={latestPulse ?? sessionState.playback}
        isClosed={isClosed || sessionState.session.status === 'closed'}
      />
    );
  }

  if (role === 'host_remote') {
    return (
      <HostRemoteView
        sessionId={sessionId}
        state={sessionState}
        latestPulse={latestPulse}
        isConnected={isConnected}
        onCommand={sendCommand}
        onRefreshState={fetchState}
        onCloseRoom={handleCloseRoom}
        onSwitchToStage={() => setSearchParams({ role: 'stage' })}
        onExit={() => navigate('/rooms')}
      />
    );
  }

  return (
    <StageView
      sessionId={sessionId}
      state={sessionState}
      latestPulse={latestPulse}
      socket={socketRef.current}
      isConnected={isConnected}
      onCommand={sendCommand}
      onRefreshState={fetchState}
      onCloseRoom={handleCloseRoom}
      onExit={() => navigate('/rooms')}
    />
  );
}

function ReadOnlyDisplayView({
  sessionId,
  state,
  pulse,
  isClosed,
}: {
  sessionId: string;
  state: SessionStateDto;
  pulse: PlaybackSyncPulse;
  isClosed: boolean;
}) {
  const [lyricsRaw, setLyricsRaw] = useState<{ lrc: string | null; elrc: string | null }>({ lrc: null, elrc: null });
  const [settings, setSettings] = useState<LyricsAppearanceSettings>(DEFAULT_LYRICS_SETTINGS);
  const [displayTime, setDisplayTime] = useState(pulse.positionSeconds);
  const pulseAnchorRef = useRef({
    positionSeconds: pulse.positionSeconds,
    receivedAt: 0,
    playing: pulse.playing,
    durationSeconds: pulse.durationSeconds,
  });

  // Each authoritative sync pulse re-anchors the remote display's local clock.
  // The display interpolates between pulses only; it never owns or controls audio.
  useEffect(() => {
    pulseAnchorRef.current = {
      positionSeconds: pulse.positionSeconds,
      receivedAt: performance.now(),
      playing: pulse.playing,
      durationSeconds: pulse.durationSeconds,
    };
    setDisplayTime(pulse.positionSeconds);
  }, [pulse.positionSeconds, pulse.playing, pulse.songId, pulse.sentAtMs, pulse.fenceToken]);

  useEffect(() => {
    if (!pulse.playing || isClosed) return;
    let frameId = 0;
    const interpolate = () => {
      const anchor = pulseAnchorRef.current;
      const elapsed = Math.max(0, (performance.now() - anchor.receivedAt) / 1000);
      const nextTime = anchor.positionSeconds + (anchor.playing ? elapsed : 0);
      setDisplayTime(
        anchor.durationSeconds > 0 ? Math.min(anchor.durationSeconds, nextTime) : nextTime,
      );
      frameId = requestAnimationFrame(interpolate);
    };
    frameId = requestAnimationFrame(interpolate);
    return () => cancelAnimationFrame(frameId);
  }, [pulse.playing, pulse.songId, isClosed]);

  useEffect(() => {
    apiRequest<{ settings: LyricsAppearanceSettings }>('/api/karaoke/settings/lyrics')
      .then((res) => setSettings(resolveLyricsSettings(res.settings)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!pulse.songId) {
      setLyricsRaw({ lrc: null, elrc: null });
      return;
    }
    apiRequest<{ lrc: string | null; elrc: string | null }>(`/api/songs/${pulse.songId}/lyrics`, { sessionId })
      .then((res) => setLyricsRaw({ lrc: res.lrc, elrc: res.elrc }))
      .catch(() => {});
  }, [pulse.songId, sessionId]);

  if (isClosed) {
    return (
      <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-6">
        <div className="text-center space-y-2">
          <h2 className="text-2xl font-black">SESSION ENDED</h2>
          <p className="text-xs text-zinc-400">Room {state.session.roomCode} has closed.</p>
        </div>
      </div>
    );
  }

  const fmt = pulse.lyricsFormat === 'elrc' && lyricsRaw.elrc ? 'elrc' : 'lrc';
  const raw = fmt === 'elrc' ? lyricsRaw.elrc || lyricsRaw.lrc : lyricsRaw.lrc || lyricsRaw.elrc;
  const parsed = raw ? parseLrc(raw, fmt) : [];
  const focusIdx = parsed.reduce((acc, l, idx) => (displayTime >= l.time ? idx : acc), 0);

  return (
    <div className="fixed inset-0 bg-[#08090E] text-white flex flex-col">
      <header className="px-5 py-3 border-b border-white/10 flex items-center justify-between text-xs">
        <div className="flex items-center gap-2">
          <Monitor className="w-4 h-4 text-[#F472B6]" />
          <span className="font-bold">{state.session.name}</span>
          <span className="text-zinc-500">Read-Only Display (No Audio)</span>
        </div>
        <span className="font-mono font-black text-[#F472B6]">{state.session.roomCode}</span>
      </header>
      <main className="flex-1 flex items-center justify-center p-6">
        {parsed.length > 0 ? (
          <AutoResponsiveLyrics
            lyrics={parsed}
            focusIndex={focusIdx}
            lyricsSettings={settings}
            isHighlighted
            sectionsCount={fmt === 'elrc' ? settings.elrcVisibleLines : settings.lrcVisibleLines}
            applyTextCase={(t, c) => applyTextCase(t, c ?? 'original')}
            getFontFamilyStyle={(f, c) => getFontFamilyStyle(f ?? 'ltkaraoke', c)}
            getAlignmentClass={(a) => getAlignmentClass((a as 'left' | 'center' | 'right') ?? 'center')}
            currentTime={displayTime}
            lyricOffset={fmt === 'elrc' ? pulse.elrcOffsetMs : pulse.lrcOffsetMs}
            lyricsFormat={fmt}
          />
        ) : (
          <div className="text-center space-y-2">
            <Music className="w-10 h-10 text-[#F472B6] mx-auto" />
            <p className="text-lg font-black">Room {state.session.roomCode}</p>
            <p className="text-xs text-zinc-400">Waiting for synced lyrics...</p>
          </div>
        )}
      </main>
    </div>
  );
}
