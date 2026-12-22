import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeamAutoContinueHold, TeamAutoContinueState } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';

const HELD: Record<TeamAutoContinueHold, string> = {
  user_stop: '停止したので、自動では続けません。',
  restart: 'アプリを開き直したので、自動では続けていません。',
  limit: '自動の続きが重なったので、いったん止めました。',
  failed: '自動の続きが失敗したので、止めました。',
};

/** 自動の続きを待っている間の短い言い方。進行画面の見出しと読み上げが、ここから取る。 */
export const AUTO_CONTINUE_HEADING: Record<
  Exclude<TeamAutoContinueState['view'], 'idle'>,
  string
> = {
  soon: 'まもなく続けます',
  held: '自動の続きを止めています',
  changed: '自動の続きを止めています',
};

/** 開いた時の読み込みを待つ長さの上限。ふつうはすぐ返る。 */
const READ_LIMIT_MS = 500;

/**
 * 自動の続きの今の状態。Main からの知らせが、開いた時の読み込みより先に届くことがある。
 * `loading` は、続きがあるかをまだ知らない間だけ true。
 */
export function useTeamAutoContinue(taskId: string): {
  state: TeamAutoContinueState | null;
  loading: boolean;
  update: (state: TeamAutoContinueState) => void;
} {
  const [state, setState] = useState<TeamAutoContinueState | null>(null);
  const [readTaskId, setReadTaskId] = useState<string | null>(null);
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
    const settle = () => {
      if (current) setReadTaskId(taskId);
    };
    const limit = setTimeout(settle, READ_LIMIT_MS);
    const unsubscribe = teams.onAutoContinueChanged((next) => {
      if (next.taskId !== taskId) return;
      notified = true;
      setState(next);
      settle();
    });
    teams.getAutoContinue(taskId).then((next) => {
      if (current && !notified) setState(next);
      settle();
      // 表示だけの読み込み。失敗しても、次の知らせで正しくなる。
    }, settle);
    return () => {
      current = false;
      clearTimeout(limit);
      unsubscribe();
    };
  }, [taskId]);
  // 操作の返事は、Task を切り替えた後に届くことがある。押した時ではなく、今の Task と比べる。
  const update = useCallback((next: TeamAutoContinueState) => {
    if (next.taskId === shownTaskId.current) setState(next);
  }, []);
  return {
    state: state?.taskId === taskId ? state : null,
    loading:
      readTaskId !== taskId && typeof window.sprintCoder?.teams?.getAutoContinue === 'function',
    update,
  };
}

/** 「続ける」を押すとすぐ始まる時。同じ意味の「続きから再開」は並べない。 */
export function offersAutoContinue(state: TeamAutoContinueState | null): boolean {
  return (
    state !== null &&
    (state.view === 'held' || state.view === 'changed') &&
    state.runningWorkers === 0
  );
}

/**
 * 担当の作業が終わった後の自動の続きを、始まる前に止めるか、止まっている時に続ける。
 * 会話と進行画面が同じ部品を使う。進行画面は、置く場所に合わせた見た目の名前だけを渡す。
 */
export function TeamAutoContinueNotice({
  state,
  onChange,
  className = '',
  buttonClassName = 'turn-diff-action',
}: {
  state: TeamAutoContinueState | null;
  onChange: (state: TeamAutoContinueState) => void;
  className?: string | undefined;
  buttonClassName?: string | undefined;
}) {
  const stopAll = useAppStore((s) => s.stopAllTeamWorkers);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  // `disabled` が描かれる前に、2 回目の押下が届くことがある。
  const inFlight = useRef(false);
  if (state === null || state.view === 'idle') return null;
  const { taskId, runningWorkers } = state;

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
    <div
      className={`chat-continuation${className === '' ? '' : ` ${className}`}`}
      role="status"
      data-testid="team-auto-continue"
    >
      <span className="chat-continuation-text">
        {state.view === 'soon'
          ? '担当の作業が終わりました。まもなく続けます。'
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
          className={buttonClassName}
          disabled={pending}
          onClick={() => void run(() => stopAll(taskId))}
        >
          全部止める
        </button>
      )}
      <button
        type="button"
        className={buttonClassName}
        disabled={pending}
        onClick={() => control(state.view === 'soon' ? 'stop' : 'continue')}
      >
        {state.view === 'soon' ? '止める' : '続ける'}
      </button>
      {failed && <span role="alert">操作できませんでした。もう一度押してください。</span>}
    </div>
  );
}
