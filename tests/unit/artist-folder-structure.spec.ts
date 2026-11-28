import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@yimsta/config';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  CatalogService,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  LyricsService,
  MediaAssetStorage,
  PipelineService,
  isPathWithinRoot,
  matchesSidecarLyricStem,
  resolveArtistDirectory,
  resolvePrimaryArtistName,
  resolveReplacementTargetDir,
  resolveSidecarStemPath,
  resolveTrackLibraryPaths,
  sanitizeDirectorySegment,
} from '@yimsta/domain';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  type TrackDownloadExecutor,
} from '../../apps/worker/src/download-processor.js';

function resolveSampleMp3(): string {
  const candidates = [
    path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../../sample/SZA/SZA - Snooze.mp3'),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  throw new Error(`Sample MP3 not found in candidates: ${candidates.join(', ')}`);
}

describe('Phase 2: Authoritative Artist Folder Structure & Legacy Flat Compatibility', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-folders-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('sanitizes Windows reserved names, forbidden characters, dot segments, and normalizes Unicode NFC', () => {
    expect(sanitizeDirectorySegment('AC/DC: Live?*')).toBe('AC_DC_ Live__');
    expect(sanitizeDirectorySegment('CON')).toBe('CON_');
    expect(sanitizeDirectorySegment('NUL.txt')).toBe('NUL.txt_');
    expect(sanitizeDirectorySegment('...')).toBe('Unknown Artist');
    expect(sanitizeDirectorySegment('..')).toBe('Unknown Artist');
    expect(sanitizeDirectorySegment('   .   ')).toBe('Unknown Artist');
    expect(sanitizeDirectorySegment('Beyonce\u0301')).toBe('Beyoncé');
  });

  it('extracts primary artist cleanly from collaboration strings and canonical artists array', () => {
    expect(resolvePrimaryArtistName('SZA, Justin Bieber')).toBe('SZA');
    expect(resolvePrimaryArtistName('SZA feat. Justin Bieber')).toBe('SZA');
    expect(resolvePrimaryArtistName('A & B', ['SZA', 'Kendrick Lamar'])).toBe('SZA');
    expect(resolvePrimaryArtistName(undefined, undefined, 'Drake')).toBe('Drake');
    expect(resolvePrimaryArtistName('')).toBe('Unknown Artist');
  });

  it('rejects symlink directories escaping libraryRoot and reuses case-insensitively matching artist folders', async () => {
    const dir = path.join(tmpRoot, 'case-insens-and-symlink');
    const libRoot = path.join(dir, 'library');
    const outsideDir = path.join(dir, 'outside');
    await Promise.all([
      fs.mkdir(path.join(libRoot, 'sza'), { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]);

    const resolved = await resolveArtistDirectory(libRoot, 'SZA', { createIfMissing: true });
    expect(path.basename(resolved)).toBe('sza');
    expect(await isPathWithinRoot(resolved, libRoot)).toBe(true);

    // Concurrent calls for a new artist must converge to a single directory cleanly
    const [d1, d2] = await Promise.all([
      resolveArtistDirectory(libRoot, 'Kendrick Lamar'),
      resolveArtistDirectory(libRoot, 'kendrick lamar'),
    ]);
    expect(d1).toBe(d2);
    expect(fsSync.existsSync(d1)).toBe(true);

    // Symlink escaping outside libraryRoot must be blocked
    const escapeLink = path.join(libRoot, 'evilartist');
    await fs.symlink(outsideDir, escapeLink);
    await expect(resolveArtistDirectory(libRoot, 'EvilArtist')).rejects.toThrow(/symlink|escapes/i);
    expect(await isPathWithinRoot(escapeLink, libRoot)).toBe(false);
  });

  it('places new collaboration tracks in <libraryRoot>/<Primary Artist>/ while preserving legacy flat files in place', async () => {
    const dir = path.join(tmpRoot, 'collab-and-flat');
    const libRoot = path.join(dir, 'library');
    await fs.mkdir(libRoot, { recursive: true });

    // 1. New collaboration track -> placed under primary artist folder
    const collabPaths = await resolveTrackLibraryPaths({
      libraryRoot: libRoot,
      title: 'Snooze',
      artist: 'SZA, Justin Bieber',
      artists: ['SZA', 'Justin Bieber'],
    });
    expect(collabPaths.primaryArtist).toBe('SZA');
    expect(collabPaths.reusedLegacyFlat).toBe(false);
    expect(collabPaths.artistDir).toBe(path.join(libRoot, 'SZA'));
    expect(collabPaths.trackStem).toBe('Snooze');
    expect(collabPaths.originalPath).toBe(path.join(libRoot, 'SZA', 'Snooze.mp3'));
    expect(collabPaths.instrumentalPath).toBe(
      path.join(libRoot, 'SZA', 'Snooze - Instrumental.mp3'),
    );
    expect(collabPaths.artworkPath).toBe(path.join(libRoot, 'SZA', 'Snooze.jpg'));

    // A second song with the same title must not overwrite the first song's assets.
    await fs.writeFile(collabPaths.originalPath, Buffer.from('first song'));
    const duplicatePaths = await resolveTrackLibraryPaths({
      libraryRoot: libRoot,
      title: 'Snooze',
      artist: 'SZA, Justin Bieber',
      artists: ['SZA', 'Justin Bieber'],
    });
    expect(duplicatePaths.trackStem).toBe('Snooze (2)');
    expect(duplicatePaths.originalPath).toBe(path.join(libRoot, 'SZA', 'Snooze (2).mp3'));
    expect(duplicatePaths.instrumentalPath).toBe(
      path.join(libRoot, 'SZA', 'Snooze (2) - Instrumental.mp3'),
    );

    // 2. Legacy flat file present -> reused in place without creating or moving into artist subfolder
    const flatOriginal = path.join(libRoot, 'Drake - Passionfruit.mp3');
    await fs.writeFile(flatOriginal, Buffer.from('legacy'));
    const flatPaths = await resolveTrackLibraryPaths({
      libraryRoot: libRoot,
      title: 'Passionfruit',
      artist: 'Drake',
    });
    expect(flatPaths.reusedLegacyFlat).toBe(true);
    expect(flatPaths.artistDir).toBe(libRoot);
    expect(flatPaths.originalPath).toBe(flatOriginal);
    expect(flatPaths.instrumentalPath).toBe(
      path.join(libRoot, 'Drake - Passionfruit (Instrumental).mp3'),
    );
    expect(fsSync.existsSync(flatOriginal)).toBe(true);
    expect(fsSync.existsSync(path.join(libRoot, 'Drake'))).toBe(false);
  });

  it('strips (Instrumental) suffix for sidecar lyrics and matches standalone instrumentals during catalog import', async () => {
    const dir = path.join(tmpRoot, 'sidecar-matching');
    const libDir = path.join(dir, 'library');
    const artistDir = path.join(libDir, 'SZA');
    await fs.mkdir(artistDir, { recursive: true });

    const instPath = path.join(artistDir, 'SZA - Snooze (Instrumental).mp3');
    await fs.copyFile(resolveSampleMp3(), instPath);

    const lyricsService = new LyricsService([], path.join(dir, 'mxm.txt'));
    const writtenLrc = await lyricsService.writeSidecarLyric({
      audioFilePath: instPath,
      format: 'lrc',
      content: [
        '[00:01.00]Sidecar lyric line one',
        '[00:04.00]Sidecar lyric line two',
        '[00:07.00]Sidecar lyric line three',
      ].join('\n'),
    });
    const writtenElrc = await lyricsService.writeSidecarLyric({
      audioFilePath: instPath,
      format: 'elrc',
      content: [
        '[00:01.00]<00:01.20>Sidecar one',
        '[00:04.00]<00:04.20>Sidecar two',
        '[00:07.00]<00:07.20>Sidecar three',
      ].join('\n'),
    });

    expect(path.basename(writtenLrc)).toBe('SZA - Snooze.lrc');
    expect(path.basename(writtenElrc)).toBe('SZA - Snooze.elrc');
    expect(resolveSidecarStemPath(instPath)).toBe(path.join(artistDir, 'SZA - Snooze'));
    expect(matchesSidecarLyricStem('SZA - Snooze', 'SZA - Snooze (Instrumental)', 'snooze')).toBe(
      true,
    );
    const titleOnlyInstrumental = path.join(artistDir, 'Song Title - Instrumental.mp3');
    expect(resolveSidecarStemPath(titleOnlyInstrumental)).toBe(
      path.join(artistDir, 'Song Title'),
    );
    expect(matchesSidecarLyricStem('Song Title', 'Song Title - Instrumental', 'song title')).toBe(
      true,
    );

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const catalogService = new CatalogService(catalogRepo, path.join(dir, 'artwork'));
    const lib = await catalogRepo.createLibrary('Main', libDir);
    const song = await catalogService.importAudioFile(lib.id, instPath, {
      title: 'Snooze',
      artist: 'SZA',
    });
    expect(song.instrumentalAudioPath).toBe(instPath);
    const lyric = await catalogRepo.getLyricsBySongId(song.id);
    expect(lyric?.lrcPath).toBe(writtenLrc);
    expect(lyric?.elrcPath).toBe(writtenElrc);
    const dto = await catalogService.toSongDto(song);
    expect(dto.hasLrc).toBe(true);
    expect(dto.hasElrc).toBe(true);
  });

  it('resolves local artist.jpg artwork from the artist folder and caches it', async () => {
    const dir = path.join(tmpRoot, 'local-artist-artwork');
    const libDir = path.join(dir, 'library');
    const artistDir = path.join(libDir, 'SZA');
    const artworkDir = path.join(dir, 'artwork');
    await fs.mkdir(artistDir, { recursive: true });
    await fs.writeFile(path.join(artistDir, 'artist.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const library = await catalogRepo.createLibrary('Main', libDir);
    const artist = await catalogRepo.getOrCreateArtist('SZA');
    const catalogService = new CatalogService(catalogRepo, artworkDir);

    const resolved = await catalogService.resolveArtistArtworkPath(artist.id);
    const updated = await catalogRepo.findArtistById(artist.id);

    expect(resolved).toBeTruthy();
    expect(fsSync.existsSync(resolved!)).toBe(true);
    expect(updated?.artworkSource).toBe('local');
    expect(updated?.artworkVerified).toBe(true);
    expect(updated?.artworkPath).toBeTruthy();
    expect(library.path).toBe(libDir);
  });

  it('refreshes artist artwork through exact MusicBrainz matching and Fanart.tv', async () => {
    const dir = path.join(tmpRoot, 'fanart-artist-artwork');
    const libDir = path.join(dir, 'library');
    const artworkDir = path.join(dir, 'artwork');
    await fs.mkdir(libDir, { recursive: true });

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const artist = await catalogRepo.getOrCreateArtist('SZA');
    const fanartImageUrl = 'https://assets.fanart.tv/fanart/music/mbid-sza/artistthumb/sza.jpg';
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetchFn = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('musicbrainz.org')) {
        return new Response(JSON.stringify({ artists: [{ id: 'mbid-sza', name: 'SZA' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('webservice.fanart.tv')) {
        return new Response(JSON.stringify({ artistthumb: [{ url: fanartImageUrl }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === fanartImageUrl) {
        return new Response(jpeg, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      throw new Error('Unexpected artwork provider URL: ' + url);
    }) as typeof fetch;
    const catalogService = new CatalogService(catalogRepo, artworkDir, {
      fetchFn,
      fanartApiKey: 'test-fanart-key',
    });

    const result = await catalogService.refreshArtistArtwork(artist.id);
    const updated = await catalogRepo.findArtistById(artist.id);

    expect(result.status).toBe('updated');
    expect(result.artworkUrl).toBe('/api/artists/' + artist.id + '/artwork');
    expect(updated?.musicbrainzId).toBe('mbid-sza');
    expect(updated?.artworkSource).toBe('fanart.tv');
    expect(updated?.artworkSourceUrl).toBe(fanartImageUrl);
    expect(updated?.artworkVerified).toBe(true);
    expect(updated?.artworkPath).toBeTruthy();
  });

  it('keeps same-title recordings separate when album or ISRC identifies a different recording', async () => {
    const dir = path.join(tmpRoot, 'same-title-distinct-recordings');
    const libDir = path.join(dir, 'library');
    const artistDir = path.join(libDir, 'SZA');
    await fs.mkdir(artistDir, { recursive: true });

    const firstAudio = path.join(artistDir, 'Intro.mp3');
    const secondAudio = path.join(artistDir, 'Intro (2).mp3');
    await fs.writeFile(firstAudio, Buffer.from('first recording'));
    await fs.writeFile(secondAudio, Buffer.from('second recording'));

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const catalogService = new CatalogService(catalogRepo, path.join(dir, 'artwork'));
    const library = await catalogRepo.createLibrary('Main', libDir);

    const first = await catalogService.importAudioFile(library.id, firstAudio, {
      title: 'Intro',
      artist: 'SZA',
      album: 'Album A',
      duration: 180,
      isrc: 'USAAA2600001',
    });
    const second = await catalogService.importAudioFile(library.id, secondAudio, {
      title: 'Intro',
      artist: 'SZA',
      album: 'Album B',
      duration: 180,
      isrc: 'USBBB2600002',
    });

    expect(first.id).not.toBe(second.id);
    expect(first.albumId).not.toBe(second.albumId);
    expect(first.mainAudioPath).toBe(firstAudio);
    expect(second.mainAudioPath).toBe(secondAudio);
  });

  it('imports artist-folder identity and title-matched JPG artwork sidecars when audio tags are absent', async () => {
    const dir = path.join(tmpRoot, 'folder-metadata-and-artwork');
    const libDir = path.join(dir, 'library');
    const artistDir = path.join(libDir, 'SZA');
    const artworkDir = path.join(dir, 'artwork');
    await fs.mkdir(artistDir, { recursive: true });

    const audioPath = path.join(artistDir, 'Song Title.mp3');
    const artworkPath = path.join(artistDir, 'Song Title.jpg');
    await fs.writeFile(audioPath, Buffer.from('audio fixture without ID3 metadata'));
    await fs.writeFile(artworkPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const catalogService = new CatalogService(catalogRepo, artworkDir);
    const library = await catalogRepo.createLibrary('Main', libDir);
    const song = await catalogService.importAudioFile(library.id, audioPath);

    expect(song.title).toBe('Song Title');
    const songArtists = await catalogRepo.getSongArtists(song.id);
    expect(songArtists[0]?.name).toBe('SZA');
    expect(song.artworkPath).toBeTruthy();
    expect(fsSync.existsSync(path.join(artworkDir, song.artworkPath!))).toBe(true);
  });

  it('never writes replacement instrumental inside MEDIA_ROOT/songs when song.mainAudioPath is missing on disk', async () => {
    const dir = path.join(tmpRoot, 'replace-inst-media-root-guard');
    const libDir = path.join(dir, 'library');
    const mediaRoot = path.join(dir, 'media');
    const stagingRoot = path.join(dir, 'staging');
    const downloadsDir = path.join(dir, 'downloads');
    const artworkDir = path.join(dir, 'artwork');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(downloadsDir, { recursive: true }),
      fs.mkdir(artworkDir, { recursive: true }),
    ]);

    // First verify resolveReplacementTargetDir rejects paths outside libraryRoot
    const targetDir = await resolveReplacementTargetDir({
      libraryRoot: libDir,
      primaryArtist: 'SZA',
      existingMainPath: path.join(mediaRoot, 'songs', '42', 'original', 'v1.mp3'),
      existingInstrumentalPath: null,
    });
    expect(targetDir).toBe(path.join(libDir, 'SZA'));
    expect(targetDir.startsWith(mediaRoot)).toBe(false);

    const samplePath = resolveSampleMp3();
    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, artworkDir);
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const lib = await catalogRepo.createLibrary('Test Library', libDir);
    const lyricsService = new LyricsService([], path.join(dir, 'mxm.txt'));

    // Seed an imported song, activate immutable original asset, then delete song's library mainAudioPath
    const initialOrigLibPath = path.join(libDir, 'SZA', 'SZA - Snooze.mp3');
    await fs.mkdir(path.dirname(initialOrigLibPath), { recursive: true });
    await fs.copyFile(samplePath, initialOrigLibPath);
    const song = await catalogService.importAudioFile(lib.id, initialOrigLibPath, {
      title: 'Snooze',
      artist: 'SZA',
      album: 'SOS',
    });
    await mediaStorage.stageAndActivate({
      songId: song.id,
      variant: 'original',
      sourceFilePath: initialOrigLibPath,
    });
    // Simulate missing/deleted main library file so processor falls back to mediaStorage.resolveActivePath
    await fs.rm(initialOrigLibPath, { force: true });

    const audioEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.copyFile(samplePath, outPath);
      return new Response(JSON.stringify({ ok: true, instrumental_mp3_path: outPath }), {
        status: 200,
      });
    });

    const executor: TrackDownloadExecutor = {
      async downloadAudio({ targetAudioPath }) {
        await fs.copyFile(samplePath, targetAudioPath);
      },
    };

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService,
      audioEngine,
      executor,
      downloadsDir,
      defaultLibraryId: lib.id,
      logger: createLogger({ service: 'phase2-replace-test', level: 'error' }),
    });

    const repJob = await pipelineRepo.createReplacementJob({
      songId: song.id,
      jobType: 'regenerate_instrumental',
      reSeparateInstrumental: true,
      refetchLyrics: false,
    });

    await processor.processReplaceInstrumentalJob(repJob.id);

    const updatedJob = await pipelineRepo.findReplacementJob(repJob.id);
    expect(updatedJob?.status).toBe('completed');

    const updatedSong = await catalogRepo.findSongById(song.id);
    expect(updatedSong?.instrumentalAudioPath).toBe(
      path.join(libDir, 'SZA', 'SZA - Snooze (Instrumental).mp3'),
    );
    expect(updatedSong?.instrumentalAudioPath?.startsWith(mediaRoot)).toBe(false);
    expect(fsSync.existsSync(updatedSong!.instrumentalAudioPath!)).toBe(true);
    expect(mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeTruthy();

    // Ensure no library-named instrumental file leaked into MEDIA_ROOT/songs/<id>/original/
    const origAssetDir = path.join(mediaRoot, 'songs', String(song.id), 'original');
    const origEntries = await fs.readdir(origAssetDir);
    expect(origEntries.some((name) => name.includes('Instrumental'))).toBe(false);
  });
});
