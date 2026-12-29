import { Bookmark, CheckCircle2, EyeOff, Loader2 } from 'lucide-react';
import type { DigestItem } from '../types/digest';

interface DigestRowProps {
  item: DigestItem;
  isSaved: boolean;
  readPercentage?: number;
  isLoading: boolean;
  isTopPick?: boolean;
  onRead: () => void;
  onSave: () => void;
  onNotInterested: () => void;
}

export function DigestRow({
  item,
  isSaved,
  readPercentage = 0,
  isLoading,
  isTopPick = false,
  onRead,
  onSave,
  onNotInterested,
}: DigestRowProps) {
  const clampedPct = Math.max(0, Math.min(100, Math.round(readPercentage)));
  const isRead = clampedPct >= 90;

  return (
    <li className="group flex items-start gap-3 px-4 py-3 transition hover:bg-slate-50 dark:hover:bg-slate-800/50">
      <button
        type="button"
        onClick={onRead}
        disabled={isLoading}
        className="min-w-0 flex-1 text-left focus:outline-none disabled:opacity-70"
      >
        <div className="flex items-start gap-2">
          <h3 className="text-sm font-medium leading-snug text-slate-900 group-hover:text-amber-700 dark:text-slate-100 dark:group-hover:text-amber-400">
            {item.title}
          </h3>
          {isLoading && (
            <Loader2
              className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400"
              aria-label="Loading article"
            />
          )}
        </div>
        <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="truncate font-medium">{item.domain}</span>
          {isTopPick && (
            <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
              Top Pick
            </span>
          )}
          {isRead ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
              <CheckCircle2 className="h-3 w-3" />
              Read
            </span>
          ) : clampedPct > 0 ? (
            <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium tabular-nums text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
              {clampedPct}%
            </span>
          ) : null}
        </div>
        {item.blurb && (
          <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            {item.blurb}
          </p>
        )}
        {clampedPct > 0 && (
          <div
            className="mt-2 h-1 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
            aria-label={`Reading progress ${clampedPct}%`}
          >
            <div
              className={`h-full transition-[width] duration-150 ${
                isRead ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
              style={{ width: `${clampedPct}%` }}
            />
          </div>
        )}
      </button>

      <div className="flex shrink-0 items-center gap-1 pt-0.5">
        <button
          type="button"
          onClick={onSave}
          aria-label={isSaved ? 'Saved to library' : `Save ${item.title}`}
          title={isSaved ? 'Saved' : 'Save for later'}
          className={`rounded-lg p-1.5 transition ${
            isSaved
              ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400'
              : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200'
          }`}
        >
          <Bookmark className={`h-4 w-4 ${isSaved ? 'fill-current' : ''}`} />
        </button>

        <button
          type="button"
          onClick={onNotInterested}
          aria-label={`Not interested in ${item.title}`}
          title="Not interested"
          className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-rose-600 dark:hover:bg-slate-800 dark:hover:text-rose-400"
        >
          <EyeOff className="h-4 w-4" />
        </button>
      </div>
    </li>
  );
}
