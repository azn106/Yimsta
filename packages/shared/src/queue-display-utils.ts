export interface KaraokeQueueItemLike {
  id: number;
  position?: number;
  status: string;
  songId?: number | null;
  downloadStatus?: string | null;
  songTitle?: string;
  artistName?: string;
  artist?: string;
  userId?: number | null;
  userName?: string | null;
}

export type QueueItemDisplayState =
  | 'playing'
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'failed'
  | 'ready'
  | 'preparing';

export function selectCurrentPlayingSong<T extends KaraokeQueueItemLike>(queue: T[]): T | undefined {
  return queue.find(
    (q) => q.status === 'playing' && q.songId !== null && q.songId !== undefined,
  );
}

export function getUpcomingQueueItems<T extends KaraokeQueueItemLike>(
  queue: T[],
  currentSong: T | undefined,
): T[] {
  return queue.filter((q) => (currentSong ? q.id !== currentSong.id : q.status !== 'playing'));
}

export function getQueueItemDisplayState(item: KaraokeQueueItemLike): QueueItemDisplayState {
  if (item.status === 'playing' && item.songId !== null && item.songId !== undefined) {
    return 'playing';
  }
  if (item.downloadStatus === 'failed') return 'failed';
  if (item.downloadStatus === 'processing') return 'processing';
  if (item.downloadStatus === 'downloading') return 'downloading';
  if (item.downloadStatus === 'queued') return 'queued';
  if (item.downloadStatus === 'ready') {
    return item.songId !== null && item.songId !== undefined ? 'ready' : 'preparing';
  }
  if (!item.downloadStatus && item.songId !== null && item.songId !== undefined) {
    return 'ready';
  }
  return 'preparing';
}

export function hasPreparingQueueItems(queue: KaraokeQueueItemLike[]): boolean {
  return queue.some((item) => {
    const state = getQueueItemDisplayState(item);
    return (
      state === 'queued' ||
      state === 'downloading' ||
      state === 'processing' ||
      state === 'preparing'
    );
  });
}

export function isQueueItemPlayable(item: KaraokeQueueItemLike): boolean {
  if (item.songId === null || item.songId === undefined) return false;
  if (
    item.downloadStatus &&
    ['queued', 'downloading', 'processing', 'failed'].includes(item.downloadStatus)
  ) {
    return false;
  }
  return item.status === 'queued' || item.status === 'playing';
}
