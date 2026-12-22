import { useEffect, useState } from 'react';
import { quietMinutes } from '../lib/quiet-worker';
import type { WorkerSummary } from '../types/sprint-coder';

/**
 * Says how long a Worker at work has been silent, on its Canvas card and in the List alike. Nothing
 * stops it by itself: waiting, or dismissing it with the button on the same card, is up to the user.
 */
export function WorkerQuietNotice({ worker }: { worker: Pick<WorkerSummary, 'quietSinceMs'> }) {
  return worker.quietSinceMs === undefined ? null : (
    <QuietClock key={worker.quietSinceMs} sinceMs={worker.quietSinceMs} />
  );
}

function QuietClock({ sinceMs }: { sinceMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <p className="run-quiet" data-testid="team-worker-quiet">
      {quietMinutes(sinceMs, now)}
      分間、新しい反応がありません。待つことも、解雇して止めることもできます。
    </p>
  );
}
