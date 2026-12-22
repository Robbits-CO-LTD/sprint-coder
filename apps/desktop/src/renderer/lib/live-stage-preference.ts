import { useCallback, useSyncExternalStore } from 'react';

// What the person chose about the live stage. Renderer-only UI preferences, kept in localStorage
// like the Team view preference: how strong the stage's motion is, and for which Tasks the stage
// was closed. Opening is remembered for this run only, so an old Task opens on its conversation.

export const STAGE_MOTIONS = [
  { id: 'full', label: 'しっかり', hint: '空と線が動きます。' },
  { id: 'calm', label: '控えめ', hint: '空は出ますが、動きません。' },
  { id: 'none', label: 'なし', hint: '空を出さず、文字と線だけにします。' },
] as const;

export type StageMotion = (typeof STAGE_MOTIONS)[number]['id'];
export type StageChoice = 'open' | 'closed';

const MOTION_KEY = 'sprint-coder:live-stage-motion';
const CLOSED_KEY = 'sprint-coder:live-stage-closed';
/** Closed Tasks kept, newest last. Older ones fall back to the default. */
const CLOSED_LIMIT = 200;

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

const listeners = new Set<() => void>();
let motion: StageMotion | null = null;
let closed: string[] | null = null;
const opened = new Set<string>();
/**
 * The Task whose stage came up by itself and has not taken the keyboard. The conversation's input
 * may hold the focus then, so it keeps it: a letter goes where the person has been writing, and the
 * stage gives way to it. Null once the focus is anywhere else.
 */
let overInput: string | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isMotion(value: unknown): value is StageMotion {
  return STAGE_MOTIONS.some(({ id }) => id === value);
}

export function stageMotion(): StageMotion {
  if (motion === null) {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(MOTION_KEY);
    } catch {
      // An unreadable store means the default.
    }
    motion = isMotion(stored) ? stored : 'full';
  }
  return motion;
}

export function setStageMotion(next: StageMotion): void {
  if (next === stageMotion()) return;
  motion = next;
  try {
    window.localStorage.setItem(MOTION_KEY, next);
  } catch {
    // Best-effort: the choice then lasts for this run.
  }
  emit();
}

export function useStageMotion(): StageMotion {
  return useSyncExternalStore(subscribe, stageMotion, () => 'full');
}

/**
 * The motion actually used. The OS's "reduce motion" wins over the app's setting: nothing moves
 * then, whatever was chosen here. The picture itself (a still sky) is not motion and stays.
 */
function subscribeReducedMotion(notify: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const media = window.matchMedia(REDUCED_MOTION_QUERY);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}
const reducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches;

/** Whether the OS asks for less motion. Where that cannot be asked, it does not. */
export function useReducedStageMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, reducedMotion, () => false);
}

export function effectiveStageMotion(chosen: StageMotion, reduced: boolean): StageMotion {
  return reduced && chosen === 'full' ? 'calm' : chosen;
}

function closedTasks(): string[] {
  if (closed === null) {
    closed = [];
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(CLOSED_KEY) ?? '[]');
      if (Array.isArray(stored))
        closed = stored.filter((id): id is string => typeof id === 'string').slice(-CLOSED_LIMIT);
    } catch {
      // A broken value is the same as none.
    }
  }
  return closed;
}

function writeClosed(next: string[]): void {
  closed = next.slice(-CLOSED_LIMIT);
  try {
    window.localStorage.setItem(CLOSED_KEY, JSON.stringify(closed));
  } catch {
    // Best-effort: the choice then lasts for this run.
  }
}

/** Undefined while the person has not chosen for this Task. */
export function stageChoice(taskId: string): StageChoice | undefined {
  if (opened.has(taskId)) return 'open';
  return closedTasks().includes(taskId) ? 'closed' : undefined;
}

export function openStage(taskId: string): void {
  if (stageChoice(taskId) === 'open') return;
  if (closedTasks().includes(taskId)) writeClosed(closedTasks().filter((id) => id !== taskId));
  if (overInput === taskId) overInput = null;
  opened.add(taskId);
  emit();
}

/** Closing is remembered across launches: the stage does not open by itself for this Task again. */
export function closeStage(taskId: string): void {
  if (stageChoice(taskId) === 'closed') return;
  opened.delete(taskId);
  if (overInput === taskId) overInput = null;
  writeClosed([...closedTasks().filter((id) => id !== taskId), taskId]);
  emit();
}

/**
 * Leaves the stage. Leaving is a choice whenever it is made, during the work or after it, and is
 * remembered (`closeStage`): the next Team work in this Task does not open the stage by itself.
 */
export function dismissStage(taskId: string): void {
  closeStage(taskId);
}

/** Opens the stage where the person has not chosen yet; never against a remembered close. */
export function openStageByDefault(taskId: string): void {
  if (stageChoice(taskId) !== undefined) return;
  opened.add(taskId);
  overInput = taskId;
  emit();
}

export function stageOverInput(taskId: string | null): boolean {
  return taskId !== null && overInput === taskId;
}

export function useStageOverInput(taskId: string | null): boolean {
  const snapshot = useCallback(() => stageOverInput(taskId), [taskId]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

/** The input does not hold the focus (any more): the stage covers the conversation wholly. */
export function settleStage(taskId: string): void {
  if (overInput !== taskId) return;
  overInput = null;
  emit();
}

/** Makes room for what the person began to write. It is not a choice: nothing is remembered. */
export function stepStageAside(taskId: string): void {
  if (overInput !== taskId) return;
  overInput = null;
  opened.delete(taskId);
  emit();
}

export function useStageChoice(taskId: string | null): StageChoice | undefined {
  const snapshot = useCallback(() => (taskId === null ? undefined : stageChoice(taskId)), [taskId]);
  return useSyncExternalStore(subscribe, snapshot, () => undefined);
}

/** Tests only: forget what was read and chosen. */
export function resetStagePreferenceForTest(): void {
  motion = null;
  closed = null;
  overInput = null;
  opened.clear();
  emit();
}
