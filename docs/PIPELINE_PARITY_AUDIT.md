# Yimly-to-Yimsta Pipeline Parity Audit

Status: implementation and verification work is being performed on the isolated branch fix/pipeline-parity-completion. This document records the source-level comparison and the corrections made in that branch. It does not claim that the branch has been merged or deployed to the user's local stack.

## Audit objective

Use the original Yimly Karaoke implementation as the behavioural reference while retaining Yimsta's backend-only architecture. Do not copy the old frontend, old server layout or old queue implementation into Yimsta.

Yimsta remains responsible for API, authentication, rooms, queues, database, media storage, downloads, lyrics/artwork providers, audio processing, recovery and deployment. The future frontend is a separate client using HTTP and Socket.IO only.

## Source areas compared

### Original Yimly reference

- server/lib/download-queue.ts
- server/lib/processing-queue.ts
- server/lib/song-processor.ts
- server/lib/artist-image-refresher.ts
- server/lib/youtube-matcher.ts and related resolver/provider modules
- Original settings, replacement and media-library helpers

### Yimsta implementation

- apps/api/src/modules/pipeline.controller.ts
- apps/api/src/modules/rooms.controller.ts
- apps/api/src/modules/catalog.controller.ts
- apps/api/src/modules/lyrics.controller.ts
- apps/api/src/realtime/karaoke.gateway.ts
- apps/api/src/create-app.ts
- apps/worker/src/download-processor.ts
- apps/worker/src/main.ts
- apps/audio-engine
- packages/domain/src/resolver.ts
- packages/domain/src/pipeline-service.ts
- packages/domain/src/media-storage.ts
- packages/domain/src/pg-repositories.ts
- packages/domain/src/in-memory-repositories.ts
- packages/domain/src/library-paths.ts
- docker-compose.yml and Windows deployment scripts

## Canonical normal-download lifecycle

1. Search/resolve metadata through the backend. Text search returns iTunes catalogue metadata only, not raw YouTube search results. The default result count is 50.
2. A host creates a download job through the downloader API. A room guest requests a track through the room queue endpoint, which creates a queue placeholder and a room-associated download job.
3. The worker resolves a YouTube Music/YouTube candidate using title, primary artist, channel/label and duration scoring. Low-confidence matches are rejected.
4. yt-dlp inspects the selected URL before downloading. Actual title, artist, channel/uploader and duration must match the requested track. The selected URL is persisted on the download-track job for provenance and retry stability.
5. yt-dlp acquires the original audio into temporary storage. FFmpeg normalizes/transcodes and tags the original, including ID3 cover artwork when available.
6. Lyrics and artwork are retrieved through configured providers. LRC and eLRC remain distinct formats.
7. If automatic instrumental separation is enabled, the worker sends the validated original to the Python Audio Engine. Demucs uses the configured two-stem vocals separation; FFmpeg encodes the no-vocals stem to MP3.
8. The instrumental is tagged and validated. A corrupt or missing output fails the job.
9. The validated original is atomically installed in the artist folder before separation so the acquired recording is preserved if Demucs fails. Catalogue registration and media activation wait until the required variants are valid; a separation failure leaves no partial catalogue song or instrumental. Cancellation removes an original installed by that cancelled attempt.
10. The backend activates immutable media versions, persists lyrics and source provenance, then commits the ready state/outbox event.
11. The outbox handler resolves the room's download placeholder into a real song queue item and emits scoped real-time updates.

Yimly separates acquisition and processing into serialized queue stages. Yimsta consolidates these into one BullMQ download queue with worker concurrency 1. The implementation preserves serial ordering across normal downloads, original-audio replacements and instrumental replacements without reproducing the old queue code.

## Replacement lifecycle

### Original-audio replacement

- Validate and acquire the replacement source.
- Always regenerate the instrumental from the new original; the API no longer offers a skip-separation option.
- Validate both variants.
- Stage immutable media versions and activate through the media activation journal.
- Commit the replacement as one guarded operation.
- On failure, roll back activation and preserve the previously active original/instrumental.

### Instrumental replacement

- Use the current active original as the separation input.
- Generate, tag and validate the new instrumental.
- Stage/activate a new instrumental version.
- Preserve the previous active instrumental on failure.

## Yimly behaviour mapped to Yimsta structure

| Behaviour | Yimsta implementation |
|---|---|
| Search metadata and return more than 20 results | Resolve API default limit 50 |
| Do not show YouTube results in search | iTunes catalogue metadata search; YouTube matching is worker-side |
| Artist/channel-aware YouTube matching | resolver candidate scoring, high-confidence threshold and yt-dlp metadata verification |
| Official artist/Topic/label channels | shared official-channel classification used by matching and source verification |
| Sequential download and processing | one BullMQ queue, concurrency 1 |
| Track, replace-audio and replace-instrumental serialization | shared queue with mixed-job FIFO recovery |
| FFmpeg normalization and tagging | worker executor and FFmpeg helpers |
| Demucs two-stem instrumental | Python Audio Engine and Demucs runner |
| LRC/eLRC retrieval and editing | LyricsService, provider adapters, lyrics API and sidecars |
| Song artwork and ID3 APIC | artwork retrieval, MP3 tagging and JPG sidecar |
| Artist artwork refresh | MusicBrainz lookup and optional Fanart.tv provider |
| Original/instrumental replacement | versioned media activation and rollback |
| Job ownership and room guest progress | owner-scoped HTTP job APIs and room-scoped Socket.IO notifications |

## Corrections implemented on the audit branch

1. **Source matching:** reject low-confidence YouTube candidates; accept recognised official artist, Topic and label channels only when the actual source artist matches the requested artist.
2. **Source provenance:** persist the resolved YouTube URL on the download-track record before acquisition. A successful track also records its verified song source.
3. **Downloader executable:** use the configured YTDLP_BIN_PATH in the worker, verify yt-dlp and FFmpeg during image build/health checks, and keep the path consistent between Docker and runtime configuration.
4. **Provider visibility:** expose non-secret readiness flags for Spotify, Musixmatch and Fanart.tv through the health endpoint; wire optional provider variables into API/Worker services.
5. **Result count:** default resolve limit is 50, with a hard maximum of 50.
6. **Normal-download ordering:** preserve the validated original in the artist folder, complete and validate required audio processing before catalogue registration, and do not register a partial song or instrumental when separation fails. Cancellation cleans up files installed by that cancelled attempt.
7. **Replacement parity:** original-audio replacement always regenerates the instrumental; the old optional skip flag is no longer an API choice.
8. **Queue recovery:** re-enqueue queued track and replacement jobs together in original creation order. Re-check database state after queue lookup to prevent cancellation races from resurrecting jobs.
9. **Library path:** mount the preferred host directory data/media at /library-media in API, Worker and Audio Engine. The default visible library root is /library-media/songs.
10. **Catalogue identity:** PostgreSQL identity matching considers recording identity (including ISRC/album/path) so same-title recordings are not incorrectly collapsed.
11. **Job authorization:** non-admin users can list, cancel and clear only their own downloader jobs. Admins retain administrative visibility. Room guest jobs remain associated with their session.
12. **Realtime privacy:** pipeline progress is emitted only to the associated room or the owning user's sockets, never globally.
13. **Legacy container cleanup:** updater uses Compose --remove-orphans to remove the obsolete web container without pruning volumes or deleting media.

## Visible library layout and internal version store

Host path:

~~~text
data/media/songs/<Artist>/
  artist.jpg
  Song Title.mp3
  Song Title - Instrumental.mp3
  Song Title.jpg
  Song Title.lrc
  Song Title.elrc
~~~

Container path: /library-media/songs.

All visible song assets are directly inside the artist folder. There are no per-song folders. Cover artwork is embedded in MP3 ID3 APIC and also stored as a JPG sidecar. PostgreSQL IDs and media-asset records are authoritative; filenames are not identifiers.

The immutable rollback store is separate and remains inside the private Docker volume at /data/media/songs/{songId}/{variant}/v{version}/. It is not the user-facing library folder and is not exposed to the frontend.

The previous ./yimsta-media:/media mount is retained for compatibility. No existing media files are moved or deleted by this change.

## Queue, room and frontend hand-off

- A host can create a download job through the downloader API.
- A room guest can resolve a search result and request it through the room queue API.
- The backend persists the placeholder before dispatching the worker job.
- The worker reports durable status through PostgreSQL/outbox.
- The outbox handler resolves the placeholder after the song is ready.
- Socket.IO room state is authoritative for room/queue updates.
- pipeline:job-updated is scoped to the owning user or associated room.
- Guests cannot issue playback commands. The TV Stage remains the sole authoritative playback clock.

## Verification evidence and remaining live checks

Automated tests have been added/updated for:
- high-confidence source matching and official artist/label channel verification;
- resolved YouTube source persistence;
- normal download failure before catalogue registration;
- existing original/instrumental reuse and corrupt instrumental regeneration;
- failed instrumental activation rollback and file cleanup;
- mixed FIFO queue recovery and cancellation race protection;
- PostgreSQL same-title recording identity;
- downloader job ownership;
- room/user-scoped pipeline progress events;
- replacement always re-separating.

CI passed on the final audited branch head e8a0b032a875ce217f25e18a21dcf0d5b7469a13:
- 33 test files and 194 tests passed.
- Workspace build and type-check passed.
- Python audio-engine tests passed, including real FFmpeg MP3 transcode/verification and Demucs configuration/CUDA fail-closed checks.
- API/Worker images and CUDA audio-engine image built; the audio-engine container smoke test passed.
- PostgreSQL, Redis, API and Caddy deployment smoke test passed; API health and OpenAPI docs responded, and the backend root returned 404.

A green CI run proves the automated suite and deployment checks, not the live third-party provider or local GPU workflow.

Known non-core artwork parity difference: original Yimly supports MusicBrainz candidate disambiguation/manual artist selection and cancellable bulk artist-image refresh. Yimsta currently performs exact-name MusicBrainz matching and exposes per-artist admin refresh; it does not yet expose the same interactive candidate-selection or bulk-refresh workflow. This does not block the audio download/separation/lyrics/replacement pipeline, but should be restored if the new frontend needs that artwork-management workflow.

Still required on the user's local deployment after merge:
1. Resolve a track using the live provider path.
2. Run a complete download using a test recording the user is entitled to process.
3. Confirm yt-dlp source verification, original audio, Demucs output and MP3 validation.
4. Confirm the visible files appear under data/media/songs/<Artist>/ with ID3 artwork and LRC/eLRC sidecars where available.
5. Confirm the database song/asset records and active pointers.
6. Confirm room guest request -> placeholder -> ready song queue hand-off and scoped Socket.IO updates.
7. Exercise original replacement and instrumental replacement, including a forced failure to confirm rollback.
8. Confirm the updater removes only obsolete Compose containers and preserves PostgreSQL, Redis and media volumes.

Do not label the pipeline production-verified until those live checks pass. No direct PostgreSQL access is required from the frontend.


## Legacy downloader settings: parity decisions

Yimly exposed more per-job downloader options than Yimsta. The differences are deliberate where they enforce the approved Yimsta library and queue architecture; they must not be reintroduced as frontend-only switches.

| Yimly option | Yimsta equivalent / decision |
|---|---|
| format (mp3, m4a, flac, wav, opus) | Canonical output is MP3 for both original and instrumental, matching the approved artist-folder layout. Other output formats are not currently supported. |
| quality | audioBitrateKbps (128-320; default 320) controls MP3 output bitrate. |
| embedMetadata | Always enabled; metadata tagging is part of the pipeline. |
| embedArtwork | Always enabled when artwork is available; ID3 APIC plus JPG sidecar. |
| downloadLyrics | autoFetchLyrics setting. |
| lyricsProviders | LyricsProviderSettings.providers controls the ordered provider cascade. |
| folderStructure / playlistFolder | Replaced by the canonical data/media/songs/<Artist>/ layout; no per-playlist or per-song folders. |
| maxConcurrentDownloads / maxConcurrentProcessing | Replaced by one FIFO BullMQ queue with worker concurrency 1 to serialize tracks and replacements. |
| deferStart | Replaced by the room placeholder/outbox sequence: persist the room queue placeholder first, then dispatch. |
| sourceType / sourceId / sourceUrl | Resolved metadata, provider provenance and verified YouTube URL are persisted on backend records. |
| libraryPath | Library root is a PostgreSQL library record; the preferred new root is /library-media/songs. |

The MP3-only output and artist-folder layout are intentional target decisions, not accidental omissions. If lossless or non-MP3 downloads are still required, that needs an explicit product decision before the frontend offers such a setting.


## Library watcher interaction

Yimsta's Worker starts a LibraryWatcher for registered library roots. It uses filesystem notifications plus periodic reconciliation and calls CatalogService.scanLibrary. The download processor writes the original into the visible artist folder before Demucs, matching the original Yimly download-then-processing arrangement. Consequently, the watcher may discover/index that original before the worker finishes separation. The worker's later explicit import must be idempotent, and the room queue placeholder must not become ready until required processing/activation completes.

This means "Demucs failed" and "no original song file exists" are not equivalent. The original audio is retained for recovery/library use; the job and room queue item still report failure if the required processing stage fails. A frontend must use the job/queue status rather than infer readiness merely because a song appears in the catalogue.
