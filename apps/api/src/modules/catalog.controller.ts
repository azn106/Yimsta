import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Head,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  AddPlaylistSongsSchema,
  CreateLibrarySchema,
  SpotifyPlaylistImportSchema,
  CreatePlaylistSchema,
  SongFilterQuerySchema,
  UpdatePlaylistSchema,
} from '@yimsta/contracts';
import { DomainAuthError, resolveSpotifyEntity, searchSpotifyPlaylists } from '@yimsta/domain';
import { extractGuestToken, requireAdmin, requireUser, tryOptionalUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

function getAudioMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.mp4':
    case '.aac':
      return 'audio/mp4';
    case '.flac':
      return 'audio/flac';
    case '.ogg':
    case '.oga':
      return 'audio/ogg';
    case '.opus':
      return 'audio/opus';
    case '.wav':
    case '.wave':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    default:
      return 'application/octet-stream';
  }
}

@Controller('api')
export class CatalogController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Get('libraries')
  async listLibraries(@Req() req: Request) {
    await requireUser(this.ctx, req);
    return { libraries: await this.ctx.catalogRepo.listLibraries() };
  }

  @Post('libraries')
  async createLibrary(@Req() req: Request, @Body() body: unknown) {
    await requireAdmin(this.ctx, req);
    const input = CreateLibrarySchema.parse(body);
    const existing = await this.ctx.catalogRepo.findLibraryByPath(input.path);
    if (existing) {
      throw new BadRequestException('Library path already registered');
    }
    const created = await this.ctx.catalogRepo.createLibrary(input.name, input.path);
    const scanResult = await this.ctx.catalogService.scanLibrary(created.id);
    return { library: created, scan: scanResult };
  }

  @Post('libraries/:id/scan')
  async scanLibrary(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireAdmin(this.ctx, req);
    const lib = await this.ctx.catalogRepo.findLibraryById(id);
    if (!lib) throw new NotFoundException(`Library ${id} not found`);
    if (this.ctx.scanQueue) {
      await this.ctx.scanQueue.add('scan-library', { libraryId: id });
      return { queued: true, libraryId: id };
    }
    const scan = await this.ctx.catalogService.scanLibrary(id);
    return { queued: false, libraryId: id, scan };
  }

  @Delete('libraries/:id')
  async deleteLibrary(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireAdmin(this.ctx, req);
    const deleted = await this.ctx.catalogRepo.deleteLibrary(id);
    if (!deleted) throw new NotFoundException(`Library ${id} not found`);
    return { ok: true };
  }

  @Get('songs')
  async listSongs(@Req() req: Request, @Query() query: Record<string, unknown>) {
    // Allow authenticated users OR valid guest tokens to browse the karaoke song catalog
    const user = await tryOptionalUser(this.ctx, req);
    if (!user) {
      const guestJwt = extractGuestToken(req);
      if (!guestJwt) {
        await requireUser(this.ctx, req);
      } else {
        const claims = this.ctx.authService.verifyGuestToken(guestJwt);
        await this.ctx.sessionCoordinator.assertValidGuestController(
          claims.sessionId,
          claims.controllerId,
          claims.jti,
        );
      }
    }
    const parsed = SongFilterQuerySchema.parse(query);
    return this.ctx.catalogService.querySongs(parsed, user?.sub);
  }

  @Get('songs/:id')
  async getSong(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireUser(this.ctx, req);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);
    return { song: await this.ctx.catalogService.toSongDto(song) };
  }

  @Post('songs/:id/stream-ticket')
  @HttpCode(200)
  async issueStreamTicket(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
  ) {
    let actor:
      | { actorKind: 'user'; sub: number; userSessionJti: string }
      | {
          actorKind: 'guest';
          sub: string;
          sessionId: string;
          controllerId: string;
          guestTokenJti: string;
        };

    const user = await tryOptionalUser(this.ctx, req);
    if (user) {
      actor = { actorKind: 'user', sub: user.sub, userSessionJti: user.jti };
    } else {
      const guestJwt = extractGuestToken(req);
      if (!guestJwt) {
        await requireUser(this.ctx, req);
        throw new DomainAuthError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const claims = this.ctx.authService.verifyGuestToken(guestJwt);
      await this.ctx.sessionCoordinator.assertValidGuestController(
        claims.sessionId,
        claims.controllerId,
        claims.jti,
      );
      actor = {
        actorKind: 'guest',
        sub: claims.controllerId,
        sessionId: claims.sessionId,
        controllerId: claims.controllerId,
        guestTokenJti: claims.jti,
      };
    }

    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) {
      throw new NotFoundException(`Song ${id} not found`);
    }

    const { ticket, expiresAt } = this.ctx.authService.issueMediaTicket({
      songId: id,
      ...actor,
    });
    return {
      ticket,
      expiresAt,
      songId: id,
    };
  }

  @Head('songs/:id/audio')
  async headAudio(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Query('variant') variant?: string,
  ) {
    await this.streamSongAudio(req, res, id, variant, true);
  }

  @Get('songs/:id/audio')
  async getAudio(
    @Req() req: Request,
    @Res() res: Response,
    @Param('id', ParseIntPipe) id: number,
    @Query('variant') variant?: string,
  ) {
    await this.streamSongAudio(req, res, id, variant, false);
  }

  private async streamSongAudio(
    req: Request,
    res: Response,
    songId: number,
    variantQuery: string | undefined,
    headOnly: boolean,
  ): Promise<void> {
    if (typeof req.query?.token === 'string' || typeof req.query?.guestToken === 'string') {
      throw new DomainAuthError(
        401,
        'QUERY_TOKEN_DISALLOWED',
        'Query-string account or guest tokens are disallowed; use ?ticket= from POST /api/songs/:id/stream-ticket or Authorization headers',
      );
    }

    const ticket = typeof req.query?.ticket === 'string' ? req.query.ticket.trim() : '';
    if (ticket) {
      const claims = this.ctx.authService.verifyMediaTicket(ticket, songId);
      if (claims.actorKind === 'guest' && claims.sessionId && claims.controllerId) {
        await this.ctx.sessionCoordinator.assertValidGuestController(
          claims.sessionId,
          claims.controllerId,
          claims.guestTokenJti,
        );
      } else if (claims.actorKind === 'user') {
        if (claims.userSessionJti) {
          await this.ctx.authService.assertActiveUserSession(
            Number(claims.sub),
            claims.userSessionJti,
          );
        } else {
          const userRec = await this.ctx.usersRepo.findById(Number(claims.sub));
          if (!userRec) {
            throw new DomainAuthError(401, 'USER_NOT_FOUND', 'User account no longer exists');
          }
        }
      }
    } else {
      const user = await tryOptionalUser(this.ctx, req);
      if (!user) {
        const guestJwt = extractGuestToken(req);
        if (!guestJwt) {
          await requireUser(this.ctx, req);
        } else {
          const claims = this.ctx.authService.verifyGuestToken(guestJwt);
          await this.ctx.sessionCoordinator.assertValidGuestController(
            claims.sessionId,
            claims.controllerId,
            claims.jti,
          );
        }
      }
    }

    const song = await this.ctx.catalogRepo.findSongById(songId);
    if (!song) {
      res.status(404).json({ error: `Song ${songId} not found`, code: 'SONG_NOT_FOUND' });
      return;
    }

    const requestedVariant: 'original' | 'instrumental' =
      variantQuery === 'instrumental' ? 'instrumental' : 'original';

    let filePath = this.ctx.mediaStorage.resolveActivePath(song.id, requestedVariant);
    if (!filePath) {
      filePath =
        requestedVariant === 'instrumental'
          ? song.instrumentalAudioPath || song.mainAudioPath
          : song.mainAudioPath || song.instrumentalAudioPath;
    }

    if (!filePath || !fsSync.existsSync(filePath)) {
      res.status(404).json({ error: 'Audio file missing from disk', code: 'AUDIO_MISSING' });
      return;
    }

    const stat = await fs.stat(filePath);
    const totalSize = stat.size;
    const mimeType = getAudioMimeType(filePath);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const rangeHeader = req.headers.range;
    if (!rangeHeader) {
      res.setHeader('Content-Length', String(totalSize));
      res.status(200);
      if (headOnly) {
        res.end();
        return;
      }
      fsSync.createReadStream(filePath).pipe(res);
      return;
    }

    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (!match) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;

    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
      end >= totalSize ||
      start > end
    ) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', String(chunkSize));

    if (headOnly) {
      res.end();
      return;
    }

    fsSync.createReadStream(filePath, { start, end }).pipe(res);
  }

  @Get('songs/:id/artwork')
  async getArtwork(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song || !song.artworkPath) {
      res.status(404).json({ error: 'Artwork not found', code: 'ARTWORK_NOT_FOUND' });
      return;
    }
    const resolved = await this.ctx.catalogService.resolveArtworkFile(song.artworkPath);
    if (!resolved) {
      res.status(404).json({ error: 'Artwork file missing', code: 'ARTWORK_MISSING' });
      return;
    }
    res.sendFile(resolved);
  }

  @Get('artists/:id/artwork')
  async getArtistArtwork(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const artist = (await this.ctx.catalogRepo.listArtists()).find((entry) => entry.id === id);
    if (!artist) {
      res.status(404).json({ error: 'Artist not found', code: 'ARTIST_NOT_FOUND' });
      return;
    }
    const resolved = await this.ctx.catalogService.resolveArtistArtworkFile(artist);
    if (!resolved) {
      res.status(404).json({ error: 'Artist artwork not found', code: 'ARTIST_ARTWORK_NOT_FOUND' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolved);
  }

  @Get('artists')
  async listArtists(@Req() req: Request) {
    await requireUser(this.ctx, req);
    return { artists: await this.ctx.catalogRepo.listArtists() };
  }

  @Get('albums')
  async listAlbums(@Req() req: Request) {
    await requireUser(this.ctx, req);
    return { albums: await this.ctx.catalogRepo.listAlbums() };
  }

  @Post('spotify/playlists/import')
  async importSpotifyPlaylist(@Req() req: Request, @Body() body: unknown) {
    const user = await requireUser(this.ctx, req);
    const input = SpotifyPlaylistImportSchema.parse(body);
    const rate = this.ctx.rateLimiter.consume(`spotify-playlist-import:${req.ip ?? 'local'}`);
    if (!rate.allowed) throw new BadRequestException('Spotify playlist import rate limit exceeded');

    let entity;
    try {
      entity = await resolveSpotifyEntity(input.url);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Spotify playlist could not be resolved');
    }
    if (entity.type !== 'playlist' || !entity.id) {
      throw new BadRequestException('The supplied Spotify URL must identify a playlist');
    }
    if (entity.tracks.length === 0) {
      throw new BadRequestException('The Spotify playlist contains no retrievable tracks');
    }
    if (entity.tracks.length > 100) {
      throw new BadRequestException('This import currently supports up to 100 retrievable tracks per playlist');
    }

    const ownedPlaylists = await this.ctx.catalogRepo.listPlaylistsForUser(user.sub);
    const existingPlaylist = ownedPlaylists.find(
      (entry) => entry.sourceType === 'spotify' && entry.sourceId === entity.id,
    );
    let playlist: Awaited<ReturnType<YimstaContext['catalogRepo']['createPlaylist']>>;
    if (existingPlaylist) {
      playlist = existingPlaylist;
      const priorImports = this.ctx.pipelineRepo.listDownloadJobsForUser
        ? (await this.ctx.pipelineRepo.listDownloadJobsForUser(user.sub)).filter((entry) => entry.job.playlistId === playlist.id)
        : [];
      if (priorImports.length > 0) {
        return { playlist, jobs: priorImports, reusedExistingImport: true };
      }
    } else {
      playlist = await this.ctx.catalogRepo.createPlaylist(
        user.sub,
        entity.title,
        `Imported from Spotify by ${entity.artist ?? 'unknown owner'}`,
        {
          isPublic: false,
          coverPath: entity.artworkUrl ?? null,
          sourceType: 'spotify',
          sourceId: entity.id,
        },
      );
    }

    const allSongs = await this.ctx.catalogRepo.listSongs();
    const artists = await this.ctx.catalogRepo.listArtists();
    const artistNames = new Map(artists.map((artist) => [artist.id, artist.name]));
    const normalize = (value: string) =>
      value.normalize('NFKC').toLocaleLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();

    const reused: Array<{ songId: number; position: number }> = [];
    const pendingTracks = entity.tracks.flatMap((track, position) => {
      const expectedArtists = new Set((track.artists?.length ? track.artists : [track.artist]).map(normalize));
      const candidate = allSongs.find((song) => {
        if (!song.mainAudioPath) return false;
        if (track.isrc && song.isrc && track.isrc === song.isrc) return true;
        if (normalize(song.title) !== normalize(track.title)) return false;
        if (!expectedArtists.has(normalize(artistNames.get(song.artistId) ?? ''))) return false;
        return !track.duration || !song.duration || Math.abs(song.duration - track.duration) <= 8;
      });
      if (candidate) {
        reused.push({ songId: candidate.id, position });
        return [];
      }
      return [{
        title: track.title,
        artist: track.artist || 'Unknown Artist',
        artists: track.artists,
        album: track.album,
        duration: track.duration ?? 0,
        trackNumber: track.trackNumber,
        totalTracks: track.totalTracks,
        discNumber: track.discNumber,
        releaseYear: track.releaseYear,
        releaseDate: track.releaseDate,
        isrc: track.isrc,
        spotifyId: track.spotifyId,
        provenance: 'spotify',
        spotifyUrl: track.spotifyId ? `https://open.spotify.com/track/${track.spotifyId}` : undefined,
        artworkUrl: track.artworkUrl,
        position,
      }];
    });

    if (reused.length > 0) {
      await this.ctx.catalogRepo.addSongsToPlaylist(
        playlist.id,
        user.sub,
        reused.map((entry) => entry.songId),
        reused.map((entry) => entry.position),
      );
    }

    if (pendingTracks.length === 0) {
      return { playlist, job: null, tracks: [], reusedSongIds: reused.map((entry) => entry.songId) };
    }

    try {
      const libraries = await this.ctx.catalogRepo.listLibraries();
      const result = await this.ctx.pipelineService.createDownloadJob({
        userId: user.sub,
        defaultLibraryId: libraries[0]?.id ?? 1,
        request: {
          urlOrQuery: input.url,
          playlistId: playlist.id,
          playlistName: entity.title,
          tracks: pendingTracks,
        },
      });
      return {
        playlist,
        job: result.job,
        tracks: result.tracks,
        reusedSongIds: reused.map((entry) => entry.songId),
      };
    } catch (error) {
      if (reused.length === 0 && !existingPlaylist) {
        await this.ctx.catalogRepo.deletePlaylist(playlist.id, user.sub);
      }
      throw error;
    }
  }

  @Get('spotify/playlists/search')
  async searchPublicSpotifyPlaylists(
    @Req() req: Request,
    @Query('query') query = '',
    @Query('limit') limit = '10',
  ) {
    await requireUser(this.ctx, req);
    const term = query.trim();
    if (term.length < 2 || term.length > 120) {
      throw new BadRequestException('Spotify playlist search query must be 2–120 characters');
    }
    const parsedLimit = Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 20) {
      throw new BadRequestException('Spotify playlist search limit must be between 1 and 20');
    }
    const rate = this.ctx.rateLimiter.consume(`spotify-playlist-search:${req.ip ?? 'local'}`);
    if (!rate.allowed) {
      throw new BadRequestException('Spotify playlist search rate limit exceeded');
    }
    return { playlists: await searchSpotifyPlaylists(term, parsedLimit) };
  }

  @Get('playlists')
  async listPlaylists(@Req() req: Request) {
    const user = await requireUser(this.ctx, req);
    return { playlists: await this.ctx.catalogRepo.listPlaylistsForUser(user.sub) };
  }

  @Post('playlists')
  async createPlaylist(@Req() req: Request, @Body() body: unknown) {
    const user = await requireUser(this.ctx, req);
    const input = CreatePlaylistSchema.parse(body);
    return {
      playlist: await this.ctx.catalogRepo.createPlaylist(user.sub, input.name, input.description, { isPublic: input.isPublic }),
    };
  }

  @Get('playlists/:id')
  async getPlaylist(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const user = await requireUser(this.ctx, req);
    const found = await this.ctx.catalogRepo.getPlaylistWithSongs(id, user.sub);
    if (!found) throw new NotFoundException(`Playlist ${id} not found`);
    const songs = await Promise.all(
      found.songIds.map(async (sid) => {
        const s = await this.ctx.catalogRepo.findSongById(sid);
        return s ? this.ctx.catalogService.toSongDto(s) : null;
      }),
    );
    const importJobs = this.ctx.pipelineRepo.listDownloadJobsForUser
      ? (await this.ctx.pipelineRepo.listDownloadJobsForUser(user.sub))
          .filter((entry) => entry.job.playlistId === id)
          .map((entry) => ({ job: entry.job, tracks: entry.tracks }))
      : [];
    return {
      playlist: found.playlist,
      songIds: found.songIds,
      songs: songs.filter(Boolean),
      imports: importJobs,
      sharedUserIds: found.sharedUserIds,
    };
  }

  @Patch('playlists/:id')
  async updatePlaylist(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    const user = await requireUser(this.ctx, req);
    const input = UpdatePlaylistSchema.parse(body);
    const updated = await this.ctx.catalogRepo.updatePlaylist(id, user.sub, input);
    if (!updated) throw new NotFoundException(`Playlist ${id} not found or access denied`);
    return { playlist: updated };
  }

  @Delete('playlists/:id')
  async deletePlaylist(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const user = await requireUser(this.ctx, req);
    const deleted = await this.ctx.catalogRepo.deletePlaylist(id, user.sub);
    if (!deleted) throw new NotFoundException(`Playlist ${id} not found or access denied`);
    return { ok: true };
  }

  @Post('playlists/:id/songs')
  async addPlaylistSongs(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    const user = await requireUser(this.ctx, req);
    const input = AddPlaylistSongsSchema.parse(body);
    await this.ctx.catalogRepo.addSongsToPlaylist(id, user.sub, input.songIds);
    return { ok: true };
  }

  @Delete('playlists/:id/songs/:songId')
  async removePlaylistSong(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Param('songId', ParseIntPipe) songId: number,
  ) {
    const user = await requireUser(this.ctx, req);
    await this.ctx.catalogRepo.removeSongFromPlaylist(id, user.sub, songId);
    return { ok: true };
  }

  @Post('playlists/:id/share')
  async sharePlaylist() {
    throw new BadRequestException('Playlist sharing is not supported; playlists are private or public and only the owner can edit');
  }

  @Get('favorites')
  async listFavorites(@Req() req: Request) {
    const user = await requireUser(this.ctx, req);
    return { songIds: await this.ctx.catalogRepo.listFavoriteSongIds(user.sub) };
  }

  @Post('favorites/:songId')
  async addFavorite(@Req() req: Request, @Param('songId', ParseIntPipe) songId: number) {
    const user = await requireUser(this.ctx, req);
    await this.ctx.catalogRepo.addFavorite(user.sub, songId);
    return { ok: true };
  }

  @Delete('favorites/:songId')
  async removeFavorite(@Req() req: Request, @Param('songId', ParseIntPipe) songId: number) {
    const user = await requireUser(this.ctx, req);
    await this.ctx.catalogRepo.removeFavorite(user.sub, songId);
    return { ok: true };
  }
}
