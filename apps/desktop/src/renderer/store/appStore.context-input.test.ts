import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextInputEventSchema, type ContextInputEvent } from '@sprint-coder/contracts';
import { handleTurnEvent, useAppStore } from './appStore';
import { measuredInput, receiveContextInput, type ContextInputState } from './context-input';

const taskId = 'task-context';
const turnId = 'turn-context';
const start = { type: 'start', taskId, turnId, sequence: 1, generation: 1 } as const;
const complete = {
  ...start,
  type: 'complete',
  inputTokens: 13603,
  effectiveLimit: 32768,
  report: null,
} as const;

function accepted(id = turnId) {
  handleTurnEvent(
    taskId,
    {
      type: 'turn.accepted',
      taskId,
      turnId: id,
      seq: 1,
      userMessage: {
        id: 'synthetic',
        taskId,
        turnId: id,
        author: 'user',
        content: 'x',
        attachments: [],
        createdAt: '2026-08-11T00:00:00.000Z',
      },
    },
    (update) => useAppStore.setState(update),
  );
}

function begin() {
  let resolve!: (result: { turnId: string }) => void;
  const promise = new Promise<{ turnId: string }>((done) => {
    resolve = done;
  });
  vi.stubGlobal('window', { sprintCoder: { tasks: {}, turns: { start: () => promise } } });
  useAppStore.setState({ ...useAppStore.getInitialState(), selectedTaskId: taskId });
  const sent = useAppStore.getState().startTurn(taskId, 'x');
  return { resolve, sent };
}

function deliver() {
  useAppStore.setState(({ contextInput }) => ({
    contextInput: receiveContextInput(receiveContextInput(contextInput, start), complete),
  }));
}

describe('transient input for direct sends', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useAppStore.setState(useAppStore.getInitialState());
  });
  it.each([true, false])(
    'requires the matching start result, early notifications %s',
    async (early) => {
      const { resolve, sent } = begin();
      if (early) {
        accepted();
        deliver();
      }
      expect(measuredInput(useAppStore.getState().contextInput, taskId)).toBeUndefined();
      resolve({ turnId });
      await sent;
      if (!early) {
        accepted();
        deliver();
      }
      expect(measuredInput(useAppStore.getState().contextInput, taskId)).toEqual(complete);
      accepted('automatic');
      deliver();
      expect(useAppStore.getState().contextInput).toBeNull();
    },
  );
  it('keeps the new measurement when an older failure arrives, but clears it on its own failure', async () => {
    const { resolve, sent } = begin();
    accepted();
    deliver();
    resolve({ turnId });
    await sent;
    const fail = (id: string, seq: number) =>
      handleTurnEvent(
        taskId,
        { type: 'turn.completed', taskId, turnId: id, seq, state: 'failed', diff: [] },
        (update) => useAppStore.setState(update),
      );
    fail('older-turn', 2);
    expect(measuredInput(useAppStore.getState().contextInput, taskId)).toEqual(complete);
    fail(turnId, 3);
    deliver();
    expect(useAppStore.getState().contextInput).toBeNull();
  });
  it('does not revive early notifications after A to B to A and late acceptance', async () => {
    const { resolve, sent } = begin();
    deliver();
    vi.stubGlobal('window', {
      sprintCoder: {
        models: {
          setSelection: async () => {
            throw new Error('selection rejected');
          },
        },
        tasks: {},
      },
    });
    for (const requestedModel of ['b', 'a'])
      await useAppStore.getState().setModelSelection(taskId, {
        requestedModel,
        connectionId: 'fixture',
        requestedProvider: 'localai',
      });
    accepted();
    resolve({ turnId });
    await sent;
    deliver();
    expect(useAppStore.getState().contextInput).toBeNull();
  });
  it.each([0, 2])(
    'drops the previous value when Team sends %i starts without a measurement',
    async (starts) => {
      const first = begin();
      accepted();
      deliver();
      first.resolve({ turnId });
      await first.sent;
      const value = () => measuredInput(useAppStore.getState().contextInput, taskId);
      expect(value()).toEqual(complete);
      handleTurnEvent(
        taskId,
        { type: 'turn.completed', taskId, turnId, seq: 2, state: 'completed', diff: [] },
        (update) => useAppStore.setState(update),
      );
      expect(value()).toEqual(complete);
      const next = 'team-turn';
      vi.stubGlobal('window', {
        sprintCoder: { tasks: {}, turns: { start: async () => ({ turnId: next }) } },
      });
      await useAppStore.getState().startTurn(taskId, 'next');
      accepted(next);
      for (let sequence = 1; sequence <= starts; sequence++) {
        useAppStore.setState(({ contextInput }) => ({
          contextInput: receiveContextInput(contextInput, { ...start, turnId: next, sequence }),
        }));
      }
      deliver();
      expect(useAppStore.getState().contextInput?.result).toBe(next);
      expect(value()).toBeUndefined();
    },
  );
  it('discards mismatched acceptance and delayed results', async () => {
    const { resolve, sent } = begin();
    accepted();
    deliver();
    resolve({ turnId: 'different' });
    await sent;
    expect(useAppStore.getState().contextInput).toBeNull();
  });
  it('never joins two dispatches, a different task or an invalidated generation', () => {
    const state: ContextInputState = {
      taskId,
      sendId: 'id',
      accepted: turnId,
      result: turnId,
      rounds: new Map(),
    };
    const pending = receiveContextInput(state, start);
    const next = receiveContextInput(pending, { ...start, sequence: 2 });
    expect(receiveContextInput(next, complete)).toBe(next);
    expect(receiveContextInput(pending, { ...complete, taskId: 'other' })).toBe(pending);
    const shown = receiveContextInput(pending, complete);
    expect(receiveContextInput(shown, { ...complete, inputTokens: 1 })).toBe(shown);
    const reset = receiveContextInput(shown, { type: 'invalidate', generation: 2 });
    expect(measuredInput(receiveContextInput(reset, complete), taskId)).toBeUndefined();
    expect(receiveContextInput(null, start)).toBeNull();
  });
  it('rejects unexpected text and unsafe values at the preload boundary', () => {
    expect(contextInputEventSchema.safeParse(complete).success).toBe(true);
    expect(contextInputEventSchema.safeParse({ ...complete, text: 'x' }).success).toBe(false);
    expect(contextInputEventSchema.safeParse({ ...complete, inputTokens: 2 ** 53 }).success).toBe(
      false,
    );
  });
});

it('preserves a send started during snapshot loading and rejects an old start after invalidation', async () => {
  let receive!: (event: ContextInputEvent) => void;
  let finish!: (messages: []) => void;
  const messages = new Promise<[]>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal('window', {
    sprintCoder: {
      contextInput: {
        subscribe: (listener: typeof receive) => {
          receive = listener;
          return vi.fn();
        },
      },
      tasks: { list: async () => [], messages: () => messages },
      turns: {
        start: async () => ({ turnId }),
        snapshot: async () => ({
          lastSeq: 0,
          activeTurn: null,
          queued: [],
          pendingApprovals: [],
          activatedSkills: [],
          latestTurnDiff: null,
        }),
        subscribe: () => vi.fn(),
      },
    },
  });
  try {
    await useAppStore.getState().init();
    const loading = useAppStore.getState().selectTask(taskId);
    await Promise.resolve();
    await useAppStore.getState().startTurn(taskId, 'x');
    receive(start);
    receive(complete);
    finish([]);
    await loading;
    accepted();
    expect(measuredInput(useAppStore.getState().contextInput, taskId)).toEqual(complete);
    receive({ type: 'invalidate', generation: 2 });
    receive(start);
    receive(complete);
    expect(measuredInput(useAppStore.getState().contextInput, taskId)).toBeUndefined();
    await useAppStore.getState().selectTask(taskId);
    expect(useAppStore.getState().contextInput).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    useAppStore.setState(useAppStore.getInitialState());
  }
});
