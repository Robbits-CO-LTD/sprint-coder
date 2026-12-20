import { formatWorkElapsed } from '../lib/format';
import type { projectPersistentTurn } from '../store/persistent-turn-projection';

// Replace the existing title and elapsed slots together. A confirmed turn without
// a clock must not fall back to the ordinary turn creation timestamp.
export function persistentRunParts(
  display: ReturnType<typeof projectPersistentTurn>,
  ordinaryLabel: string,
) {
  if (!display) return undefined;

  const { state, elapsedMs, remainingMs } = display;
  let label = ordinaryLabel;
  switch (state) {
    case 'canceling':
      label = '停止要求中';
      break;
    case 'stop_confirmed':
      label = '停止確認済み';
      break;
    case 'stop_unconfirmed':
      label = '停止未確認';
      break;
    case 'deadline_reached':
      label = '期限到達';
      break;
  }

  const clocks: string[] = [];
  if (elapsedMs !== undefined) clocks.push(`経過 ${formatWorkElapsed(elapsedMs)}`);
  if (remainingMs !== undefined) {
    // A positive fraction of the last second is still time remaining.
    const seconds = Math.ceil(remainingMs / 1000);
    clocks.push(`期限まで残り ${formatWorkElapsed(seconds * 1000)}`);
  }
  return {
    label: `持続モード · ${label}`,
    clock:
      clocks.length === 0 ? null : (
        <span
          className="run-elapsed"
          aria-hidden="true"
          style={{ flex: '0 1 auto', whiteSpace: 'normal' }}
        >
          {clocks.join(' · ')}
        </span>
      ),
  };
}
