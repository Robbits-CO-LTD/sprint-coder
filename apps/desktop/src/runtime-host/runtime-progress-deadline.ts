import { setAwakeTimeout } from './awake-timeout';

export type RuntimeProgressTimeoutPhase = 'first_event' | 'total';

/** A CLI that never says anything did not come up; nothing the user started is lost by failing it. */
export const RUNTIME_FIRST_EVENT_TIMEOUT_MS = 3 * 60_000;
/** Silence this long is shown to the user. It never ends a Turn whose process is alive. */
export const RUNTIME_QUIET_NOTICE_MS = 2 * 60_000;
/** How long the pipes of a CLI may stay half-closed before the Turn is failed as disconnected. */
export const RUNTIME_DISCONNECT_GRACE_MS = 5_000;

type RuntimeProgressDeadlineOptions = Readonly<{
  firstEventMs: number;
  quietMs: number;
  /** Only a limit the user chose. Without one a Turn runs for as long as it takes. */
  totalMs?: number | undefined;
}>;

/**
 * Bounds the startup of a CLI and, when the user set one, the whole Turn. Silence after the first
 * event is reported through `onQuiet`, with the time of the last event, and taken back with `null`
 * once the CLI speaks again or a host tool takes over: waiting or stopping is the user's decision.
 */
export class RuntimeProgressDeadline {
  private clearActivityTimer: (() => void) | null = null;
  private totalTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private quiet = false;
  private startedAt = 0;
  private totalMs: number | undefined;
  private readonly activityHolds = new Set<symbol>();
  private resumeAfterHostTools: (() => void) | null = null;

  constructor(
    private readonly options: RuntimeProgressDeadlineOptions,
    private readonly onTimeout: (phase: RuntimeProgressTimeoutPhase) => void,
    private readonly onQuiet: (sinceMs: number | null) => void,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.quiet = false;
    this.startedAt = performance.now();
    this.totalMs = this.options.totalMs;
    this.setActivityTimer(() => this.expire('first_event'), this.options.firstEventMs);
    if (this.totalMs !== undefined) this.setTotalTimer(this.totalMs);
  }

  /** Only the correlated start response can change the budget. Never restart the clock. */
  acceptTotal(totalMs: number): boolean {
    if (!this.checkTotal()) return false;
    if (this.totalTimer !== null) clearTimeout(this.totalTimer);
    this.totalMs = totalMs;
    const remaining = Math.ceil(totalMs - (performance.now() - this.startedAt));
    if (remaining <= 0) {
      this.expire('total');
      return false;
    }
    this.setTotalTimer(remaining);
    return true;
  }

  /** A queued timer may not have run yet when the CLI response arrives. */
  checkTotal(): boolean {
    if (
      this.running &&
      this.totalMs !== undefined &&
      performance.now() - this.startedAt >= this.totalMs
    )
      this.expire('total');
    return this.running;
  }

  progress(): void {
    if (!this.running || this.activityHolds.size > 0) return;
    this.watchSilence();
  }

  /** Host approval and tool execution are not CLI silence. */
  pauseActivity(): () => void {
    if (!this.running) return () => undefined;
    const hold = Symbol();
    this.activityHolds.add(hold);
    this.clearActivityTimer?.();
    this.clearActivityTimer = null;
    this.endQuiet();
    return () => {
      if (!this.activityHolds.delete(hold) || !this.running || this.activityHolds.size > 0) return;
      this.watchSilence();
    };
  }

  /**
   * For a CLI that reaches the host tools through its MCP server. Main, which runs them, says when
   * they start and end (a wait for approval is inside), so a CLI that never reports the result it
   * was given is silent again. What the CLI does by itself is not waited for here.
   */
  setHostToolsRunning(running: boolean): void {
    if (running) this.resumeAfterHostTools ??= this.pauseActivity();
    else {
      this.resumeAfterHostTools?.();
      this.resumeAfterHostTools = null;
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.activityHolds.clear();
    this.clearActivityTimer?.();
    if (this.totalTimer !== null) clearTimeout(this.totalTimer);
    this.clearActivityTimer = null;
    this.totalTimer = null;
  }

  private watchSilence(): void {
    this.endQuiet();
    const sinceMs = Date.now();
    this.setActivityTimer(() => {
      this.clearActivityTimer = null;
      this.quiet = true;
      this.onQuiet(sinceMs);
    }, this.options.quietMs);
  }

  private endQuiet(): void {
    if (!this.quiet) return;
    this.quiet = false;
    this.onQuiet(null);
  }

  private setActivityTimer(callback: () => void, delayMs: number): void {
    this.clearActivityTimer?.();
    this.clearActivityTimer = setAwakeTimeout(callback, delayMs);
  }

  private setTotalTimer(delayMs: number): void {
    this.totalTimer = setTimeout(() => this.expire('total'), delayMs);
    this.totalTimer.unref?.();
  }

  private expire(phase: RuntimeProgressTimeoutPhase): void {
    if (!this.running) return;
    this.stop();
    this.onTimeout(phase);
  }
}
