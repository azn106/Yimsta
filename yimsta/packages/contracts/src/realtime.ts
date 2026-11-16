import type { ClientRole, PlaybackCommand, PlaybackSyncPulse, SessionStateDto } from './rooms.js';

export interface SocketJoinRoomPayload {
  sessionId: string;
  role: ClientRole;
  controllerId?: string;
}

export interface SocketJoinRoomAck {
  ok: boolean;
  error?: string;
  fenceToken?: number;
  state?: SessionStateDto;
}

export interface ServerToClientEvents {
  'room:state': (state: SessionStateDto) => void;
  'playback:sync': (pulse: PlaybackSyncPulse) => void;
  'room:closed': (payload: { sessionId: string; reason: string }) => void;
  'room:error': (payload: { code: string; message: string }) => void;
  'pipeline:job-updated': (payload: {
    jobId: string;
    status: string;
    progress?: number;
    songId?: number;
  }) => void;
}

export interface ClientToServerEvents {
  'room:join': (payload: SocketJoinRoomPayload, ack?: (res: SocketJoinRoomAck) => void) => void;
  'room:leave': (payload: { sessionId: string }) => void;
  'host:heartbeat': (payload: { sessionId: string; fenceToken?: number }) => void;
  'playback:command': (
    payload: { sessionId: string } & PlaybackCommand,
    ack?: (res: { ok: boolean; error?: string; state?: SessionStateDto }) => void,
  ) => void;
  'playback:sync': (pulse: PlaybackSyncPulse) => void;
}
