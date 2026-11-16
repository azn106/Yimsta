export interface LyricWord {
  text: string;
  start: number;
}

export interface WordInterval {
  start: number;
  end: number;
}

export function computeWordIntervals(words: LyricWord[], _nextLineTime?: number): WordInterval[] {
  if (!words || words.length === 0) return [];
  const N = words.length;

  if (N === 1) {
    const singleWord = words[0];
    const len = Math.max(1, singleWord.text.length);
    const duration = Math.max(0.45, Math.min(2.5, 0.35 + len * 0.12));
    return [{ start: singleWord.start, end: singleWord.start + duration }];
  }

  const sanitizedStarts: number[] = new Array(N);
  sanitizedStarts[0] = words[0].start;
  for (let i = 1; i < N; i++) {
    sanitizedStarts[i] = Math.max(sanitizedStarts[i - 1], words[i].start);
  }

  interface Cluster {
    indices: number[];
    startTime: number;
  }
  const clusters: Cluster[] = [];
  let currentCluster: Cluster = { indices: [0], startTime: sanitizedStarts[0] };

  for (let i = 1; i < N; i++) {
    if (sanitizedStarts[i] === currentCluster.startTime) {
      currentCluster.indices.push(i);
    } else {
      clusters.push(currentCluster);
      currentCluster = { indices: [i], startTime: sanitizedStarts[i] };
    }
  }
  clusters.push(currentCluster);

  const lastCluster = clusters[clusters.length - 1];
  const numInLast = lastCluster.indices.length;
  let lastClusterDuration: number;
  const totalCharsInLast = lastCluster.indices.reduce(
    (sum, idx) => sum + Math.max(1, words[idx].text.length),
    0,
  );

  if (clusters.length > 1) {
    const precedingSpan = lastCluster.startTime - clusters[0].startTime;
    const precedingWordCount = N - numInLast;
    const precedingChars = clusters
      .slice(0, clusters.length - 1)
      .reduce(
        (acc, c) =>
          acc + c.indices.reduce((sum, idx) => sum + Math.max(1, words[idx].text.length), 0),
        0,
      );

    if (precedingSpan > 0 && precedingChars > 0 && precedingWordCount > 0) {
      const secPerChar = precedingSpan / precedingChars;
      const avgWordDur = precedingSpan / precedingWordCount;
      const cadenceDuration = totalCharsInLast * secPerChar * 1.25;
      const wordCountDuration = numInLast * avgWordDur * 1.25;
      const blended = 0.6 * cadenceDuration + 0.4 * wordCountDuration;
      lastClusterDuration = Math.max(0.45 * numInLast, Math.min(3.0 * numInLast, blended));
    } else {
      lastClusterDuration = Math.max(
        0.45 * numInLast,
        Math.min(2.5 * numInLast, 0.35 * numInLast + totalCharsInLast * 0.12),
      );
    }
  } else {
    lastClusterDuration = Math.max(
      0.45 * numInLast,
      Math.min(2.5 * numInLast, 0.35 * numInLast + totalCharsInLast * 0.12),
    );
  }

  const intervals: WordInterval[] = new Array(N);

  for (let c = 0; c < clusters.length; c++) {
    const cluster = clusters[c];
    const isLastCluster = c === clusters.length - 1;
    const clusterStart = cluster.startTime;
    const clusterEnd = isLastCluster
      ? clusterStart + lastClusterDuration
      : clusters[c + 1].startTime;
    const clusterSpan = Math.max(0.005 * cluster.indices.length, clusterEnd - clusterStart);

    const totalWeight = cluster.indices.reduce(
      (acc, idx) => acc + Math.max(1, words[idx].text.length),
      0,
    );

    let currStart = clusterStart;
    for (let j = 0; j < cluster.indices.length; j++) {
      const wordIdx = cluster.indices[j];
      const weight = Math.max(1, words[wordIdx].text.length);
      const isLastWordInCluster = j === cluster.indices.length - 1;
      const wordDur = isLastWordInCluster
        ? Math.max(0.002, clusterEnd - currStart)
        : (clusterSpan * weight) / totalWeight;
      const wordEnd = isLastWordInCluster ? clusterEnd : currStart + wordDur;

      intervals[wordIdx] = {
        start: currStart,
        end: wordEnd,
      };
      currStart = wordEnd;
    }
  }

  return intervals;
}

export function calculateWordProgress(
  words: LyricWord[],
  intervals: WordInterval[],
  adjustedTime: number,
  isLineActive?: boolean,
  isLinePast?: boolean,
  isPreview = false,
): number[] {
  if (!words || words.length === 0) return [];

  if (isPreview) {
    return words.map((_, i) => (i === 0 ? 100 : i === 1 ? 65 : 0));
  }

  if (
    isLinePast &&
    (adjustedTime === 0 ||
      intervals.length === 0 ||
      adjustedTime >= intervals[intervals.length - 1].end)
  ) {
    return words.map(() => 100);
  }

  if (
    isLineActive === false &&
    !isLinePast &&
    intervals.length > 0 &&
    adjustedTime < intervals[0].start
  ) {
    return words.map(() => 0);
  }

  const progress = new Array<number>(words.length);

  for (let i = 0; i < words.length; i++) {
    const interval = intervals[i];
    if (!interval) {
      progress[i] = 0;
      continue;
    }
    const { start, end } = interval;
    if (adjustedTime <= start) {
      progress[i] = 0;
    } else if (adjustedTime >= end) {
      progress[i] = 100;
    } else {
      const span = end - start;
      const fraction = span > 0 ? (adjustedTime - start) / span : 1;
      progress[i] = Math.max(0, Math.min(100, fraction * 100));
    }
  }

  let latestStartedIndex = -1;
  for (let i = 0; i < progress.length; i++) {
    if (progress[i] > 0) {
      latestStartedIndex = i;
    }
  }

  if (latestStartedIndex > 0) {
    for (let i = 0; i < latestStartedIndex; i++) {
      progress[i] = 100;
    }
  }

  return progress;
}

export function getLineSingingStartTime(
  line: { time: number; words?: LyricWord[] } | undefined,
): number {
  if (!line) return 0;
  if (line.words && line.words.length > 0 && typeof line.words[0].start === 'number') {
    return line.words[0].start;
  }
  return line.time;
}

export function getLineSingingEndTime(
  line: { time: number; words?: LyricWord[] } | undefined,
): number {
  if (!line) return 0;
  if (line.words && line.words.length > 0) {
    const intervals = computeWordIntervals(line.words);
    if (intervals.length > 0) {
      return intervals[intervals.length - 1].end;
    }
  }
  return line.time + 3.0;
}
