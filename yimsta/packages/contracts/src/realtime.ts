import { z } from 'zod';
import {
  ClientRoleSchema,
  type ClientRole,
  type PlaybackCommand,
  type PlaybackSyncPulse,
  type SessionStateDto,
} from './rooms.js';

export const SocketRoomJoinSchema = z.object({
  sessionId: z.string().min(1),
  role: ClientRoleSchema.default('guest'),
  controllerId: z.string().trim().min(1).max(64).optional(),
});

export const SocketRoomLeaveSchema = z.object({
  sessionId: z.string().min(1),
});

export const SocketHostHeartbeatSchema = z.object({
  sessionId: z.string().min(1),
  fenceToken: z.number().int().nonnegative().optional(),
});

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
