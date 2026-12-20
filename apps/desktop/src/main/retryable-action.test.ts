import { describe, expect, it } from 'vitest';
import { RetryableActionRegistry } from './retryable-action';

describe('RetryableActionRegistry', () => {
  it('reuses a failed action and removes it only after success', async () => {
    const registry = new RetryableActionRegistry();
    let creates = 0;
    let attempts = 0;
    const create = () => {
      creates += 1;
      return async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient cancel failure');
      };
    };

    await expect(registry.run('turn-1', create)).rejects.toThrow('transient cancel failure');
    await expect(registry.run('turn-1', create)).resolves.toBeUndefined();
    await expect(registry.run('turn-1', create)).resolves.toBeUndefined();

    expect({ creates, attempts }).toEqual({ creates: 2, attempts: 3 });
  });
});
it('keeps implicit or uncommitted failures out of explicit replay', async () => {
  for (const owner of [undefined, 'task']) {
    const registry = new RetryableActionRegistry();
    let attempts = 0;
    await expect(
      registry.run(
        'turn',
        () => async () => {
          attempts++;
          throw Error('pending');
        },
        owner,
      ),
    ).rejects.toThrow('pending');
    if (!owner) registry.markCommitted('turn', 'task', 1);
    await registry.retryCommitted('turn', 'task', () => true);
    expect(attempts).toBe(1);
  }
});
it('only allows one caller to claim the committed failure', async () => {
  const registry = new RetryableActionRegistry();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  await expect(
    registry.run(
      'turn',
      () => async (saved) => {
        if (!saved) throw Error('pending');
        attempts++;
        await held;
      },
      'task',
    ),
  ).rejects.toThrow('pending');
  registry.markCommitted('turn', 'task', 2);
  await registry.retryCommitted('turn', 'other', () => false);
  const first = registry.retryCommitted('turn', 'task', (seq) => seq === 2);
  await registry.retryCommitted('turn', 'task', () => true);
  release();
  await first;
  await registry.retryCommitted('turn', 'task', () => true);
  expect(attempts).toBe(1);
});
