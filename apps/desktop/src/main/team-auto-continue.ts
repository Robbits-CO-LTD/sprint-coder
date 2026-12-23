import type { TeamAutoContinueHold, TeamAutoContinueState } from '@sprint-coder/contracts';
import type { PersistenceClient, StartedTurn } from './persistence';
import type { TeamOutcomesSurfaced } from './team-tools';

/** 担当の終わりが続けて届いても 1 回にまとめ、利用者が止める間を置く。 */
export const TEAM_AUTO_CONTINUE_DELAY_MS = 10_000;
/** 権限の変更待ちなど、一時的に始められない時に、もう一度見るまでの間。 */
export const TEAM_AUTO_CONTINUE_RETRY_MS = 60_000;
/** 反応している担当がいないまま、Goal の続きを待つ長さ。過ぎたら Leader が様子を確かめる。 */
export const GOAL_TEAM_WAIT_LIMIT_MS = 30 * 60_000;
/** 反応している担当がいても、これより長くは待たない。Goal が永久に止まらないようにする。 */
export const GOAL_TEAM_WAIT_MAX_MS = 3 * 60 * 60_000;

type Seqs = Parameters<TeamOutcomesSurfaced>[0];

export type TeamAutoContinueDeps = Readonly<{
  persistence: Pick<
    PersistenceClient,
    | 'claimTeamWake'
    | 'getLeaderHandledMessageSeq'
    | 'getTeamAutoContinueStatus'
    | 'getTeamAutoContinueEnabled'
    | 'holdTeamAutoContinue'
    | 'isAutoStartedTurn'
    | 'markLeaderHandledTeamOutcomes'
    | 'releaseTeamAutoContinue'
  >;
  /** 再開待ちを除いて、動いている（これから動く）担当の作業があるか。 */
  hasProgressingWork(taskId: string): boolean;
  countRunningWorkers(taskId: string): number;
  /** 動いていて、反応も途切れていない担当がいるか。 */
  hasRespondingWorkers(taskId: string): boolean;
  /** 停止を確認できていない。アプリを開き直すまで始められない。 */
  isQuarantined(taskId: string): boolean;
  /** 回答を拒んだコマンドの実行中・権限の変更待ち・Web 検索・補足の送信。終われば始められる。 */
  isBlocked(taskId: string): boolean;
  /** Task の順番待ちと、更新の関門の中で動かす。更新が始まっていれば失敗する。 */
  runExclusive(taskId: string, action: () => void): Promise<void>;
  dispatch(started: StartedTurn): void;
  publish(state: TeamAutoContinueState): void;
  onError(taskId: string, error: unknown): void;
}>;

/**
 * 担当の作業が片付いたのに Leader の Turn が無い時、アプリが Turn を 1 回始める。続きを残した Goal が
 * あれば、始めるのは Goal の続きの Turn で、担当が動いている間はそれを待つ。
 *
 * 始めてよいかと「1 回だけ」は `claimTeamWake` の DB 処理が決める。ここは、いつ見に行くかと、画面に
 * 何を出すかだけを持つ。停止は先に保留を保存するので、待ちの間に押されても必ず勝つ。
 */
export class TeamAutoContinue {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** 上のうち、担当を待つ Goal を見直すだけの物。始められるようになったら、始める待ちに替える。 */
  private readonly rechecks = new Set<string>();
  /** Turn ごとに、Leader に届いた番号。Turn が完了した時だけ保存する。 */
  private readonly surfaced = new Map<string, Seqs[]>();
  private readonly published = new Map<string, string>();
  /** 担当が動いている間に、見込みの超過を知らせるために始めた Turn。担当を待たずに終わってよい。 */
  private readonly checkIns = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: TeamAutoContinueDeps) {}

  noteSurfaced(turnId: string, seqs: Seqs): void {
    this.surfaced.set(turnId, [...(this.surfaced.get(turnId) ?? []), seqs]);
  }

  /** 止めた Turn が渡した番号は捨てる。報告は未処理のまま残る。 */
  forgetTurn(turnId: string): void {
    this.surfaced.delete(turnId);
    this.checkIns.delete(turnId);
  }

  /** 動いている担当がいても、待たずに終わってよい Turn か。待たせると、その間の費用が掛かる。 */
  isCheckIn(turnId: string): boolean {
    return this.checkIns.has(turnId);
  }

  /** Turn の終わりを保存した直後、次の Turn を決める前に呼ぶ。 */
  turnEnded(taskId: string, turnId: string, state: 'completed' | 'failed'): void {
    const seqs = this.surfaced.get(turnId);
    this.surfaced.delete(turnId);
    const checkIn = this.checkIns.delete(turnId);
    try {
      if (state === 'completed') {
        if (seqs !== undefined)
          this.deps.persistence.markLeaderHandledTeamOutcomes(
            taskId,
            handledSeqs(seqs, this.deps.persistence.getLeaderHandledMessageSeq(taskId)),
          );
        // 見込みの超過を知らせるだけの Turn の失敗では、片付いた後のまとめまで止めない。
      } else if (!checkIn && this.deps.persistence.isAutoStartedTurn(taskId, turnId))
        this.deps.persistence.holdTeamAutoContinue(taskId, 'failed', { keepExisting: true });
    } catch (error) {
      // 呼び出し元はこの後に待ち行列と Goal を進める。保存できなくても、そこまで止めない。
      this.deps.onError(taskId, error);
    }
  }

  /** Team か Turn が変わった。始められるなら待ちを始め、始められなくなっていれば取りやめる。 */
  refresh(taskId: string): void {
    if (this.disposed) return;
    try {
      const { view } = this.evaluate(taskId);
      if (view === 'waiting') this.recheckLater(taskId);
      else if (view !== 'soon') this.clearTimer(taskId);
      else if (!this.timers.has(taskId) || this.rechecks.has(taskId))
        this.schedule(taskId, TEAM_AUTO_CONTINUE_DELAY_MS);
      this.publishState(taskId);
    } catch (error) {
      // 担当の実行や利用者の操作の途中で呼ばれる。確かめられない時も、元の処理は止めない。
      this.deps.onError(taskId, error);
    }
  }

  /** Goal の続きを、今すぐ始めずにここへ任せるか。担当が動いているか、止められている時。 */
  defersGoal(taskId: string): boolean {
    try {
      return (
        this.deps.persistence.getTeamAutoContinueStatus(taskId).goalWaitingSince !== null &&
        this.evaluate(taskId).view !== 'soon'
      );
    } catch (error) {
      this.deps.onError(taskId, error);
      return false;
    }
  }

  /** 設定が変わった時。待ちと表示のある Task をすべて見直す。 */
  refreshAll(): void {
    for (const taskId of new Set([...this.timers.keys(), ...this.published.keys()]))
      this.refresh(taskId);
  }

  /** 画面が開いた時に読む。見せた物は、後で消えたことも知らせる。 */
  read(taskId: string): TeamAutoContinueState {
    const state = this.state(taskId);
    if (state.view !== 'idle' && !this.published.has(taskId)) this.published.set(taskId, '');
    return state;
  }

  state(taskId: string): TeamAutoContinueState {
    const state = this.evaluate(taskId);
    // 待ちを始めていない時は「まもなく」と言わない。
    return state.view === 'soon' && !this.timers.has(taskId) ? { ...state, view: 'idle' } : state;
  }

  /** 停止の操作の最初に呼ぶ。待ちも取りやめる。 */
  hold(taskId: string, hold: TeamAutoContinueHold): void {
    try {
      this.clearTimer(taskId);
      this.deps.persistence.holdTeamAutoContinue(taskId, hold);
      this.publishState(taskId);
    } catch (error) {
      // 保留を保存できなくても、停止そのものは続ける。
      this.deps.onError(taskId, error);
    }
  }

  /** 「続ける」。Task の順番待ちの中から呼ぶ。担当が動いていれば、片付いた後に始まる。 */
  continueNow(taskId: string): void {
    this.deps.persistence.releaseTeamAutoContinue(taskId);
    this.clearTimer(taskId);
    this.attempt(taskId);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.rechecks.clear();
    this.surfaced.clear();
    this.checkIns.clear();
  }

  private evaluate(taskId: string): TeamAutoContinueState {
    const { persistence } = this.deps;
    const idle: TeamAutoContinueState = { taskId, view: 'idle', hold: null, runningWorkers: 0 };
    const status = persistence.getTeamAutoContinueStatus(taskId);
    if (status.state === 'idle' || status.state === 'limited') return idle;
    const runningWorkers = this.deps.countRunningWorkers(taskId);
    const progressing = this.deps.hasProgressingWork(taskId);
    if (status.state === 'held') {
      // 上限と失敗は、動いている作業が片付いてから決める（その間に進むことがある）。
      if (progressing && (status.hold === 'limit' || status.hold === 'failed')) return idle;
      // 続ける物が無い時は、保留の理由を出さない。
      return status.pending || runningWorkers > 0
        ? { taskId, view: 'held', hold: status.hold, runningWorkers }
        : idle;
    }
    if (this.deps.isQuarantined(taskId)) return idle;
    if (progressing && !(status.state === 'ready' && status.overdue === true)) {
      if (status.goalWaitingSince === null || status.state === 'changed') return idle;
      const waitedMs = Date.now() - Date.parse(status.goalWaitingSince);
      if (
        waitedMs < GOAL_TEAM_WAIT_LIMIT_MS ||
        (waitedMs < GOAL_TEAM_WAIT_MAX_MS && this.deps.hasRespondingWorkers(taskId))
      )
        return { taskId, view: 'waiting', hold: null, runningWorkers };
    }
    return {
      taskId,
      view: status.state === 'ready' ? 'soon' : 'changed',
      hold: null,
      runningWorkers,
    };
  }

  private recheckLater(taskId: string): void {
    if (this.rechecks.has(taskId)) return;
    this.schedule(taskId, TEAM_AUTO_CONTINUE_RETRY_MS);
    this.rechecks.add(taskId);
  }

  private schedule(taskId: string, delayMs: number): void {
    this.clearTimer(taskId);
    const timer = setTimeout(() => {
      this.timers.delete(taskId);
      this.rechecks.delete(taskId);
      void this.deps
        .runExclusive(taskId, () => this.attempt(taskId))
        .catch((error: unknown) => {
          // 更新の関門が閉じている時もここに来る。始めないまま忘れず、後でもう一度見る。
          this.deps.onError(taskId, error);
          if (!this.disposed && !this.timers.has(taskId))
            this.schedule(taskId, TEAM_AUTO_CONTINUE_RETRY_MS);
        });
    }, delayMs);
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  /** Task の順番待ちの中で、同期に確かめて始める。 */
  private attempt(taskId: string): void {
    if (this.disposed) return;
    const { view } = this.evaluate(taskId);
    if (view !== 'soon') {
      if (view === 'waiting') this.recheckLater(taskId);
      this.publishState(taskId);
      return;
    }
    if (this.deps.isBlocked(taskId)) {
      this.schedule(taskId, TEAM_AUTO_CONTINUE_RETRY_MS);
      this.publishState(taskId);
      return;
    }
    let started: StartedTurn | null = null;
    try {
      const claimed = this.deps.persistence.claimTeamWake(taskId);
      started = claimed.started;
      if (started !== null && claimed.status.overdue === true) this.checkIns.add(started.turnId);
      // 報告を出さない失敗は、起こしたことで扱った事にする。確定するのは Turn が完了した時だけ。
      if (started !== null)
        this.noteSurfaced(started.turnId, { messageSeq: 0, activitySeq: claimed.activitySeq });
    } catch (error) {
      // Turn を始められない理由が続く間、60 秒ごとに黙って繰り返さない。次は人が押す。
      this.deps.onError(taskId, error);
      this.deps.persistence.holdTeamAutoContinue(taskId, 'failed', { keepExisting: true });
    }
    if (started !== null) this.deps.dispatch(started);
    this.publishState(taskId);
  }

  private clearTimer(taskId: string): void {
    this.rechecks.delete(taskId);
    const timer = this.timers.get(taskId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.timers.delete(taskId);
  }

  private publishState(taskId: string): void {
    const state = this.state(taskId);
    const serialized = JSON.stringify(state);
    if (this.published.get(taskId) === serialized) return;
    // 一度も何も出していない Task に、空の知らせを送らない。
    if (state.view === 'idle' && !this.published.has(taskId)) return;
    this.published.set(taskId, serialized);
    if (state.hold !== null)
      this.deps.persistence.holdTeamAutoContinue(taskId, state.hold, { keepExisting: true });
    this.deps.publish(state);
  }
}

/** 処理済みから切れ目なく届いた所まで。間の報告が届いていなければ、その手前で止める。 */
function handledSeqs(surfaced: readonly Seqs[], handled: number): Seqs {
  let messageSeq = handled;
  for (const seqs of [...surfaced].sort((a, b) => (a.afterSeq ?? 0) - (b.afterSeq ?? 0)))
    if ((seqs.afterSeq ?? 0) <= messageSeq) messageSeq = Math.max(messageSeq, seqs.messageSeq);
  return { messageSeq, activitySeq: Math.max(...surfaced.map((seqs) => seqs.activitySeq)) };
}
