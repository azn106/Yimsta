import { describe, expect, it } from 'vitest';
import { createOutboxEnvelope, InMemoryYimstaStore } from '@yimsta/db';
import {
  InMemoryCatalogRepository,
  InMemoryPipelineRepository,
  PipelineService,
} from '@yimsta/domain';

describe('RM9 Spotify playlist import workflow', () => {
  it('attaches completed tracks progressively while preserving Spotify source order', async () => {
    const store = new InMemoryYimstaStore();
    const catalog = new InMemoryCatalogRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const pipeline = new PipelineService(pipelineRepo);
    const playlist = await catalog.createPlaylist(1, 'Road Trip', null, {
      isPublic: false,
      sourceType: 'spotify',
      sourceId: '3cEYpjA9oz9GiPac4AsH4n',
      coverPath: 'https://i.scdn.co/image/playlist-cover',
    });

    const created = await pipeline.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        urlOrQuery: 'https://open.spotify.com/playlist/3cEYpjA9oz9GiPac4AsH4n',
        playlistId: playlist.id,
        playlistName: playlist.name,
        tracks: [
          { title: 'Later Track', artist: 'Artist', position: 1 },
          { title: 'Earlier Track', artist: 'Artist', position: 0 },
        ],
      },
    });

    expect(created.job.playlistId).toBe(playlist.id);
    expect(created.job.playlistName).toBe('Road Trip');

    // The second source track finishes first; the playlist still sorts by source order.
    for (const [index, songId] of [[1, 202], [0, 101]] as const) {
      const track = created.tracks[index];
      const updated = await pipelineRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: track.id,
        status: 'ready',
        songId,
        outboxEvent: createOutboxEnvelope({
          eventId: `ready-${track.id}`,
          eventType: 'media.track.ready',
          aggregateType: 'download_track',
          aggregateId: track.id,
          aggregateVersion: 2,
          traceId: created.job.id,
          payload: {
            downloadJobId: created.job.id,
            trackJobId: track.id,
            songId,
            status: 'ready',
          },
        }),
      });
      expect(updated?.status).toBe('ready');
    }

    const found = await catalog.getPlaylistWithSongs(playlist.id, 1);
    expect(found?.songIds).toEqual([202, 101]);
  });

  it('allows public reads but keeps private playlists private and all edits owner-only', async () => {
    const store = new InMemoryYimstaStore();
    const catalog = new InMemoryCatalogRepository(store);
    const privatePlaylist = await catalog.createPlaylist(1, 'Private');
    const publicPlaylist = await catalog.createPlaylist(1, 'Public', null, { isPublic: true });

    expect(await catalog.getPlaylistWithSongs(privatePlaylist.id, 2)).toBeNull();
    expect((await catalog.getPlaylistWithSongs(publicPlaylist.id, 2))?.playlist.id).toBe(publicPlaylist.id);
    expect(await catalog.updatePlaylist(publicPlaylist.id, 2, { name: 'Changed by stranger' })).toBeNull();
    await expect(catalog.addSongsToPlaylist(publicPlaylist.id, 2, [1])).rejects.toThrow(
      'Playlist not found or access denied',
    );
    expect((await catalog.listPlaylistsForUser(2)).map((entry) => entry.id)).toEqual([publicPlaylist.id]);
  });
});
