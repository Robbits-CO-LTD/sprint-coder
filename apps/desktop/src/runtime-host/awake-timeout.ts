const STEP_MS = 5_000;

/**
 * A timeout that counts only time this process was running. A PC that sleeps, or a process that is
 * suspended, wakes to find a plain timer long overdue and fires it before anything the other side
 * sends can arrive. Counted in steps, a stop of any length costs one step at most, and what is left
 * of the delay is still there for the other side to answer in. Returns the function that clears it.
 */
export function setAwakeTimeout(callback: () => void, delayMs: number): () => void {
  let remainingMs = delayMs;
  let timer: ReturnType<typeof setTimeout>;
  const step = (): void => {
    const stepMs = Math.min(STEP_MS, remainingMs);
    timer = setTimeout(() => {
      remainingMs -= stepMs;
      if (remainingMs > 0) step();
      else callback();
    }, stepMs);
    timer.unref?.();
  };
  step();
  return () => clearTimeout(timer);
}
