import type { WorkerActivityEvent } from './team-coordinator';

/** 見込みの無い仕事で、何も動きが無いと声をかけるまで。 */
export const TEAM_STALL_IDLE_MS = 30 * 60_000;
/** 声をかけてから、Leader に知らせるまで。 */
export const TEAM_STALL_REPLY_MS = 15 * 60_000;
/** 返事待ちを無反応から外す長さ。質問が届かない・答えが無いままの担当を、放っておかない。 */
export const TEAM_STALL_AWAIT_MS = 30 * 60_000;
export const TEAM_WATCH_CHECK_MS = 30_000;

/**
 * 動いている担当 1 回分の見張り。数えるのは、道具やコマンドを動かしておらず、承認も待たず、PC も
 * 起きている間の、動きの無い時間だけ。利用制限待ちでは担当の実行が終わるので、ここには来ない。
 * 担当を止めることも、実行を中断することもしない。
 */
export class TeamWorkerWatch {
  private readonly timer: NodeJS.Timeout;
  private last = performance.now();
  private idleMs = 0;
  private awaitedMs = 0;
  private pauses = 0;
  private commands = 0;
  private started = false;
  private phase: 'watching' | 'nudged' | 'done';
  private escalated = false;

  constructor(
    private readonly options: {
      estimated: boolean;
      nudged: boolean;
      isOverdue(): boolean;
      /** Leader への質問の返事を待っている間は、`TEAM_STALL_AWAIT_MS` まで数えない。 */
      isAwaitingAnswer?(): boolean;
      nudge(): void;
      escalate(): void;
      /** 知らせた後に、また動いた。 */
      resumed(): void;
    },
  ) {
    this.phase = options.nudged ? 'done' : 'watching';
    this.timer = setInterval(() => this.flush(), TEAM_WATCH_CHECK_MS);
    this.timer.unref?.();
    if (options.isOverdue()) this.overdue();
  }

  observe(event: WorkerActivityEvent): void {
    if (event.type === 'heartbeat' || event.type === 'quiet') return;
    const phase = event.type === 'activity' ? event.phase : null;
    if (phase === 'command_start') this.commands += 1;
    if (phase === 'command_end') this.commands = Math.max(0, this.commands - 1);
    // Claude と Grok は道具の終わりを知らせないので、次の出来事までを実行中とみなす。
    this.started = phase === 'command_start' || phase === 'tool_call_start';
    this.moved();
  }

  /** 承認待ちや、アプリの道具の実行中。返した関数で続きから数える。 */
  pause(): () => void {
    this.moved();
    this.pauses += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.pauses -= 1;
      this.started = false;
      this.moved();
    };
  }

  overdue(): void {
    if (this.phase !== 'watching') return;
    this.phase = 'nudged';
    this.idleMs = 0;
    this.options.nudge();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private moved(): void {
    this.last = performance.now();
    this.idleMs = 0;
    this.awaitedMs = 0;
    // 声をかけた後に動いたので、Leader には知らせない。
    if (this.phase === 'nudged') this.phase = 'done';
    if (this.escalated) {
      this.escalated = false;
      this.options.resumed();
    }
  }

  private flush(): void {
    if (this.options.isOverdue()) this.overdue();
    const now = performance.now();
    const elapsed = now - this.last;
    this.last = now;
    // 間が長く空くのは PC が眠っていた時。
    if (elapsed <= 0 || elapsed > TEAM_WATCH_CHECK_MS * 2) return;
    if (this.pauses > 0 || this.commands > 0 || this.started) return;
    if (this.options.isAwaitingAnswer?.() !== true) this.awaitedMs = 0;
    else if (this.awaitedMs < TEAM_STALL_AWAIT_MS) {
      this.awaitedMs += elapsed;
      this.idleMs = 0;
      return;
    }
    this.idleMs += elapsed;
    if (this.phase === 'watching' && !this.options.estimated && this.idleMs >= TEAM_STALL_IDLE_MS)
      this.overdue();
    else if (this.phase === 'nudged' && this.idleMs >= TEAM_STALL_REPLY_MS) {
      this.phase = 'done';
      this.escalated = true;
      this.options.escalate();
    }
  }
}
