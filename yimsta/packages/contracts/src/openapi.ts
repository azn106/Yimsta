export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  components: {
    securitySchemes: Record<string, unknown>;
  };
  paths: Record<string, unknown>;
}

export function buildYimstaOpenApiDocument(baseUrl = '/api'): OpenApiDocument {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Yimsta Karaoke & Jukebox API',
      version: '1.0.0',
      description: 'Architecture V1.0 OpenAPI contract for Yimsta NestJS API',
    },
    servers: [{ url: baseUrl, description: 'Yimsta API Server' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        guestJwtAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'GuestJWT' },
      },
    },
    paths: {
      '/setup/status': { get: { summary: 'Check initial setup completion', tags: ['Setup'] } },
      '/setup': { post: { summary: 'Complete first-time admin and library setup', tags: ['Setup'] } },
      '/auth/login': { post: { summary: 'Authenticate user and issue JWT/cookie', tags: ['Auth'] } },
      '/auth/logout': { post: { summary: 'Clear session auth cookie', tags: ['Auth'] } },
      '/auth/me': { get: { summary: 'Get authenticated user profile', tags: ['Auth'] } },
      '/users': {
        get: { summary: 'List users (Admin)', tags: ['Users'] },
        post: { summary: 'Create user (Admin)', tags: ['Users'] },
      },
      '/users/{id}': {
        patch: { summary: 'Update user role/password (Admin, last-admin guarded)', tags: ['Users'] },
        delete: { summary: 'Delete user (Admin, last-admin guarded)', tags: ['Users'] },
      },
      '/libraries': {
        get: { summary: 'List media libraries', tags: ['Catalog'] },
        post: { summary: 'Create media library and trigger scan', tags: ['Catalog'] },
      },
      '/songs': { get: { summary: 'Query paginated songs catalog', tags: ['Catalog'] } },
      '/songs/{id}/stream-ticket': {
        post: { summary: 'Mint short-lived scoped ticket for audio streaming', tags: ['Catalog'] },
      },
      '/songs/{id}/audio': {
        get: { summary: 'Stream audio with RFC-7233 Range / 206 support', tags: ['Catalog'] },
        head: { summary: 'Inspect audio stream size and Accept-Ranges headers', tags: ['Catalog'] },
      },
      '/songs/{id}/artwork': { get: { summary: 'Get cached song cover artwork', tags: ['Catalog'] } },
      '/songs/{id}/lyrics': {
        get: { summary: 'Fetch LRC/eLRC lyrics for song', tags: ['Lyrics'] },
        put: { summary: 'Save custom edited lyrics', tags: ['Lyrics'] },
      },
      '/songs/{id}/lyrics/offset': { put: { summary: 'Update LRC or eLRC offset', tags: ['Lyrics'] } },
      '/playlists': {
        get: { summary: 'List user and shared playlists', tags: ['Catalog'] },
        post: { summary: 'Create playlist', tags: ['Catalog'] },
      },
      '/favorites/{songId}': {
        post: { summary: 'Add song favorite', tags: ['Catalog'] },
        delete: { summary: 'Remove song favorite', tags: ['Catalog'] },
      },
      '/karaoke/sessions': {
        get: { summary: 'List active karaoke sessions', tags: ['Rooms'] },
        post: { summary: 'Create hosted karaoke room session', tags: ['Rooms'] },
      },
      '/karaoke/sessions/join': {
        post: { summary: 'Join room and issue short-lived signed guestJwt', tags: ['Rooms'] },
      },
      '/karaoke/sessions/{id}/state': {
        get: { summary: 'Fetch synchronized room state and queue', tags: ['Rooms'] },
      },
      '/karaoke/sessions/{id}/queue': {
        post: { summary: 'Add song or download track to queue (User or bound guestJwt)', tags: ['Rooms'] },
      },
      '/karaoke/sessions/{id}/queue/{itemId}': {
        delete: { summary: 'Remove queue item (Host or owning guestJwt)', tags: ['Rooms'] },
      },
      '/downloader/resolve': { post: { summary: 'Resolve Spotify/YouTube URL or search query', tags: ['Pipeline'] } },
      '/downloader/jobs': {
        get: { summary: 'List download jobs', tags: ['Pipeline'] },
        post: { summary: 'Create background download job', tags: ['Pipeline'] },
      },
      '/health': { get: { summary: 'Check PostgreSQL, Redis, Storage & Audio Engine health', tags: ['Platform'] } },
    },
  };
}
