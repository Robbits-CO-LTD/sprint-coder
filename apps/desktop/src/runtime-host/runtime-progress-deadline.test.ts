import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNTIME_FIRST_EVENT_TIMEOUT_MS,
  RUNTIME_QUIET_NOTICE_MS,
  RuntimeProgressDeadline,
} from './runtime-progress-deadline';

const minute = 60_000;

function deadlineOf(totalMs?: number) {
  const phases: string[] = [];
  const quiet: (number | null)[] = [];
  const deadline = new RuntimeProgressDeadline(
    { firstEventMs: RUNTIME_FIRST_EVENT_TIMEOUT_MS, quietMs: RUNTIME_QUIET_NOTICE_MS, totalMs },
    (phase) => phases.push(phase),
    (sinceMs) => quiet.push(sinceMs),
  );
  return { deadline, phases, quiet };
}

describe('RuntimeProgressDeadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends a Turn whose CLI never emits its first event, after three minutes', () => {
    const { deadline, phases, quiet } = deadlineOf();
    deadline.start();
    vi.advanceTimersByTime(3 * minute - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(['first_event']);
    expect(quiet).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not fail a CLI for the time the PC slept while it was starting', () => {
    const { deadline, phases } = deadlineOf();
    deadline.start();
    vi.advanceTimersByTime(minute);
    (setTimeout as unknown as { clock: { jump(ms: number): void } }).clock.jump(60 * minute);
    vi.advanceTimersByTime(minute);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(minute);
    expect(phases).toEqual(['first_event']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never ends a working Turn by its total time when the user set no limit', () => {
    const { deadline, phases, quiet } = deadlineOf();
    deadline.start();
    for (let elapsed = 0; elapsed < 5 * 60; elapsed += 1) {
      deadline.progress();
      vi.advanceTimersByTime(minute);
    }
    expect(deadline.checkTotal()).toBe(true);
    expect(phases).toEqual([]);
    expect(quiet).toEqual([]);
  });

  it('reports silence once with the time of the last event and takes it back on progress', () => {
    const { deadline, phases, quiet } = deadlineOf();
    deadline.start();
    vi.advanceTimersByTime(10_000);
    const lastEventAt = Date.now();
    deadline.progress();
    vi.advanceTimersByTime(RUNTIME_QUIET_NOTICE_MS - 1);
    expect(quiet).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(quiet).toEqual([lastEventAt]);
    vi.advanceTimersByTime(24 * 60 * minute);
    expect(quiet).toEqual([lastEventAt]);
    expect(phases).toEqual([]);
    deadline.progress();
    deadline.progress();
    expect(quiet).toEqual([lastEventAt, null]);
    vi.advanceTimersByTime(RUNTIME_QUIET_NOTICE_MS);
    expect(quiet).toHaveLength(3);
  });

  it('does not call overlapping tool waits silence and resumes only after the last result', () => {
    const { deadline, phases, quiet } = deadlineOf();
    deadline.start();
    deadline.progress();
    const first = deadline.pauseActivity();
    const second = deadline.pauseActivity();
    vi.advanceTimersByTime(20 * minute);
    deadline.progress();
    first();
    first();
    vi.advanceTimersByTime(20 * minute);
    expect(quiet).toEqual([]);
    second();
    vi.advanceTimersByTime(RUNTIME_QUIET_NOTICE_MS - 1);
    expect(quiet).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(quiet).toHaveLength(1);
    expect(phases).toEqual([]);
  });

  it('takes the notice back when a tool call starts', () => {
    const { deadline, quiet } = deadlineOf();
    deadline.start();
    deadline.progress();
    vi.advanceTimersByTime(RUNTIME_QUIET_NOTICE_MS);
    deadline.pauseActivity();
    expect(quiet).toEqual([expect.any(Number), null]);
  });

  it('keeps the limit the user set, even while events keep arriving', () => {
    const { deadline, phases } = deadlineOf(3 * minute);
    deadline.start();
    for (let elapsed = 30_000; elapsed < 3 * minute; elapsed += 30_000) {
      vi.advanceTimersByTime(30_000);
      deadline.progress();
    }
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(30_000);
    expect(phases).toEqual(['total']);
  });

  it('keeps the limit the user set during a tool wait', () => {
    const { deadline, phases } = deadlineOf(3 * minute);
    deadline.start();
    const resume = deadline.pauseActivity();
    vi.advanceTimersByTime(3 * minute);
    resume();
    expect(phases).toEqual(['total']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores stale tool releases after stop and restart', () => {
    const { deadline, phases } = deadlineOf();
    deadline.start();
    const stale = deadline.pauseActivity();
    deadline.stop();
    expect(vi.getTimerCount()).toBe(0);
    deadline.start();
    stale();
    vi.advanceTimersByTime(RUNTIME_FIRST_EVENT_TIMEOUT_MS);
    expect(phases).toEqual(['first_event']);
  });

  it.each(['approval', 'tool'])('keeps the accepted total active during %s', (wait) => {
    const { deadline, phases } = deadlineOf(10 * minute);
    deadline.start();
    vi.advanceTimersByTime(10_000);
    expect(deadline.acceptTotal(120_000)).toBe(true);
    const resumeApproval = deadline.pauseActivity();
    const resumeTool = deadline.pauseActivity();
    if (wait === 'tool') resumeApproval();
    else resumeTool();
    vi.advanceTimersByTime(109_999);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    resumeApproval();
    resumeTool();
    expect(phases).toEqual(['total']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer after a completed Turn stops the deadline', () => {
    const { deadline } = deadlineOf(60 * minute);
    deadline.start();
    deadline.progress();
    deadline.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
