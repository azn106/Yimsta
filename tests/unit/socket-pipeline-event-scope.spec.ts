import { describe, expect, it, vi } from 'vitest';
import { KaraokeGateway } from '../../apps/api/src/realtime/karaoke.gateway.js';

describe('pipeline progress event scope', () => {
  it('broadcasts room-associated job progress only to the associated room', () => {
    const gateway = new KaraokeGateway({} as any);
    const roomEmit = vi.fn();
    const globalEmit = vi.fn();
    const to = vi.fn(() => ({ emit: roomEmit }));
    (gateway as any).server = { to, emit: globalEmit };

    gateway.broadcastPipelineUpdate({
      jobId: 'job-room',
      status: 'processing',
      progress: 45,
      songId: 12,
      userId: 7,
      sessionId: 'session-1',
    });

    expect(to).toHaveBeenCalledWith((gateway as any).roomChannel('session-1'));
    expect(roomEmit).toHaveBeenCalledWith('pipeline:job-updated', {
      jobId: 'job-room',
      status: 'processing',
      progress: 45,
      songId: 12,
    });
    expect(globalEmit).not.toHaveBeenCalled();
  });

  it('sends non-room job progress only to sockets owned by the requesting user', () => {
    const gateway = new KaraokeGateway({} as any);
    const globalEmit = vi.fn();
    const ownEmit = vi.fn();
    const otherEmit = vi.fn();
    (gateway as any).server = { emit: globalEmit };
    (gateway as any).connectedSockets.set('own-socket', { emit: ownEmit });
    (gateway as any).connectedSockets.set('other-socket', { emit: otherEmit });
    (gateway as any).socketIdentity.set('own-socket', { kind: 'user', userId: 7 });
    (gateway as any).socketIdentity.set('other-socket', { kind: 'user', userId: 8 });

    gateway.broadcastPipelineUpdate({
      jobId: 'job-private',
      status: 'ready',
      userId: 7,
    });

    expect(ownEmit).toHaveBeenCalledWith('pipeline:job-updated', {
      jobId: 'job-private',
      status: 'ready',
    });
    expect(otherEmit).not.toHaveBeenCalled();
    expect(globalEmit).not.toHaveBeenCalled();
  });

  it('fails closed when no room or owner is available', () => {
    const gateway = new KaraokeGateway({} as any);
    const globalEmit = vi.fn();
    const ownEmit = vi.fn();
    (gateway as any).server = { emit: globalEmit };
    (gateway as any).connectedSockets.set('own-socket', { emit: ownEmit });
    (gateway as any).socketIdentity.set('own-socket', { kind: 'user', userId: 7 });

    gateway.broadcastPipelineUpdate({ jobId: 'job-unowned', status: 'failed' });

    expect(ownEmit).not.toHaveBeenCalled();
    expect(globalEmit).not.toHaveBeenCalled();
  });
});
