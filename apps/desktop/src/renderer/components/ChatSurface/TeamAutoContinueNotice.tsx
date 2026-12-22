import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeamAutoContinueHold, TeamAutoContinueState } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';

const HELD: Record<TeamAutoContinueHold, string> = {
  user_stop: '停止したので、自動では続けません。',
  restart: 'アプリを開き直したので、自動では続けていません。',
  limit: '自動の続きが重なったので、いったん止めました。',
  failed: '自動の続きが失敗したので、止めました。',
};

/** 自動の続きの今の状態。Main からの知らせが、開いた時の読み込みより先に届くことがある。 */
export function useTeamAutoContinue(taskId: string): {
  state: TeamAutoContinueState | null;
  update: (state: TeamAutoContinueState) => void;
} {
  const [state, setState] = useState<TeamAutoContinueState | null>(null);
  const shownTaskId = useRef(taskId);
  useEffect(() => {
    shownTaskId.current = taskId;
    const teams = window.sprintCoder?.teams;
    if (
      typeof teams?.getAutoContinue !== 'function' ||
      typeof teams.onAutoContinueChanged !== 'function'
    )
      return;
    let current = true;
    let notified = false;
    const unsubscribe = teams.onAutoContinueChanged((next) => {
      if (next.taskId !== taskId) return;
      notified = true;
      setState(next);
    });
    teams.getAutoContinue(taskId).then(
      (next) => {
        if (current && !notified) setState(next);
      },
      // 表示だけの読み込み。失敗しても、次の知らせで正しくなる。
      () => undefined,
    );
    return () => {
      current = false;
      unsubscribe();
    };
  }, [taskId]);
  // 操作の返事は、Task を切り替えた後に届くことがある。押した時ではなく、今の Task と比べる。
  const update = useCallback((next: TeamAutoContinueState) => {
    if (next.taskId === shownTaskId.current) setState(next);
  }, []);
  return { state: state?.taskId === taskId ? state : null, update };
}

/** 「続ける」を押すとすぐ始まる時。同じ意味の「続きから再開」は並べない。 */
export function offersAutoContinue(state: TeamAutoContinueState | null): boolean {
  return (
    state !== null &&
    (state.view === 'held' || state.view === 'changed') &&
    state.runningWorkers === 0
  );
}

/** 担当の作業が終わった後の自動の続きを、始まる前に止めるか、止まっている時に続ける。 */
export function TeamAutoContinueNotice({
  state,
  onChange,
}: {
  state: TeamAutoContinueState | null;
  onChange: (state: TeamAutoContinueState) => void;
}) {
  const stopAll = useAppStore((s) => s.stopAllTeamWorkers);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // `disabled` が描かれる前に、2 回目の押下が届くことがある。
  const inFlight = useRef(false);
  if (state === null || state.view === 'idle') return null;
  const { taskId, runningWorkers } = state;
  const stoppable = state.view === 'soon' || state.view === 'waiting';

  async function run(action: () => Promise<TeamAutoContinueState | void>): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setFailed(false);
    try {
      const next = await action();
      if (next) onChange(next);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  const control = (action: 'stop' | 'continue') =>
    void run(() => window.sprintCoder!.teams.controlAutoContinue({ taskId, action }));

  return (
    <div className="chat-continuation" role="status" data-testid="team-auto-continue">
      <span className="chat-continuation-text">
        {state.view === 'waiting'
          ? '担当の作業が終わるのを待っています。終わったら、Goal を続けます。'
          : state.view === 'soon'
            ? runningWorkers > 0
              ? '担当の作業が長引いているので、まもなく様子を確かめます。'
              : '担当の作業が終わりました。まもなく続けます。'
            : state.view === 'changed'
              ? '設定が変わったため、自動では続けていません。'
              : state.hold !== null && HELD[state.hold]}
        {state.view === 'held' &&
          runningWorkers > 0 &&
          `担当 ${String(runningWorkers)} 人は動いています。`}
      </span>
      {state.view === 'held' && runningWorkers > 0 && (
        <button
          type="button"
          className="turn-diff-action"
          disabled={pending}
          onClick={() => void run(() => stopAll(taskId))}
        >
          全部止める
        </button>
      )}
      <button
        type="button"
        className="turn-diff-action"
        disabled={pending}
        onClick={() => control(stoppable ? 'stop' : 'continue')}
      >
        {stoppable ? '止める' : '続ける'}
      </button>
      {failed && <span role="alert">操作できませんでした。もう一度押してください。</span>}
    </div>
  );
}
