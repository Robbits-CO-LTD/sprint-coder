// A resolved stop may still own cleanup. Keep it available without reporting a stop failure.
type Attempt = (
  saved: boolean,
  noteCommandAttempt?: () => void,
) => Promise<void | 'cleanup-pending'>;
type Entry = {
  action: Attempt;
  owner: string | undefined;
  committedSeq?: number;
  running: boolean;
};

/** Keep the original authority after failure. Only a committed explicit Stop
 * may replay the unfinished work after its runtime has been detached. */
export class RetryableActionRegistry {
  private readonly actions = new Map<string, Entry>();

  async run(key: string, create: () => Attempt, owner?: string): Promise<void> {
    const entry: Entry = this.actions.get(key) ?? { action: create(), owner, running: false };
    if (entry.running || entry.committedSeq !== undefined)
      throw new Error('Cancellation already claimed');
    this.actions.set(key, entry);
    await this.attempt(key, entry, false);
  }

  markCommitted(key: string, owner: string, seq: number): void {
    const entry = this.actions.get(key);
    if (entry?.owner === owner && !entry.running && entry.committedSeq === undefined)
      entry.committedSeq = seq;
  }

  /** Report what this request actually did, even if final cleanup rejected. */
  async retryCommitted(
    key: string,
    owner: string,
    stillOwned: (seq: number) => boolean,
  ): Promise<'busy' | 'attempted' | 'unattempted'> {
    const entry = this.actions.get(key);
    if (!entry) return 'unattempted';
    if (entry.running || (entry.owner !== undefined && entry.owner !== owner)) return 'busy';
    // Implicit and uncommitted closures have no replay authority.
    if (entry.owner === undefined || entry.committedSeq === undefined) return 'unattempted';
    if (!stillOwned(entry.committedSeq)) {
      this.actions.delete(key);
      return 'unattempted';
    }
    let attempted = false;
    try {
      await this.attempt(key, entry, true, () => {
        attempted = true;
      });
    } catch {
      // Retain the failure. The committed operation and quarantine are unchanged.
    }
    return attempted ? 'attempted' : 'unattempted';
  }

  private async attempt(
    key: string,
    entry: Entry,
    saved: boolean,
    noteCommandAttempt?: () => void,
  ) {
    entry.running = true;
    try {
      if ((await entry.action(saved, noteCommandAttempt)) === 'cleanup-pending') return;
      if (this.actions.get(key) === entry) this.actions.delete(key);
    } finally {
      entry.running = false;
    }
  }
}
