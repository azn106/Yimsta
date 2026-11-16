import { Delete, Space, Check } from 'lucide-react';

interface CompactSearchKeyboardProps {
  onChar: (char: string) => void;
  onBackspace: () => void;
  onSpace: () => void;
  onDone: () => void;
}

const ROWS = [
  ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
  ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
  ['Z', 'X', 'C', 'V', 'B', 'N', 'M'],
];

export default function CompactSearchKeyboard({
  onChar,
  onBackspace,
  onSpace,
  onDone,
}: CompactSearchKeyboardProps) {
  return (
    <div className="bg-[#12131D] border border-white/10 rounded-2xl p-2.5 space-y-1.5 select-none">
      {ROWS.map((row, idx) => (
        <div key={idx} className="flex justify-center gap-1">
          {row.map((ch) => (
            <button
              key={ch}
              type="button"
              onClick={() => onChar(ch)}
              className="yk-kb-key flex-1 max-w-[40px] h-9 rounded-lg bg-[#1A1C2C] hover:bg-[#F472B6] text-white font-bold text-xs border border-white/10 transition-colors"
            >
              {ch}
            </button>
          ))}
        </div>
      ))}
      <div className="flex justify-center gap-1.5 pt-1">
        <button
          type="button"
          onClick={onSpace}
          className="yk-kb-key flex-1 max-w-[160px] h-9 rounded-lg bg-[#1A1C2C] hover:bg-white/15 text-zinc-200 font-semibold text-xs border border-white/10 flex items-center justify-center gap-1"
        >
          <Space className="w-3.5 h-3.5" />
          <span>SPACE</span>
        </button>
        <button
          type="button"
          onClick={onBackspace}
          className="yk-kb-key px-4 h-9 rounded-lg bg-[#1A1C2C] hover:bg-white/15 text-zinc-200 font-semibold text-xs border border-white/10 flex items-center justify-center gap-1"
        >
          <Delete className="w-3.5 h-3.5" />
          <span>DEL</span>
        </button>
        <button
          type="button"
          onClick={onDone}
          className="yk-kb-key yk-kb-key-primary px-5 h-9 rounded-lg bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-xs flex items-center justify-center gap-1"
        >
          <Check className="w-3.5 h-3.5" />
          <span>DONE</span>
        </button>
      </div>
    </div>
  );
}
