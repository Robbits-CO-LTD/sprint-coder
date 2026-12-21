// @vitest-environment jsdom
import type { TurnEvent } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import { Timeline } from './Timeline';

const initial = useAppStore.getState();
afterEach(() => {
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

it.each([
  { reselect: false, reported: 'served-a', late: false },
  { reselect: true, reported: 'served-a', late: false },
  { reselect: true, reported: null, late: true },
])(
  'reads the saved pair on completion (reselect=$reselect, late=$late)',
  async ({ reselect, reported, late }) => {
    const taskId = 'task-a';
    const turnId = 'turn-a';
    const messageId = 'reply';
    const owner = { taskId, turnId };
    const row = {
      ...owner,
      id: messageId,
      author: 'assistant' as const,
      content: 'first',
      attachments: [],
      createdAt: '2026-10-18T00:00:00.000Z',
    };
    let seq = 1;
    let listener!: (event: TurnEvent) => void;
    let saved = false;
    let finish!: (rows: never[]) => void;
    const pending = new Promise<never[]>((resolve) => {
      finish = resolve;
    });
    const listModelComparisons = vi.fn(async () =>
      saved ? [{ ...owner, messageId, selected: 'chosen-a', reported }] : late ? pending : [],
    );
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async (id: string) => (id === taskId && seq > 1 ? [row] : []) },
      turns: {
        snapshot: async (id: string) => ({
          lastSeq: id === taskId ? seq : 0,
          activeTurn:
            id === taskId
              ? {
                  turnId,
                  stage: 'executing',
                  startedAtEpochMs: Date.parse(row.createdAt),
                  messageId: seq > 1 ? messageId : null,
                  streamedText: seq > 1 ? row.content : '',
                }
              : null,
          queued: [],
          interruptedTurnIds: [],
          canceledTurnIds: [],
        }),
        subscribe: (_id: string, receive: (event: TurnEvent) => void) => {
          listener = receive;
          return () => {};
        },
        listModelComparisons,
      },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    const select = async (id: string) =>
      act(async () => {
        await useAppStore.getState().selectTask(id);
        root.render(<Timeline taskId={id} />);
      });
    const delta = async (text: string) =>
      act(async () => {
        listener({ ...owner, type: 'message.delta', messageId, seq: ++seq, delta: text });
      });
    try {
      await select(taskId);
      await delta(row.content);
      if (reselect) {
        await select('task-b');
        await select(taskId);
      }
      await delta(' second');
      expect(listModelComparisons).toHaveBeenCalledTimes(reselect ? 1 : 0);
      expect(container.textContent).not.toContain('chosen-a');
      const message = { ...row, content: 'first second' };
      saved = true;
      await act(async () => {
        listener({
          ...owner,
          type: 'turn.completed',
          seq: ++seq,
          state: 'completed',
          message,
          diff: [],
        });
      });
      expect(useAppStore.getState().terminalTurnsByTask[taskId]?.get(turnId)).toEqual(message);
      const expected = '送信時の選択 chosen-a · サーバー報告 ' + (reported ?? '確認できず');
      expect(container.textContent).toContain(expected);
      if (late) {
        await act(async () => finish([]));
        expect(container.textContent).toContain(expected);
        expect(container.textContent).toContain('照合できず');
      }
      expect(listModelComparisons).toHaveBeenCalledTimes(reselect ? 2 : 1);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
