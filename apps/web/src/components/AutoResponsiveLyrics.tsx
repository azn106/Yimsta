import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Bug, Tv } from 'lucide-react';
import {
  calculateWordProgress,
  computeWordIntervals,
  type LyricLine,
  type LyricsAppearanceSettings,
} from '@yimsta/shared';

interface AutoResponsiveLyricsProps {
  lyrics: LyricLine[];
  focusIndex: number;
  lyricsSettings: LyricsAppearanceSettings;
  isHighlighted: boolean;
  sectionsCount?: number;
  applyTextCase: (text: string, textCase?: string) => string;
  getFontFamilyStyle: (fontId?: string, customFontName?: string | null) => string;
  getAlignmentClass: (alignment?: string) => string;
  isPreview?: boolean;
  currentTime?: number;
  lyricOffset?: number;
  showDebugHUD?: boolean;
  lyricsFormat?: 'elrc' | 'lrc';
}

export const AutoResponsiveLyrics: React.FC<AutoResponsiveLyricsProps> = ({
  lyrics,
  focusIndex,
  lyricsSettings,
  sectionsCount = 2,
  applyTextCase,
  getFontFamilyStyle,
  getAlignmentClass,
  isPreview = false,
  currentTime = 0,
  lyricOffset = 0,
  showDebugHUD,
  lyricsFormat,
}) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef<number>(1);
  const [scale, setScale] = useState<number>(1);
  const [effectiveGap, setEffectiveGap] = useState<number>(12);
  const [showDebug, setShowDebug] = useState<boolean>(() => Boolean(showDebugHUD));
  const [diag, setDiag] = useState({ width: 0, height: 0, scale: 1 });

  const sectionCount = Math.max(1, Math.min(5, Math.round(sectionsCount || 2)));
  const safeFocusIndex = Math.max(0, Math.min(Math.max(0, lyrics.length - 1), focusIndex));
  const adjustedTime = currentTime + lyricOffset / 1000;
  const displayLeadInSec =
    lyricsFormat === 'elrc' ? Math.max(0, (lyricsSettings.elrcDisplayLeadInMs ?? 1500) / 1000) : 1.5;
  const entranceFadeSec = Math.max(0.1, displayLeadInSec - 0.5);

  const getLyricStartTime = (lyric?: LyricLine) => {
    if (!lyric) return Infinity;
    return lyricsFormat === 'elrc' && lyric.words?.length && typeof lyric.words[0].start === 'number'
      ? lyric.words[0].start
      : lyric.time;
  };

  const displayFocusIndex = !isPreview
    ? lyrics.reduce(
        (latestIndex, lyric, index) =>
          adjustedTime >= getLyricStartTime(lyric) - displayLeadInSec ? index : latestIndex,
        -1,
      )
    : safeFocusIndex;

  const baseFontSizeInit = lyricsSettings.highlighted.size || 48;
  const lineSpacingInit = lyricsSettings.highlighted.lineSpacing || 1.2;
  const singleLineHeightInit = baseFontSizeInit * lineSpacingInit;
  const initialProjectedHeight =
    sectionCount * (singleLineHeightInit * 3) +
    Math.max(0, sectionCount - 1) * Math.max(4, Math.round(baseFontSizeInit * 0.2));

  const [projectedHeight, setProjectedHeight] = useState(initialProjectedHeight);

  const recalculateLayout = useCallback(() => {
    if (!stageRef.current || !groupRef.current) return;
    requestAnimationFrame(() => {
      if (!stageRef.current || !groupRef.current) return;
      const stageRect = stageRef.current.getBoundingClientRect();
      const stageWidth = stageRect.width;
      const stageHeight = stageRect.height;
      if (stageWidth <= 0 || stageHeight <= 0) return;

      const buffer = isPreview ? 12 : 24;
      const paddingY = isPreview ? 8 : Math.max(12, Math.round(stageHeight * 0.04));
      const paddingX = isPreview ? 10 : Math.max(16, Math.round(stageWidth * 0.04));
      const safeHeight = Math.max(50, stageHeight - (paddingY * 2 + buffer));
      const safeWidth = Math.max(100, stageWidth - paddingX * 2);
      const appliedScale = scaleRef.current > 0 ? scaleRef.current : 1;

      const rows = Array.from(groupRef.current.querySelectorAll('.lyric-line-row')) as HTMLElement[];
      let maxWidth = 0;
      for (const node of rows) {
        const rect = node.getBoundingClientRect();
        maxWidth = Math.max(maxWidth, Math.max(node.offsetWidth, rect.width / appliedScale));
      }

      const baseFontSize = lyricsSettings.highlighted.size || 48;
      const lineSpacing = lyricsSettings.highlighted.lineSpacing || 1.2;
      const rowsPerLyric = stageWidth >= stageHeight ? 2 : 3;
      const gap = Math.max(4, Math.round(baseFontSize * 0.2));
      const nextProjected =
        sectionCount * (baseFontSize * lineSpacing * rowsPerLyric) +
        Math.max(0, sectionCount - 1) * gap;

      let nextScale = 1;
      const scaleY = safeHeight / (nextProjected || safeHeight);
      const scaleX = safeWidth / (maxWidth || safeWidth);
      if (scaleY < 1 || scaleX < 1) {
        nextScale = Math.max(0.15, Math.floor(Math.min(scaleY, scaleX) * 100) / 100);
      }

      scaleRef.current = nextScale;
      setScale(nextScale);
      setEffectiveGap(gap);
      setProjectedHeight(nextProjected);
      setDiag({ width: Math.round(stageWidth), height: Math.round(stageHeight), scale: nextScale });
    });
  }, [lyricsSettings.highlighted.size, lyricsSettings.highlighted.lineSpacing, sectionCount, isPreview]);

  useLayoutEffect(() => {
    recalculateLayout();
  }, [recalculateLayout]);

  useEffect(() => {
    const onResize = () => recalculateLayout();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, [recalculateLayout]);

  const renderLine = (line: LyricLine, lineIndex: number, sectionIndex: number) => {
    const textAlignment = lyricsSettings.alignment || 'center';
    const rowJustify =
      textAlignment === 'left'
        ? 'justify-start'
        : textAlignment === 'right'
          ? 'justify-end'
          : 'justify-center';

    const highColor = lyricsSettings.highlighted.color || '#F472B6';
    const lowColor = lyricsSettings.unhighlighted.color || '#d4d4d8';
    const highOpacity = lyricsSettings.highlighted.opacity ?? 1;
    const lowOpacity = lyricsSettings.unhighlighted.opacity ?? 0.8;
    const displayStyle = lyricsSettings.highlighted;

    const isElrcMode = lyricsFormat
      ? lyricsFormat === 'elrc'
      : Boolean(line.words && line.words.length > 0);
    const wordIntervals = isElrcMode && line.words?.length ? computeWordIntervals(line.words) : [];

    const firstInterval = wordIntervals[0];
    const lastInterval = wordIntervals[wordIntervals.length - 1];
    const lineSingingStart = firstInterval ? firstInterval.start : line.time;
    const lineSingingEnd = lastInterval ? lastInterval.end : line.time;
    const nextLrcTime = lyrics[lineIndex + 1]?.time ?? Infinity;

    const isLinePast =
      wordIntervals.length > 0 ? adjustedTime >= lineSingingEnd : adjustedTime >= nextLrcTime;
    const isLineActive =
      wordIntervals.length > 0
        ? adjustedTime >= lineSingingStart && adjustedTime < lineSingingEnd
        : adjustedTime >= line.time && adjustedTime < nextLrcTime;

    const wordProgress = line.words?.length
      ? calculateWordProgress(line.words, wordIntervals, adjustedTime, isLineActive, isLinePast, isPreview)
      : [];

    const nextLineStartTime = getLyricStartTime(lyrics[lineIndex + 1]);
    const replacementStartTime = getLyricStartTime(lyrics[lineIndex + sectionCount]);
    const fadeDurationSec = Math.max(0.3, (lyricsSettings.elrcFadeDurationMs ?? 1500) / 1000);
    const fadeOverlapSec = Math.max(0, (lyricsSettings.elrcFadeOverlapMs ?? 300) / 1000);
    const fadeEndTime = Math.max(lineSingingEnd, replacementStartTime - displayLeadInSec);
    // Keep the configured fade duration while allowing the incoming line to
    // overlap the outgoing line by the requested amount.
    const fadeStartTime = Math.max(nextLineStartTime - fadeOverlapSec, fadeEndTime - fadeDurationSec);
    const fadeProgress = Number.isFinite(fadeEndTime)
      ? Math.max(0, Math.min(1, (adjustedTime - fadeStartTime) / Math.max(0.001, fadeEndTime - fadeStartTime)))
      : 0;
    const lineOpacity = highOpacity * (1 - fadeProgress);
    const activeCase = lyricsSettings.highlighted.textCase || lyricsSettings.unhighlighted.textCase;

    const wordNodes =
      isElrcMode && line.words?.length
        ? line.words.map((word, wIdx) => {
            const pct = wordProgress[wIdx] ?? 0;
            const txt = applyTextCase(word.text, activeCase);
            return (
              <span key={`w-${wIdx}-${word.text}`} className="relative inline-block select-none whitespace-nowrap">
                <span className="inline-block" style={{ color: lowColor, opacity: lowOpacity, textShadow: 'none' }}>
                  {txt}
                </span>
                {pct > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 pointer-events-none select-none inline-block overflow-hidden whitespace-nowrap"
                    style={{
                      color: highColor,
                      opacity: highOpacity,
                      textShadow: `0 0 25px ${highColor}80`,
                      clipPath: pct >= 100 ? 'none' : `inset(0 ${(100 - pct).toFixed(2)}% 0 0)`,
                      WebkitClipPath: pct >= 100 ? 'none' : `inset(0 ${(100 - pct).toFixed(2)}% 0 0)`,
                    }}
                  >
                    {txt}
                  </span>
                )}
              </span>
            );
          })
        : null;

    const isLineActiveOrPast = isLineActive || isLinePast;
    const standardColor = isLineActiveOrPast ? highColor : lowColor;
    const standardOpacity = isLineActiveOrPast ? highOpacity : lowOpacity;
    const standardGlow = isLineActiveOrPast ? `0 0 25px ${highColor}80` : 'none';

    const vertAlign = lyricsSettings.verticalAlignment || 'center';
    const rowAlign = vertAlign === 'top' ? 'items-start' : vertAlign === 'bottom' ? 'items-end' : 'items-center';

    return (
      <div
        className={`lyric-line-row relative flex ${rowAlign} ${rowJustify} w-full h-full min-h-0 overflow-hidden py-1 px-2`}
        key={`row-${sectionIndex}`}
      >
        <AnimatePresence mode="popLayout">
          <motion.p
            key={`section-${sectionIndex}-${lineIndex}-${line.time}-${line.text}`}
            initial={{ opacity: 0 }}
            animate={{
              opacity: lineOpacity,
              transition: { duration: adjustedTime >= fadeStartTime ? 0 : entranceFadeSec, ease: 'linear' },
            }}
            exit={{ opacity: 0, transition: { duration: 0 } }}
            style={{
              fontFamily: getFontFamilyStyle(displayStyle.font, lyricsSettings.customFontName),
              fontSize: `${displayStyle.size}px`,
              fontWeight: displayStyle.weight,
              color: wordNodes ? highColor : standardColor,
              letterSpacing: `${displayStyle.letterSpacing}px`,
              lineHeight: displayStyle.lineSpacing,
              textAlign: textAlignment,
              WebkitTextStroke: '1.35px rgba(0, 0, 0, 0.92)',
              paintOrder: 'stroke fill',
            }}
            className={`w-full whitespace-normal break-words leading-tight ${getAlignmentClass(textAlignment)}`}
          >
            {wordNodes ? (
              <span className={`flex flex-wrap items-center ${rowJustify} gap-x-[0.3em] gap-y-1 w-full`}>
                {wordNodes}
              </span>
            ) : (
              <span style={{ opacity: standardOpacity, textShadow: standardGlow }}>
                {applyTextCase(line.text || '♪ ♪ ♪', activeCase)}
              </span>
            )}
          </motion.p>
        </AnimatePresence>
      </div>
    );
  };

  return (
    <div
      ref={stageRef}
      className="w-full flex-1 h-full min-h-0 flex flex-col justify-center items-center overflow-hidden relative select-none"
    >
      {showDebugHUD && (
        <>
          <button
            type="button"
            onClick={() => setShowDebug((v) => !v)}
            className="absolute bottom-2 right-2 z-50 text-[10px] font-mono bg-black/70 text-zinc-300 border border-white/20 px-2 py-1 rounded-md flex items-center gap-1"
          >
            <Bug className="w-3 h-3 text-[#F472B6]" />
            <span>TV DEBUG</span>
          </button>
          {showDebug && (
            <div className="absolute top-2 right-2 z-50 bg-black/90 border border-[#F472B6]/40 text-emerald-400 font-mono text-[11px] p-3 rounded-xl">
              <div className="text-white font-bold flex items-center gap-1 mb-1">
                <Tv className="w-3.5 h-3.5 text-[#F472B6]" />
                <span>
                  {diag.width}x{diag.height} (scale {diag.scale})
                </span>
              </div>
            </div>
          )}
        </>
      )}

      <div
        ref={groupRef}
        className="w-full max-w-5xl mx-auto flex flex-col justify-center items-center text-center overflow-visible"
        style={{
          gap: `${effectiveGap}px`,
          transform: scale < 1 ? `scale(${scale})` : 'none',
          transformOrigin: 'center center',
          height: projectedHeight > 0 ? `${projectedHeight}px` : 'auto',
        }}
      >
        {Array.from({ length: sectionCount }, (_, sectionIndex) => {
          const firstLine = lyrics[sectionIndex];
          const firstReady = isPreview || adjustedTime >= getLyricStartTime(firstLine) - displayLeadInSec;
          const scheduledIndex =
            displayFocusIndex >= sectionIndex
              ? displayFocusIndex - ((displayFocusIndex - sectionIndex) % sectionCount)
              : sectionIndex;
          let currIndex = firstReady ? sectionIndex : -1;

          for (let nextIdx = sectionIndex + sectionCount; nextIdx <= scheduledIndex; nextIdx += sectionCount) {
            const prevIdx = nextIdx - sectionCount;
            const prevLine = lyrics[prevIdx];
            const prevIntervals =
              lyricsFormat === 'elrc' && prevLine?.words?.length ? computeWordIntervals(prevLine.words) : [];
            const prevLast = prevIntervals[prevIntervals.length - 1];
            const prevEnd = prevLast?.end ?? lyrics[prevIdx + 1]?.time ?? Infinity;
            const nextStart = getLyricStartTime(lyrics[nextIdx]);
            if (adjustedTime >= Math.max(prevEnd, nextStart - displayLeadInSec)) {
              currIndex = nextIdx;
            } else {
              break;
            }
          }

          const line = currIndex >= 0 ? lyrics[currIndex] : undefined;
          return (
            <div
              key={`lyric-section-${sectionIndex}`}
              data-lyrics-section={sectionIndex}
              className="lyric-section-slot w-full flex flex-col items-center justify-center overflow-hidden flex-1 relative min-h-0"
            >
              {line ? renderLine(line, currIndex, sectionIndex) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
};
