import { describe, expect, it, vi } from 'vitest';
import { MODEL_SEARCH_CATALOG_REUSE_MS, modelCatalogReads } from './model-catalog-read';

function reads() {
  let now = 1_000;
  const pending: { resolve: (value: string) => void; reject: (reason: Error) => void }[] = [];
  const refresh = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  return {
    read: modelCatalogReads(refresh, () => now),
    refresh,
    pending,
    pass: (ms: number) => (now += ms),
  };
}

describe('modelCatalogReads', () => {
  it('reads every Provider again for a listing that is not a search', async () => {
    const { read, refresh, pending } = reads();
    const first = read({ search: null, connections: 'c1', built: true });
    pending[0]!.resolve('a');
    await expect(first).resolves.toBe('a');
    const second = read({ search: null, connections: 'c1', built: true });
    pending[1]!.resolve('b');
    await expect(second).resolves.toBe('b');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('answers a search from the reading the picker was opened with', async () => {
    const { read, refresh, pending, pass } = reads();
    const opened = read({ search: null, connections: 'c1', built: true });
    pending[0]!.resolve('a');
    await opened;
    pass(MODEL_SEARCH_CATALOG_REUSE_MS - 1);
    await expect(read({ search: 'm1', connections: 'c1', built: true })).resolves.toBe('a');
    await expect(read({ search: 'm2', connections: 'c1', built: true })).resolves.toBe('a');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('waits for a reading still under way instead of starting another for each letter', async () => {
    const { read, refresh, pending } = reads();
    const opened = read({ search: null, connections: 'c1', built: false });
    const typed = [
      read({ search: 'm3', connections: 'c1', built: false }),
      read({ search: 'm4', connections: 'c1', built: false }),
    ];
    expect(refresh).toHaveBeenCalledTimes(1);
    pending[0]!.resolve('a');
    await expect(Promise.all([opened, ...typed])).resolves.toEqual(['a', 'a', 'a']);
  });

  it('reads again for a search once the reading is old', async () => {
    const { read, refresh, pending, pass } = reads();
    const opened = read({ search: null, connections: 'c1', built: true });
    pending[0]!.resolve('a');
    await opened;
    pass(MODEL_SEARCH_CATALOG_REUSE_MS);
    const later = read({ search: 'm5', connections: 'c1', built: true });
    pending[1]!.resolve('b');
    await expect(later).resolves.toBe('b');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reads for a search when there is no reading, or no catalog was built', async () => {
    const { read, refresh, pending } = reads();
    const first = read({ search: 'm6', connections: 'c1', built: true });
    pending[0]!.resolve('a');
    await first;
    const unbuilt = read({ search: 'm7', connections: 'c1', built: false });
    pending[1]!.resolve('b');
    await expect(unbuilt).resolves.toBe('b');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not keep a reading that failed', async () => {
    const { read, refresh, pending } = reads();
    const failed = read({ search: null, connections: 'c1', built: true });
    pending[0]!.reject(new Error('probe failed'));
    await expect(failed).rejects.toThrow('probe failed');
    const next = read({ search: 'm8', connections: 'c1', built: true });
    pending[1]!.resolve('b');
    await expect(next).resolves.toBe('b');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reads again when the connections changed since the reading, even one under way', async () => {
    const { read, refresh, pending } = reads();
    const opened = read({ search: null, connections: 'c1', built: true });
    const added = read({ search: 'gpt', connections: 'c1,c2', built: true });
    expect(refresh).toHaveBeenCalledTimes(2);
    // The older reading ends last: it is not what a later search is answered from.
    pending[1]!.resolve('new');
    await expect(added).resolves.toBe('new');
    pending[0]!.resolve('old');
    await opened;
    await expect(read({ search: 'gpt5', connections: 'c1,c2', built: true })).resolves.toBe('new');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reads again when the same search is asked twice: the picker was opened again', async () => {
    const { read, refresh, pending } = reads();
    const opened = read({ search: null, connections: 'c1', built: true });
    pending[0]!.resolve('a');
    await opened;
    await read({ search: 'gpt', connections: 'c1', built: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    const again = read({ search: 'gpt', connections: 'c1', built: true });
    pending[1]!.resolve('b');
    await expect(again).resolves.toBe('b');
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
