// A resolved stop may still own cleanup. Keep it available without reporting a stop failure.
type Attempt = (saved: boolean) => Promise<void | 'cleanup-pending'>;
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

  async retryCommitted(
    key: string,
    owner: string,
    stillOwned: (seq: number) => boolean,
  ): Promise<void> {
    const entry = this.actions.get(key);
    if (entry?.owner !== owner || entry.committedSeq === undefined || entry.running) return;
    if (!stillOwned(entry.committedSeq)) {
      this.actions.delete(key);
      return;
    }
    try {
      await this.attempt(key, entry, true);
    } catch {
      // Retain the failure. The committed operation and quarantine are unchanged.
    }
  }

  private async attempt(key: string, entry: Entry, saved: boolean) {
    entry.running = true;
    try {
      if ((await entry.action(saved)) === 'cleanup-pending') return;
      if (this.actions.get(key) === entry) this.actions.delete(key);
    } finally {
      entry.running = false;
    }
  }
}
