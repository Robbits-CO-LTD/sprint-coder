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

function supplementFixture() {
  const taskId = 'task';
  const createdAt = '2026-10-18T00:00:00.000Z';
  const task = {
    id: taskId,
    projectId: null,
    title: 'before',
    createdAt,
    updatedAt: createdAt,
    archived: false,
    pinned: false,
    workspacePath: null,
    goal: null,
    goalState: null,
    localOnly: true,
  };
  const row = {
    turnId: 'turn',
    createdAt,
    question: 'question',
    answer: 'saved answer',
    state: 'completed',
    selected: 'chosen',
    reported: null,
    generation: 'previous',
    detached: true,
  };
  return { taskId, task, row };
}

it('follows added and updated supplements only while reading the tail', async () => {
  const { taskId, task, row } = supplementFixture();
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const first = { ...row, detached: false };
  const second = { ...first, turnId: 'second', answer: 'partial', state: 'pending' };
  const history = vi.fn().mockResolvedValueOnce([first]);
  vi.stubGlobal('sprintCoder', { modelSupplement: { history } });
  useAppStore.setState({ selectedTaskId: taskId, tasks: [task] });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Timeline taskId={taskId} />));
    const port = container.querySelector<HTMLElement>('[data-testid="timeline-scroll"]')!;
    let height = 1000;
    Object.defineProperties(port, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
    });
    port.scrollTop = 600;
    const flushFrames = () =>
      act(() => {
        vi.runAllTimers();
      });
    flushFrames();
    const refresh = async (rows: (typeof first)[], sending: boolean) => {
      height += 200;
      history.mockResolvedValueOnce(rows);
      await act(async () => useAppStore.setState({ sendingByTask: { [taskId]: sending } }));
      flushFrames();
    };
    await refresh([first, second], true);
    expect(port.textContent).toContain('partial');
    expect(port.scrollTop).toBe(800);
    const completed = { ...first, turnId: 'second', answer: 'finished' };
    await refresh([first, completed], false);
    expect(port.textContent).toContain('finished');
    expect(port.scrollTop).toBe(1000);
    await act(async () => {
      port.scrollTop = 100;
      port.dispatchEvent(new Event('scroll'));
    });
    await refresh([first, completed, { ...second, turnId: 'third' }], true);
    expect(port.textContent).toContain('partial');
    expect(port.scrollTop).toBe(100);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it('keeps open supplement history mounted while refreshing a renamed task in the same project', async () => {
  const { taskId, task, row } = supplementFixture();
  let finish!: (rows: (typeof row)[]) => void;
  const pending = new Promise<(typeof row)[]>((resolve) => {
    finish = resolve;
  });
  const history = vi.fn().mockResolvedValueOnce([row]).mockReturnValue(pending);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('sprintCoder', { modelSupplement: { history } });
  useAppStore.setState({ selectedTaskId: taskId, tasks: [task] });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Timeline taskId={taskId} />));
    const details = container.querySelector('details')!;
    expect(details.textContent).toContain('以前の履歴（読み取り専用）');
    details.open = true;
    await act(async () => useAppStore.setState({ tasks: [{ ...task, title: 'after' }] }));
    expect(history).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('saved answer');
    expect(container.querySelector('details')).toBe(details);
    expect(details.open).toBe(true);
    await act(async () => finish([{ ...row, answer: 'updated answer' }]));
    expect(details.textContent).toContain('updated answer');
    expect(details.open).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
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
