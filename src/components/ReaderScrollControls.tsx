import { ArrowUp, History, X } from 'lucide-react';

interface ReaderScrollControlsProps {
  /** Label shown on the previous-checkpoint button, or null/undefined when unavailable or dismissed. */
  checkpointLabel?: string | null;
  onJumpToCheckpoint?: () => void;
  onDismissCheckpoint?: () => void;
  showBackToTop: boolean;
  onBackToTop: () => void;
  className?: string;
}

/**
 * Floating reader controls for jumping to a saved reading checkpoint upon reopening
 * and returning to the top of the document once scrolled down.
 */
export function ReaderScrollControls({
  checkpointLabel,
  onJumpToCheckpoint,
  onDismissCheckpoint,
  showBackToTop,
  onBackToTop,
  className = '',
}: ReaderScrollControlsProps) {
  if (!checkpointLabel && !showBackToTop) {
    return null;
  }

  return (
    <div
      className={`pointer-events-none z-20 flex flex-col items-end gap-2 ${className}`.trim()}
    >
      {checkpointLabel && onJumpToCheckpoint && (
        <div className="pointer-events-auto inline-flex items-center overflow-hidden rounded-full border border-amber-300 bg-amber-50/95 text-amber-900 shadow-lg backdrop-blur dark:border-amber-700/80 dark:bg-amber-950/95 dark:text-amber-100">
          <button
            type="button"
            onClick={onJumpToCheckpoint}
            aria-label={checkpointLabel}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium transition hover:bg-amber-100/90 dark:hover:bg-amber-900/70"
          >
            <History className="h-3.5 w-3.5 shrink-0" />
            <span>{checkpointLabel}</span>
          </button>
          {onDismissCheckpoint && (
            <button
              type="button"
              onClick={onDismissCheckpoint}
              aria-label="Dismiss checkpoint"
              title="Dismiss"
              className="border-l border-amber-200/80 px-2 py-2 text-amber-700 transition hover:bg-amber-100/90 dark:border-amber-800/80 dark:text-amber-300 dark:hover:bg-amber-900/70"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {showBackToTop && (
        <button
          type="button"
          onClick={onBackToTop}
          aria-label="Back to top"
          className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3.5 py-2 text-xs font-medium text-slate-700 shadow-lg backdrop-blur transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <ArrowUp className="h-3.5 w-3.5 shrink-0" />
          <span>Back to top</span>
        </button>
      )}
    </div>
  );
}
