import { describe, expect, it, vi } from 'vitest';
import { cancelRuntimeWithFinalCleanup, runBestEffortCancellation, TaskMailbox } from './ipc';
import { RetryableActionRegistry } from './retryable-action';
import type { RuntimeStopReceipt } from './runtime-host';

vi.mock('electron', () => ({
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
}));

const taskId = 'task';
const turnId = 'turn';
const inactive: RuntimeStopReceipt = {
  turnId,
  forced: false,
  stoppedAt: '2026-01-01T00:00:00.000Z',
};
const confirmed: RuntimeStopReceipt = {
  ...inactive,
  persistentStop: { taskId, operationId: 'runtime-operation' },
};

// Characterize the existing cancellation boundary before wiring receipts to IPC.
// The registry key identifies a turn, not the explicit Stop that owns an attempt.
describe('persistent Stop request ownership', () => {
  it.each(['same request', 'different request'] as const)(
    'a retained cleanup closure cannot supply a fresh receipt to a retry (%s)',
    async (replay) => {
      const registry = new RetryableActionRegistry();
      const mailbox = new TaskMailbox();
      const failures = vi.fn();
      const release = vi.fn(async () => {});
      const commands = vi.fn(async () => {}).mockRejectedValueOnce(new Error('cleanup failed'));
      const runtime = vi.fn(async () => inactive).mockResolvedValueOnce(confirmed);
      const owners: string[] = [];

      function stop(request: string) {
        const receipts: RuntimeStopReceipt[] = [];
        return mailbox.run(taskId, async () => {
          const stopped = await runBestEffortCancellation(
            () =>
              registry.run(turnId, () => {
                owners.push(request);
                return () =>
                  cancelRuntimeWithFinalCleanup(
                    async () => {
                      receipts.push(await runtime());
                    },
                    release,
                    commands,
                  );
              }),
            failures,
          );
          return { stopped, receipts };
        });
      }

      const first = await stop('A');
      expect(first).toEqual({ stopped: false, receipts: [confirmed] });
      const retry = await stop(replay === 'same request' ? 'A' : 'B');
      expect(retry).toEqual({ stopped: true, receipts: [] });
      expect(owners).toEqual(['A']);
      expect(first.receipts).toEqual([confirmed, inactive]);
      expect(failures).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledTimes(2);

      // Once the retained action succeeds a new request gets its own closure.
      expect(await stop('C')).toEqual({ stopped: true, receipts: [inactive] });
      expect(owners).toEqual(['A', 'C']);
    },
  );

  it.each(['receipt', 'commands'] as const)(
    'keeps the next request behind both cleanup owners when %s arrives first',
    async (first) => {
      const mailbox = new TaskMailbox();
      const order: string[] = [];
      let observed!: () => void;
      const firstSettled = new Promise<void>((resolve) => {
        observed = resolve;
      });
      let deliver!: (value: RuntimeStopReceipt) => void;
      const receipt = new Promise<RuntimeStopReceipt>((resolve) => {
        deliver = resolve;
      });
      let settle!: () => void;
      const commands = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const stop = mailbox.run(taskId, () =>
        cancelRuntimeWithFinalCleanup(
          async () => {
            await receipt;
            order.push('receipt');
            observed();
          },
          async () => {
            order.push('released');
          },
          async () => {
            await commands;
            order.push('commands');
            observed();
          },
        ),
      );
      const next = mailbox.run(taskId, () => order.push('next'));
      if (first === 'receipt') deliver(confirmed);
      else settle();
      await firstSettled;
      expect(order).toEqual([first === 'receipt' ? 'receipt' : 'commands']);
      if (first === 'receipt') settle();
      else deliver(confirmed);
      await Promise.all([stop, next]);
      expect(order.slice(-2)).toEqual(['released', 'next']);
    },
  );
});
