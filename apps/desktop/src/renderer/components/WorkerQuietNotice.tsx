import { useEffect, useState } from 'react';
import { isStalled, quietMinutes, quietWorkerText } from '../lib/quiet-worker';
import type { WorkerSummary } from '../types/sprint-coder';

/**
 * Says how long a Worker at work has been silent, on its Canvas card and in the List alike. Nothing
 * stops it by itself: waiting, or dismissing it with the button on the same card, is up to the user.
 * 30 分たつと、同じ知らせの中に「止める」を出す。知らせを重ねては出さない。
 */
export function WorkerQuietNotice({
  worker,
  onStop,
  stopDisabled = false,
}: {
  worker: Pick<WorkerSummary, 'quietSinceMs' | 'role'>;
  /** この担当を止める。無ければボタンを出さない。 */
  onStop?: (() => void) | undefined;
  stopDisabled?: boolean;
}) {
  return worker.quietSinceMs === undefined ? null : (
    <QuietClock
      key={worker.quietSinceMs}
      sinceMs={worker.quietSinceMs}
      role={worker.role}
      onStop={onStop}
      stopDisabled={stopDisabled}
    />
  );
}

function QuietClock({
  sinceMs,
  role,
  onStop,
  stopDisabled,
}: {
  sinceMs: number;
  role: string;
  onStop: (() => void) | undefined;
  stopDisabled: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);
  const minutes = quietMinutes(sinceMs, now);
  return (
    <p className="run-quiet" data-testid="team-worker-quiet">
      {quietWorkerText(minutes)}
      {isStalled(minutes) && onStop !== undefined && (
        <button
          type="button"
          className="w-stop-btn"
          data-testid="team-worker-quiet-stop"
          aria-label={`${role}を止める`}
          disabled={stopDisabled}
          onClick={onStop}
        >
          止める
        </button>
      )}
    </p>
  );
}
