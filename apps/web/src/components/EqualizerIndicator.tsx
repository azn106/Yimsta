export default function EqualizerIndicator({
  isPlaying,
  className = '',
}: {
  isPlaying: boolean;
  className?: string;
}) {
  return (
    <div
      className={`flex items-end justify-center gap-[2px] w-4 h-4 shrink-0 ${
        isPlaying ? 'yk-eq-playing' : 'yk-eq-paused'
      } ${className}`}
      aria-hidden="true"
    >
      <span className="yk-eq-bar yk-eq-bar-1 w-[2px] h-full bg-[#F472B6] rounded-full origin-bottom" />
      <span className="yk-eq-bar yk-eq-bar-2 w-[2px] h-full bg-[#F472B6] rounded-full origin-bottom" />
      <span className="yk-eq-bar yk-eq-bar-3 w-[2px] h-full bg-[#F472B6] rounded-full origin-bottom" />
      <span className="yk-eq-bar yk-eq-bar-4 w-[2px] h-full bg-[#F472B6] rounded-full origin-bottom" />
      <span className="yk-eq-bar yk-eq-bar-5 w-[2px] h-full bg-[#F472B6] rounded-full origin-bottom" />
    </div>
  );
}
