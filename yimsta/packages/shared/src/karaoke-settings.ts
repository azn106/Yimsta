export type BackgroundMusicAudioMode = 'instrumental' | 'original';

export interface BackgroundMusicSettings {
  enabled: boolean;
  volume: number;
  playlistId: string | null;
  audioMode: BackgroundMusicAudioMode;
  crossfadeEnabled: boolean;
  crossfadeDuration: number;
}

export const DEFAULT_BACKGROUND_MUSIC_SETTINGS: BackgroundMusicSettings = {
  enabled: true,
  volume: 25,
  playlistId: null,
  audioMode: 'original',
  crossfadeEnabled: false,
  crossfadeDuration: 5,
};

export function resolveBackgroundMusicSettings(raw?: unknown): BackgroundMusicSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_BACKGROUND_MUSIC_SETTINGS };
  }
  const obj = raw as Record<string, any>;

  const enabled =
    typeof obj.enabled === 'boolean'
      ? obj.enabled
      : obj.enabled === 'true' || obj.enabled === 1 || obj.enabled === '1'
        ? true
        : obj.enabled === 'false' || obj.enabled === 0 || obj.enabled === '0'
          ? false
          : DEFAULT_BACKGROUND_MUSIC_SETTINGS.enabled;

  let volume = DEFAULT_BACKGROUND_MUSIC_SETTINGS.volume;
  if (typeof obj.volume === 'number' && !Number.isNaN(obj.volume)) {
    volume = Math.max(0, Math.min(100, Math.round(obj.volume)));
  } else if (typeof obj.volume === 'string' && obj.volume.trim() !== '') {
    const parsed = parseInt(obj.volume, 10);
    if (!Number.isNaN(parsed)) {
      volume = Math.max(0, Math.min(100, parsed));
    }
  }

  let playlistId: string | null = null;
  if (obj.playlistId !== undefined && obj.playlistId !== null) {
    const trimmed = String(obj.playlistId).trim();
    if (trimmed !== '' && trimmed !== 'null' && trimmed !== 'undefined' && trimmed !== 'all') {
      playlistId = trimmed;
    }
  }

  let audioMode: BackgroundMusicAudioMode = DEFAULT_BACKGROUND_MUSIC_SETTINGS.audioMode;
  if (obj.audioMode === 'instrumental' || obj.audio === 'instrumental' || obj.mode === 'instrumental') {
    audioMode = 'instrumental';
  } else {
    audioMode = 'original';
  }

  const crossfadeEnabled =
    typeof obj.crossfadeEnabled === 'boolean'
      ? obj.crossfadeEnabled
      : DEFAULT_BACKGROUND_MUSIC_SETTINGS.crossfadeEnabled;

  let crossfadeDuration = DEFAULT_BACKGROUND_MUSIC_SETTINGS.crossfadeDuration;
  if (typeof obj.crossfadeDuration === 'number' && !Number.isNaN(obj.crossfadeDuration)) {
    crossfadeDuration = Math.max(2, Math.min(12, Math.round(obj.crossfadeDuration)));
  }

  return {
    enabled,
    volume,
    playlistId,
    audioMode,
    crossfadeEnabled,
    crossfadeDuration,
  };
}

export type AudioMode = 'instrumental' | 'original';
export type LyricsMode = 'elrc' | 'lrc';

export interface KaraokeDefaultsSettings {
  audioMode: AudioMode;
  lyricsMode: LyricsMode;
}

export const DEFAULT_KARAOKE_DEFAULTS_SETTINGS: KaraokeDefaultsSettings = {
  audioMode: 'instrumental',
  lyricsMode: 'elrc',
};

export function resolveKaraokeDefaultsSettings(raw?: unknown): KaraokeDefaultsSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_KARAOKE_DEFAULTS_SETTINGS };
  }
  const obj = raw as Record<string, any>;
  const audioMode: AudioMode =
    obj.audioMode === 'original' || obj.audioMode === 'instrumental'
      ? obj.audioMode
      : obj.audio === 'original' || obj.audio === 'instrumental'
        ? obj.audio
        : obj.variant === 'original' || obj.variant === 'instrumental'
          ? obj.variant
          : DEFAULT_KARAOKE_DEFAULTS_SETTINGS.audioMode;

  const lyricsMode: LyricsMode =
    obj.lyricsMode === 'lrc' || obj.lyricsMode === 'elrc'
      ? obj.lyricsMode
      : obj.lyrics === 'lrc' || obj.lyrics === 'elrc'
        ? obj.lyrics
        : obj.lyricsFormat === 'lrc' || obj.lyricsFormat === 'elrc'
          ? obj.lyricsFormat
          : DEFAULT_KARAOKE_DEFAULTS_SETTINGS.lyricsMode;

  return { audioMode, lyricsMode };
}
