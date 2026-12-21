import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnEvent, TurnSnapshot } from '../types/sprint-coder';
import { timelineOrder } from '../components/ChatSurface/Timeline.order';
import { hasRunningCommand } from '../lib/stages';
import { handleTurnEvent, STAGE_LABEL, useAppStore } from './appStore';

const createdAt = '2026-10-20T01:02:03.000Z';
const startedAt = Date.parse(createdAt);
function snapshot(lastSeq: number, turnId = 'turn-a', text = 'saved'): TurnSnapshot {
  return {
    lastSeq,
    activeTurn: {
      turnId,
      stage: 'executing',
      startedAtEpochMs: startedAt,
      messageId: 'reply',
      streamedText: text,
    },
    queued: [{ ordinal: 1, text: `queue-${lastSeq}` }],
    contextUsage: { usedTokens: 0, hardCapTokens: 100, projectTokens: 0, fragments: [] },
    pendingApprovals: [],
    activatedSkills: [],
    latestTurnDiff: null,
    interruptedTurnIds: [],
    canceledTurnIds: [],
    autoDecisions: [],
    autoDecisionCounts: [],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function harness(snapshots: Promise<TurnSnapshot>[]) {
  const reads = vi.fn<() => Promise<TurnSnapshot>>();
  for (const next of snapshots) reads.mockReturnValueOnce(next);
  const subscriptions: {
    taskId: string;
    listener: (event: TurnEvent) => void;
    afterSeq: number | undefined;
    unsubscribe: ReturnType<typeof vi.fn>;
  }[] = [];
  const subscribe = vi.fn(
    (taskId: string, listener: (event: TurnEvent) => void, options?: { afterSeq: number }) => {
      const unsubscribe = vi.fn();
      subscriptions.push({ taskId, listener, afterSeq: options?.afterSeq, unsubscribe });
      return unsubscribe;
    },
  );
  const cancel = vi.fn<() => Promise<void>>();
  vi.stubGlobal('window', {
    sprintCoder: {
      tasks: { messages: vi.fn().mockResolvedValue([]) },
      turns: { snapshot: reads, subscribe, cancel },
    },
  });
  return { reads, subscriptions, cancel };
}
function accepted(taskId: string, turnId: string): TurnEvent {
  return {
    type: 'turn.accepted',
    taskId,
    turnId,
    seq: 1,
    userMessage: {
      id: 'user',
      taskId,
      turnId,
      author: 'user',
      content: 'synthetic',
      attachments: [],
      createdAt,
    },
  };
}
function delta(seq: number, text: string, taskId = 'task-a', turnId = 'turn-a'): TurnEvent {
  return { type: 'message.delta', taskId, turnId, seq, messageId: 'reply', delta: text };
}

function lateApproval(taskId: string, turnId: string) {
  return {
    id: 'old-approval',
    taskId,
    turnId,
    callId: 'old-call',
    state: 'pending' as const,
    decision: null,
    revision: 0,
    policyEpoch: 0,
    toolName: 'read_file',
    reason: 'test',
    target: 'fixture.txt',
    impact: 'read',
    execution: 'fixture',
    risk: 'low' as const,
    capability: 'workspace.read' as const,
    challenge: 'old-challenge',
    createdAt,
    expiresAt: createdAt,
  };
}

describe('Task Turn subscription projection boundary', () => {
  beforeEach(() =>
    useAppStore.setState({
      selectedTaskId: null,
      turnByTask: {},
      displayOrdersByTask: {},
      commandsByTask: {},
      latestFailedTurnIdByTask: {},
      queuedByTask: {},
      lastSeqByTask: {},
      messagesByTask: {},
      draftByTask: {},
      skillSelectionByTask: {},
      pendingOptimisticIdByTask: {},
      draftAttachmentsByTask: {},
      sendingByTask: {},
      error: null,
    }),
  );

  it('confirms a non-current row only on matching replay and invalidates conflicts and superseded reads', async () => {
    const taskId = 'task-a',
      turnId = 'earlier';
    const row = {
      taskId,
      turnId,
      id: 'earlier-answer',
      author: 'assistant' as const,
      content: 'body',
      attachments: [],
      createdAt,
    };
    const done = {
      type: 'turn.completed' as const,
      taskId,
      turnId,
      state: 'completed' as const,
      message: row,
      diff: [],
      seq: 2,
    };
    const old = deferred<TurnSnapshot>();
    const valid = {
      ...snapshot(4),
      knownTurnIds: [turnId],
      terminalTurns: [{ turnId, state: 'completed' as const, assistantMessageId: row.id }],
    };
    const failed = deferred<TurnSnapshot>();
    const h = harness([
      Promise.resolve(snapshot(1)),
      old.promise,
      Promise.resolve(snapshot(2)),
      Promise.resolve(valid),
      failed.promise,
    ]);
    vi.mocked(window.sprintCoder!.tasks.messages).mockResolvedValue([row]);
    const select = () => useAppStore.getState().selectTask(taskId);
    const owner = () => useAppStore.getState().terminalTurnsByTask[taskId]?.get(turnId);
    await select();
    const send = h.subscriptions[0]!.listener;
    expect(owner()).toBeUndefined();
    send(done);
    expect(owner()).toBe(row);
    send(done);
    expect(owner()).toBe(row);
    send({ ...done, seq: 3, state: 'failed' });
    send({ ...done, seq: 4 });
    expect(owner()).toBeNull();
    expect(useAppStore.getState().turnByTask[taskId]?.turnId).toBe('turn-a');
    const stale = select();
    await select();
    old.resolve(valid);
    await stale;
    send({ ...done, seq: 3 });
    expect(owner()).toBeUndefined();
    await select();
    expect(owner()).toBe(row);
    const missing = select();
    expect(owner()).toBeUndefined();
    failed.reject(new Error('synthetic'));
    await missing;
    expect(owner()).toBeUndefined();
  });

  function runningCommand(taskId: string, turnId: string) {
    return {
      taskId,
      turnId,
      id: 'cmd',
      callId: 'call',
      specDigest: 'a'.repeat(64),
      executable: 'fixture',
      argv: [],
      cwd: '/',
      envDelta: {},
      purpose: 'fixture',
      risk: 'low' as const,
      state: 'running' as const,
      pid: 123,
      exitCode: null,
      signal: null,
      outputBytes: 8,
      truncated: false,
      createdAt,
      startedAt: createdAt,
      finishedAt: null,
    };
  }

  it('recovers the current Provider round across gaps and a failed stop without inferring from old text', async () => {
    const taskId = 'task-a',
      turnId = 'turn-a';
    const saved = snapshot(9);
    saved.activeTurn!.progress = { round: 2, phase: 'waiting' };
    const { subscriptions, cancel } = harness([
      Promise.resolve(snapshot(1)),
      Promise.resolve(saved),
    ]);
    await useAppStore.getState().selectTask(taskId);
    const first = subscriptions[0]!.listener;
    const announcement = () => useAppStore.getState().stageAnnouncement;
    const base = { type: 'turn.progress', taskId, turnId } as const;
    const operation = {
      phase: 'operation',
      round: 1,
      id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      kind: 'read',
    } as const;
    first({ ...base, seq: 2, progress: { round: 1, phase: 'waiting' } });
    expect(announcement()).toBe('応答待ち');
    first({ ...base, seq: 3, progress: { round: 1, phase: 'generating' } });
    expect(announcement()).toBe('回答を生成中');
    first({ ...base, seq: 4, progress: { ...operation, state: 'requested' } });
    expect(announcement()).toBe('操作を要求中');
    first({ ...base, seq: 5, progress: { ...operation, state: 'starting' } });
    expect(announcement()).toBe('開始待ち');
    first({ ...base, seq: 6, progress: { ...operation, state: 'running' } });
    expect(announcement()).toBe('ファイルを読み取り中');
    first(delta(9, 'gap'));
    await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
    expect(announcement()).toBe('応答待ち');
    const second = subscriptions[1]!.listener;
    first({ ...base, seq: 10, progress: { ...operation, state: 'running' } });
    second({ ...base, seq: 10, progress: { ...operation, state: 'running' } });
    expect(announcement()).toBe('応答待ち');
    const pending = deferred<void>();
    cancel.mockReturnValueOnce(pending.promise);
    const stop = useAppStore.getState().cancelActiveTurn(taskId);
    second({ ...base, seq: 11, progress: { round: 2, phase: 'generating' } });
    expect(announcement()).toBe('停止しています…');
    pending.reject(new Error('synthetic rejection'));
    await stop;
    expect(announcement()).toBe('回答を生成中');
    second({ type: 'stage.changed', taskId, turnId, seq: 12, stage: 'synthesizing' });
    expect(announcement()).toBe(STAGE_LABEL.synthesizing);
  });

  it('does not revive a pending Provider operation when the approval response beats the event and stopping fails', async () => {
    const taskId = 'task-a',
      turnId = 'turn-a';
    const h = harness([Promise.resolve(snapshot(1))]);
    const approval = lateApproval(taskId, turnId);
    const resolved = { ...approval, state: 'resolved' as const, decision: 'deny' as const };
    Object.assign(window.sprintCoder!, { approvals: { resolve: async () => resolved } });
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    send({
      type: 'turn.progress',
      taskId,
      turnId,
      seq: 2,
      progress: {
        phase: 'operation',
        round: 1,
        kind: 'read',
        state: 'requested',
        id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      },
    });
    send({ type: 'approval.requested', seq: 3, taskId, turnId, approvalId: approval.id, approval });
    const pending = deferred<void>();
    h.cancel.mockReturnValueOnce(pending.promise);
    const stop = useAppStore.getState().cancelActiveTurn(taskId);
    await useAppStore.getState().resolveApproval(taskId, approval.id, 'deny');
    send({
      type: 'approval.resolved',
      seq: 4,
      taskId,
      turnId,
      approvalId: approval.id,
      decision: 'deny',
      approval: resolved,
    });
    send({ type: 'turn.progress', taskId, turnId, seq: 5, progress: { phase: 'idle', round: 1 } });
    expect(useAppStore.getState().stageAnnouncement).toBe('停止しています…');
    pending.reject(new Error('synthetic rejection'));
    await expect(stop).resolves.toBe(false);
    expect(useAppStore.getState().approvalsByTask[taskId]).toEqual([]);
    expect(useAppStore.getState().stageAnnouncement).toBe('処理中');
  });

  it.each(['empty', 'failed'] as const)(
    'keeps a restored Provider command neutral on a %s listing until its matching start',
    async (mode) => {
      const taskId = 'task-a',
        turnId = 'turn-a';
      const command = {
        ...runningCommand(taskId, turnId),
        id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      };
      const saved = snapshot(4);
      saved.activeTurn!.progress = {
        phase: 'operation',
        round: 1,
        id: command.id,
        kind: 'command',
        state: 'starting',
      };
      const h = harness([Promise.resolve(snapshot(1)), Promise.resolve(saved)]);
      await useAppStore.getState().selectTask(taskId);
      const send = h.subscriptions[0]!.listener;
      send({ type: 'turn.progress', taskId, turnId, seq: 2, progress: saved.activeTurn!.progress });
      const announcement = () => useAppStore.getState().stageAnnouncement;
      expect(announcement()).toBe('開始待ち');
      Object.assign(window.sprintCoder!, {
        commands: {
          list: async () => {
            if (mode === 'failed') throw new Error('unavailable');
            return [];
          },
          outputTail: async () => ({ items: [] }),
        },
      });
      send(delta(4, 'missing'));
      await vi.waitFor(() => expect(h.subscriptions).toHaveLength(2));
      const restored = h.subscriptions[1]!.listener;
      expect(announcement()).toBe('処理中');
      restored({
        type: 'command.started',
        taskId,
        turnId,
        seq: 5,
        command: { ...command, id: 'other' },
      });
      expect(announcement()).toBe('処理中');
      restored({ type: 'command.started', taskId, turnId, seq: 6, command });
      expect(announcement()).toBe('コマンドを実行中');
      restored({
        type: 'turn.progress',
        taskId,
        turnId,
        seq: 7,
        progress: { round: 1, phase: 'idle' },
      });
      expect(announcement()).toBe('処理中');
      restored({ type: 'stage.changed', taskId, turnId, seq: 8, stage: 'synthesizing' });
      expect(announcement()).toBe(STAGE_LABEL.synthesizing);
    },
  );

  it('invalidates an old read on a failed Provider snapshot, then resumes only from fresh evidence', async () => {
    const taskId = 'task-a',
      turnId = 'turn-a';
    const missing = deferred<TurnSnapshot>();
    const h = harness([Promise.resolve(snapshot(1)), missing.promise]);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const operation = {
      phase: 'operation',
      round: 1,
      kind: 'read',
      state: 'running',
      id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
    } as const;
    send({ type: 'turn.progress', taskId, turnId, seq: 2, progress: operation });
    expect(useAppStore.getState().stageAnnouncement).toBe('ファイルを読み取り中');
    send(delta(5, 'gap'));
    missing.reject(new Error('synthetic snapshot failure'));
    await vi.waitFor(() => expect(h.subscriptions).toHaveLength(2));
    expect(useAppStore.getState().stageAnnouncement).toBe('処理中');
    h.subscriptions[1]!.listener({
      type: 'turn.progress',
      taskId,
      turnId,
      seq: 3,
      progress: { round: 2, phase: 'waiting' },
    });
    expect(useAppStore.getState().stageAnnouncement).toBe('応答待ち');
  });

  it.each([
    ['persisted terminal, newer cached output', true],
    ['live terminal, equal output sequence', false],
  ])('preserves command completion on task reselection: %s', async (_, persistedTerminal) => {
    const taskId = 'task-a';
    const turnId = 'turn-a';
    const running = runningCommand(taskId, turnId);
    const ended = { ...running, state: 'exited' as const, finishedAt: createdAt, exitCode: 0 };
    const select = useAppStore.getState().selectTask;
    const h = harness([
      Promise.resolve(snapshot(7)),
      Promise.resolve(snapshot(0)),
      Promise.resolve(snapshot(8)),
    ]);
    let restored = false;
    Object.assign(window.sprintCoder!, {
      commands: {
        list: async (id: string) =>
          id === taskId ? [restored && persistedTerminal ? ended : running] : [],
        outputTail: async () => {
          if (restored && persistedTerminal) throw new Error('output unavailable');
          return { items: [{ seq: 3, stream: 'stdout', text: 'fixture\n' }] };
        },
      },
    });
    await select(taskId);
    if (!persistedTerminal) {
      h.subscriptions[0]!.listener({
        type: 'command.completed',
        taskId,
        turnId,
        seq: 8,
        command: ended,
      });
    }
    await select('task-b');
    restored = true;
    await select(taskId);
    const [card] = useAppStore.getState().commandsByTask[taskId]!;
    expect(card?.command).toMatchObject({ state: 'exited', exitCode: 0, finishedAt: createdAt });
    expect(card?.tail).toMatchObject({ lastOutputSeq: 3, lines: [{ text: 'fixture' }] });
  });

  function canceledHistory() {
    const content = '前置き説明\n\n通知';
    const taskId = 'task-a';
    const turnId = 'turn-a';
    const row = {
      id: 'reply',
      taskId,
      turnId,
      author: 'assistant' as const,
      content,
      attachments: [],
      createdAt,
    };
    const order = {
      taskId,
      turnId,
      throughSeq: 3,
      parts: [
        { kind: 'text' as const, messageId: row.id, seq: 2, length: 5 },
        { kind: 'command' as const, commandId: 'cmd', seq: 3 },
      ],
      conclusion: {
        kind: 'cancel' as const,
        messageId: row.id,
        seq: 4,
        contentSha256: createHash('sha256').update(content, 'utf16le').digest('hex'),
      },
    };
    const saved = {
      ...snapshot(5),
      activeTurn: null,
      knownTurnIds: [turnId],
      terminalTurns: [],
      displayOrders: [order],
    };
    return { row, order, saved, taskId, turnId };
  }

  it('binds a cancellation to the exact second read without modifying the displayed row', async () => {
    const { row, order, saved, taskId, turnId } = canceledHistory();
    const { contentSha256, ...legacy } = order.conclusion;
    const cases = [
      { answer: row, snapshot: saved, valid: true },
      { answer: { ...row, content: '差替え説明\n\n通知' }, snapshot: saved },
      { answer: { ...row, content: '前置き説明\n\n変更' }, snapshot: saved },
      { answer: { ...row, content: '前置き説明\r\n通知' }, snapshot: saved },
      { answer: { ...row, workContent: '' }, snapshot: saved },
      { answer: { ...row, id: 'other' }, snapshot: saved },
      { answer: row, snapshot: { ...saved, displayOrders: [{ ...order, conclusion: legacy }] } },
      { answer: row, snapshot: { ...saved, displayOrders: [order, order] } },
      { answer: row, snapshot: { ...saved, lastSeq: 3 } },
      { answer: row, snapshot: saved, valid: true },
    ];
    expect(contentSha256).toHaveLength(64);
    const h = harness(cases.map((c) => Promise.resolve(c.snapshot)));
    for (const item of cases) {
      vi.mocked(window.sprintCoder!.tasks.messages).mockResolvedValueOnce([item.answer]);
      await useAppStore.getState().selectTask(taskId);
      const state = useAppStore.getState();
      expect(state.messagesByTask[taskId]?.[0]).toBe(item.answer);
      expect(state.displayOrdersByTask[taskId]?.get(turnId)).toBe(item.valid ? order : undefined);
      expect(state.terminalTurnsByTask[taskId]?.get(turnId)).toBeUndefined();
      expect(h.subscriptions.at(-1)?.afterSeq).toBe(item.snapshot.lastSeq);
    }
  });

  it('drops a cached cancellation before switching back, even while the snapshot is pending', async () => {
    const { row, order, saved, taskId, turnId } = canceledHistory();
    const pending = deferred<TurnSnapshot>();
    harness([Promise.resolve(saved), Promise.resolve(snapshot(0)), pending.promise]);
    vi.mocked(window.sprintCoder!.tasks.messages)
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const select = useAppStore.getState().selectTask;
    const current = () => useAppStore.getState().displayOrdersByTask[taskId]?.get(turnId);
    await select(taskId);
    await select('task-b');
    expect(current()).toBe(order);
    const returning = select(taskId);
    const pendingOrder = current();
    pending.resolve(saved);
    await returning;
    expect(pendingOrder).toBeUndefined();
    expect(current()).toBe(order);
  });

  it('drops a verified cancellation when the same Task message read fails', async () => {
    const { row, order, saved, taskId, turnId } = canceledHistory();
    harness([Promise.resolve(saved), Promise.resolve(saved)]);
    vi.mocked(window.sprintCoder!.tasks.messages)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error('messages unavailable'));
    const select = useAppStore.getState().selectTask;
    await select(taskId);
    const refresh = select(taskId);
    const pending = useAppStore.getState();
    await refresh;
    expect(pending.displayOrdersByTask[taskId]?.get(turnId)).toBe(order);
    const state = useAppStore.getState();
    expect(state.messagesByTask[taskId]).toEqual([row]);
    expect(state.displayOrdersByTask[taskId]?.get(turnId)).toBeUndefined();
  });

  it.each(['missing', 'rejected', 'replaced', 'changed', 'reselected'])(
    'does not commit a stale or unverifiable cancellation (%s)',
    async (mode) => {
      const { row, saved, taskId, turnId } = canceledHistory();
      const h = harness([Promise.resolve(saved), Promise.resolve(snapshot(10))]);
      const rows = [row];
      const original = row.content;
      vi.mocked(window.sprintCoder!.tasks.messages).mockResolvedValueOnce(rows);
      const pending = deferred<ArrayBuffer>();
      const started = deferred<void>();
      const digest = vi.fn(() => {
        started.resolve();
        return pending.promise;
      });
      vi.stubGlobal('crypto', mode === 'missing' ? {} : { subtle: { digest } });
      const first = useAppStore.getState().selectTask(taskId);
      if (mode !== 'missing') {
        await started.promise;
        expect(useAppStore.getState().displayOrdersByTask[taskId]?.get(turnId)).toBeUndefined();
        if (mode === 'reselected') await useAppStore.getState().selectTask(taskId);
        if (mode === 'replaced') rows[0] = { ...row };
        if (mode === 'changed') row.content = '差替え説明\n\n通知';
        if (mode === 'rejected') pending.reject(new Error('digest unavailable'));
        else
          pending.resolve(
            Uint8Array.from(createHash('sha256').update(original, 'utf16le').digest()).buffer,
          );
      }
      await first;
      const state = useAppStore.getState();
      expect(state.displayOrdersByTask[taskId]?.get(turnId)).toBeUndefined();
      expect(h.subscriptions).toHaveLength(1);
      expect(h.subscriptions[0]?.afterSeq).toBe(mode === 'reselected' ? 10 : 5);
      expect(state.messagesByTask[taskId]).toEqual(mode === 'reselected' ? [] : rows);
    },
  );

  it('keeps the oldest confirmed answer beyond the bounded diagnostic lists', async () => {
    const taskId = 'task-a';
    const answers = Array.from({ length: 4097 }, (_, n) => ({
      taskId,
      turnId: 'turn-' + n,
      id: 'message-' + n,
      author: 'assistant' as const,
      content: 'text',
      attachments: [],
      createdAt,
    }));
    const saved = {
      ...snapshot(20000),
      activeTurn: null,
      knownTurnIds: answers.map((row) => row.turnId),
      terminalTurns: answers.map((row) => ({
        turnId: row.turnId,
        state: 'completed' as const,
        assistantMessageId: row.id,
      })),
    };
    harness([Promise.resolve(saved)]);
    vi.mocked(window.sprintCoder!.tasks.messages).mockResolvedValue(answers);
    await useAppStore.getState().selectTask(taskId);
    const owners = useAppStore.getState().terminalTurnsByTask[taskId]!;
    expect(owners.size).toBe(4097);
    expect(owners.get('turn-0')).toBe(answers[0]);
    expect(owners.get('turn-4096')).toBe(answers[4096]);
  });

  it('keeps explicit Skills on follow-up messages and after the draft arrives', async () => {
    const creator = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'skill-creator', digest: 'a'.repeat(64) },
    };
    const ordinary = {
      kind: 'chat' as const,
      ref: { source: 'created' as const, skillId: 'review', digest: 'b'.repeat(64) },
    };
    const start = vi.fn().mockResolvedValue({});
    const selection = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      sprintCoder: { tasks: {}, turns: { start }, skills: { setDraftSelection: selection } },
    });
    useAppStore.setState({
      skillSelectionByTask: { 'task-a': [creator, ordinary] },
      draftByTask: { 'task-a': '' },
    });
    await useAppStore.getState().startTurn('task-a', 'Skill作成を始める');
    await useAppStore.getState().startTurn('task-a', 'レビューに使います');
    expect(start.mock.calls.map(([call]) => call.skills)).toEqual([
      [creator, ordinary],
      [creator, ordinary],
    ]);
    expect(selection).not.toHaveBeenCalled();
    useAppStore.setState({ draftByTask: { 'task-a': '次の質問 $skill-creator' } });
    handleTurnEvent(
      'task-a',
      {
        type: 'skill.draft.created',
        taskId: 'task-a',
        turnId: 'turn-a',
        seq: 1,
        draft: {
          id: 'draft-a',
          skillId: 'review',
          name: 'Review',
          kind: 'chat',
          description: 'Review',
          digest: 'c'.repeat(64),
          files: [{ path: 'SKILL.md', content: '# Review' }],
          createdAt,
          updatedAt: createdAt,
        },
      },
      useAppStore.setState,
    );
    expect(useAppStore.getState().skillSelectionByTask['task-a']).toEqual([creator, ordinary]);
    expect(useAppStore.getState().draftByTask['task-a']).toBe('次の質問 $skill-creator');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([true, false])(
    'recovers the first Runtime stage across a gap and a failed stop (starting=%s)',
    async (runtimeStarting) => {
      const taskId = 'task-a',
        turnId = 'turn-a';
      const initial = { ...snapshot(0), activeTurn: null, queued: [] };
      const saved: TurnSnapshot = {
        ...snapshot(3),
        activeTurn: {
          turnId,
          stage: 'understanding',
          runtimeStarting,
          startedAtEpochMs: startedAt,
          messageId: null,
          streamedText: '',
        },
      };
      const { subscriptions, cancel } = harness([Promise.resolve(initial), Promise.resolve(saved)]);
      await useAppStore.getState().selectTask(taskId);
      const send = subscriptions[0]!.listener;
      send(accepted(taskId, turnId));
      const announcement = () => useAppStore.getState().stageAnnouncement;
      expect(announcement()).toBe('Runtime起動待ち');
      send({ type: 'queue.changed', taskId, seq: 3, queued: saved.queued });
      await vi.waitFor(() => expect(subscriptions).toHaveLength(2));
      const expected = runtimeStarting ? 'Runtime起動待ち' : STAGE_LABEL.understanding;
      expect(useAppStore.getState().turnByTask[taskId]).toMatchObject({ turnId, runtimeStarting });
      expect(announcement()).toBe(expected);

      cancel.mockRejectedValueOnce(new Error('synthetic cancellation failure'));
      await expect(useAppStore.getState().cancelActiveTurn(taskId)).resolves.toBe(false);
      expect(announcement()).toBe(expected);

      const stopAndSend = vi.fn().mockRejectedValueOnce(new Error('synthetic stop failure'));
      Object.assign(window.sprintCoder!.turns, { stopAndSend });
      await expect(useAppStore.getState().stopAndSend(taskId, 'next')).resolves.toMatchObject({
        completed: false,
      });
      expect(stopAndSend).toHaveBeenCalledOnce();
      expect(announcement()).toBe(expected);
      if (runtimeStarting) {
        subscriptions[1]!.listener({
          type: 'stage.changed',
          taskId,
          turnId,
          seq: 4,
          stage: 'understanding',
        });
        expect(useAppStore.getState().turnByTask[taskId]?.runtimeStarting).toBe(false);
        expect(announcement()).toBe(STAGE_LABEL.understanding);
      }
    },
  );

  it('uses the persisted acceptance time even when delivery arrives much later', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(startedAt + 60_000);
    const initial = { ...snapshot(0), activeTurn: null, queued: [] };
    const liveSnapshot = {
      ...snapshot(1),
      activeTurn: {
        ...snapshot(1).activeTurn!,
        stage: 'understanding' as const,
        messageId: null,
        streamedText: '',
      },
      queued: [],
    };
    const h = harness([Promise.resolve(initial), Promise.resolve(liveSnapshot)]);
    await useAppStore.getState().selectTask('task-a');
    h.subscriptions[0]!.listener(accepted('task-a', 'turn-a'));
    expect(useAppStore.getState().turnByTask['task-a']?.startedAt).toBe(startedAt);
    expect(useAppStore.getState().turnByTask['task-a']?.runtimeStarting).toBe(true);
    await useAppStore.getState().selectTask('task-a');
    expect(useAppStore.getState().turnByTask['task-a']).toMatchObject({
      startedAt,
      runtimeStarting: false,
    });
  });

  it.each([
    ['terminal', ''],
    ['exited', STAGE_LABEL.executing],
    ['running', 'コマンドを実行中'],
    ['canceling', '停止しています…'],
    ['different turn', STAGE_LABEL.executing],
    ['missing from list', STAGE_LABEL.executing],
  ] as const)(
    'reconciles the live announcement after a same-task sequence gap: %s',
    async (outcome, expected) => {
      const taskId = 'task-a';
      const turnId = 'turn-a';
      const command = runningCommand(taskId, turnId);
      const recovered = deferred<TurnSnapshot>();
      const h = harness([Promise.resolve(snapshot(1)), recovered.promise]);
      await useAppStore.getState().selectTask(taskId);
      const first = h.subscriptions[0]!;
      first.listener({ type: 'command.started', taskId, turnId, seq: 2, command });
      expect(useAppStore.getState().stageAnnouncement).toBe('コマンドを実行中');

      const failure = deferred<void>();
      h.cancel.mockReturnValueOnce(failure.promise);
      const stopping = outcome === 'canceling' && useAppStore.getState().cancelActiveTurn(taskId);
      const restored =
        outcome === 'terminal' || outcome === 'exited' || stopping
          ? { ...command, state: 'exited' as const, finishedAt: createdAt, exitCode: 0 }
          : command;
      Object.assign(window.sprintCoder!, {
        commands: {
          list: async () => (outcome === 'missing from list' ? [] : [restored]),
          outputTail: async () => ({ items: [] }),
        },
      });
      first.listener({ type: 'queue.changed', taskId, seq: 5, queued: [] });
      expect(first.unsubscribe).toHaveBeenCalledOnce();
      const next = snapshot(5, outcome === 'different turn' ? 'new-turn' : turnId);
      recovered.resolve({
        ...next,
        activeTurn: outcome === 'terminal' ? null : next.activeTurn,
        queued: [],
      });
      await vi.waitFor(() => expect(h.subscriptions).toHaveLength(2));
      expect(h.subscriptions[1]!.afterSeq).toBe(5);
      const state = useAppStore.getState();
      expect(state.commandsByTask[taskId]?.[0]?.command.state).toBe(restored.state);
      expect(state.turnByTask[taskId]?.turnId).toBe(
        outcome === 'terminal' ? undefined : next.activeTurn!.turnId,
      );
      expect(state.stageAnnouncement).toBe(expected);
      if (stopping) {
        failure.reject(new Error('synthetic cancellation failure'));
        await expect(stopping).resolves.toBe(false);
        expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.executing);
      }
    },
  );

  it.each(['empty', 'failed'] as const)(
    'keeps cached output without reviving command progress when the list read is %s',
    async (result) => {
      const taskId = 'task-a';
      const turnId = 'turn-a';
      const command = runningCommand(taskId, turnId);
      const h = harness([1, 5, 13].map((seq) => Promise.resolve(snapshot(seq))));
      const select = () => useAppStore.getState().selectTask(taskId);
      const running = () => {
        const state = useAppStore.getState();
        return hasRunningCommand(state.turnByTask[taskId], state.commandsByTask[taskId]);
      };
      const announcement = () => useAppStore.getState().stageAnnouncement;
      await select();
      const first = h.subscriptions[0]!.listener;
      const start = { type: 'command.started' as const, taskId, turnId, seq: 2, command };
      first(start);
      first({
        type: 'command.output',
        taskId,
        turnId,
        seq: 3,
        commandId: command.id,
        outputSeq: 1,
        stream: 'stdout',
        text: 'old',
        byteLength: 3,
      });
      expect(running()).toBe(true);
      const list = vi.fn().mockResolvedValue([command]);
      if (result === 'failed') list.mockRejectedValueOnce(new Error('list unavailable'));
      else list.mockResolvedValueOnce([]);
      Object.assign(window.sprintCoder!, {
        commands: { list, outputTail: async () => ({ items: [] }) },
      });
      first({ type: 'queue.changed', taskId, seq: 5, queued: [] });
      await vi.waitFor(() => expect(h.subscriptions).toHaveLength(2));
      const send = h.subscriptions[1]!.listener;
      expect(announcement()).toBe(STAGE_LABEL.executing);
      expect.soft(running()).toBe(false);
      send({ type: 'stage.changed', taskId, turnId, seq: 6, stage: 'synthesizing' });
      expect.soft(announcement()).toBe(STAGE_LABEL.synthesizing);
      h.cancel.mockRejectedValueOnce(new Error('stop failed'));
      await expect(useAppStore.getState().cancelActiveTurn(taskId)).resolves.toBe(false);
      expect.soft(announcement()).toBe(STAGE_LABEL.synthesizing);

      first(start);
      send({ ...start, seq: 7 });
      expect.soft(running()).toBe(false);
      const other = { ...command, id: 'other', callId: 'new-call' };
      send({ ...start, seq: 8, command: other });
      expect(announcement()).toBe('コマンドを実行中');
      send({
        type: 'command.completed',
        taskId,
        turnId,
        seq: 9,
        command: { ...other, state: 'exited', finishedAt: createdAt, exitCode: 0 },
      });
      send({ ...start, seq: 10, command: other });
      expect.soft(announcement()).toBe(STAGE_LABEL.synthesizing);
      expect.soft(running()).toBe(false);
      await select();
      expect(running()).toBe(true);
      expect(announcement()).toBe('コマンドを実行中');
      const [card] = useAppStore.getState().commandsByTask[taskId]!;
      expect(card?.command).toEqual(command);
      expect(card?.tail.lastOutputSeq).toBe(1);
    },
  );

  it('deduplicates through the actual listener and recovers a gap before applying any suffix', async () => {
    const recovered = deferred<TurnSnapshot>();
    const h = harness([Promise.resolve(snapshot(4)), recovered.promise]);
    await useAppStore.getState().selectTask('task-a');
    const first = h.subscriptions[0]!;
    expect(first.afterSeq).toBe(4);
    first.listener(delta(5, '+five'));
    const once = useAppStore.getState().turnByTask['task-a'];
    first.listener(delta(5, '+duplicate'));
    first.listener({ type: 'queue.changed', taskId: 'task-a', seq: 4, queued: [] });
    expect(useAppStore.getState().turnByTask['task-a']).toBe(once);
    expect(useAppStore.getState().queuedByTask['task-a']).toEqual(snapshot(4).queued);
    first.listener(delta(7, '+gap-must-not-append'));
    expect(useAppStore.getState().lastSeqByTask['task-a']).toBe(5);
    expect(first.unsubscribe).toHaveBeenCalledOnce();
    recovered.resolve(snapshot(7, 'turn-a', 'canonical-seven'));
    await vi.waitFor(() => expect(h.subscriptions).toHaveLength(2));
    expect(h.subscriptions[1]!.afterSeq).toBe(7);
    h.subscriptions[1]!.listener(delta(8, '+eight'));
    expect(useAppStore.getState().turnByTask['task-a']?.streamingContent).toBe(
      'canonical-seven+eight',
    );
    expect(useAppStore.getState().queuedByTask['task-a']).toEqual(snapshot(7).queued);
  });

  it('ignores a previous Task listener after switching and keeps each Task projection separate', async () => {
    const h = harness([Promise.resolve(snapshot(2)), Promise.resolve(snapshot(20, 'turn-b', 'B'))]);
    await useAppStore.getState().selectTask('task-a');
    const previous = h.subscriptions[0]!;
    await useAppStore.getState().selectTask('task-b');
    previous.listener(delta(3, '+stale'));
    h.subscriptions[1]!.listener(delta(21, '+live', 'task-b', 'turn-b'));
    expect(previous.unsubscribe).toHaveBeenCalledOnce();
    expect(useAppStore.getState().turnByTask['task-a']?.streamingContent).toBe('saved');
    expect(useAppStore.getState().turnByTask['task-b']?.streamingContent).toBe('B+live');
    expect(useAppStore.getState().lastSeqByTask).toEqual({ 'task-a': 2, 'task-b': 21 });
  });

  it.each([false, true])(
    'rejects older snapshot/queue/lastSeq when reselection crosses B=%s',
    async (viaB) => {
      const older = deferred<TurnSnapshot>();
      const h = harness([
        older.promise,
        ...(viaB ? [Promise.resolve(snapshot(20, 'turn-b'))] : []),
        Promise.resolve(snapshot(10, 'new-a', 'new')),
      ]);
      const pending = useAppStore.getState().selectTask('task-a');
      if (viaB) await useAppStore.getState().selectTask('task-b');
      await useAppStore.getState().selectTask('task-a');
      h.subscriptions.at(-1)!.listener(delta(11, '+live', 'task-a', 'new-a'));
      h.subscriptions.at(-1)!.listener({
        type: 'stage.changed',
        taskId: 'task-a',
        turnId: 'new-a',
        seq: 12,
        stage: 'planning',
      });
      const current = useAppStore.getState().turnByTask['task-a'];
      older.resolve(snapshot(3, 'old-a', 'obsolete'));
      await pending;
      expect(useAppStore.getState().turnByTask['task-a']).toBe(current);
      expect(current?.streamingContent).toBe('new+live');
      expect(useAppStore.getState().queuedByTask['task-a']).toEqual(snapshot(10).queued);
      expect(useAppStore.getState().lastSeqByTask['task-a']).toBe(12);
      expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
      expect(h.subscriptions).toHaveLength(viaB ? 2 : 1);
    },
  );

  it('restores cancel failure from the current streamed object, never the pre-request snapshot', async () => {
    const h = harness([Promise.resolve(snapshot(2))]);
    await useAppStore.getState().selectTask('task-a');
    const failed = deferred<void>();
    h.cancel.mockReturnValueOnce(failed.promise);
    const request = useAppStore.getState().cancelActiveTurn('task-a');
    h.subscriptions[0]!.listener(delta(3, '+during-cancel'));
    failed.reject(new Error('synthetic cancellation failure'));
    await request;
    expect(useAppStore.getState().turnByTask['task-a']).toMatchObject({
      status: 'running',
      streamingContent: 'saved+during-cancel',
    });
  });

  it('preserves old failure reasons and applies a live Turn completion', async () => {
    const h = harness([
      Promise.resolve({
        ...snapshot(2),
        turnFailures: [{ turnId: 'old-turn', reason: 'api_timeout' }],
        latestFailedTurnId: 'old-turn',
      }),
    ]);
    await useAppStore.getState().selectTask('task-a');
    expect(useAppStore.getState().turnFailuresByTask['task-a']).toEqual({
      'old-turn': 'api_timeout',
    });
    expect(useAppStore.getState().latestFailedTurnIdByTask['task-a']).toBe('old-turn');
    h.subscriptions[0]!.listener({
      type: 'turn.completed',
      taskId: 'task-a',
      turnId: 'turn-a',
      seq: 3,
      state: 'failed',
      failureReason: 'cli_credentials',
      diff: [],
    });
    expect(useAppStore.getState().turnFailuresByTask['task-a']).toEqual({
      'old-turn': 'api_timeout',
      'turn-a': 'cli_credentials',
    });
    expect(useAppStore.getState().latestFailedTurnIdByTask['task-a']).toBe('turn-a');
  });

  it('keeps a cached failure identity unavailable when the replacement snapshot fails', async () => {
    const replacement = deferred<TurnSnapshot>();
    harness([
      Promise.resolve({ ...snapshot(2), latestFailedTurnId: 'cached-failure' }),
      replacement.promise,
    ]);
    await useAppStore.getState().selectTask('task-a');
    expect(useAppStore.getState().latestFailedTurnIdByTask['task-a']).toBe('cached-failure');
    const reselected = useAppStore.getState().selectTask('task-a');
    expect(useAppStore.getState().latestFailedTurnIdByTask['task-a']).toBeUndefined();
    replacement.reject(new Error('synthetic snapshot failure'));
    await reselected;
    expect(useAppStore.getState().loadingMessages).toBe(false);
    expect(useAppStore.getState().latestFailedTurnIdByTask['task-a']).toBeUndefined();
  });

  it('keeps a card withdrawn unanswered in the history, and records a stopped Turn (issue #1285)', async () => {
    const h = harness([Promise.resolve({ ...snapshot(2), canceledTurnIds: ['old-turn'] })]);
    await useAppStore.getState().selectTask('task-a');
    expect(useAppStore.getState().canceledTurnIdsByTask['task-a']).toEqual(['old-turn']);
    const withdrawn = {
      id: 'approval-1',
      taskId: 'task-a',
      turnId: 'turn-a',
      callId: 'call-1',
      state: 'canceled' as const,
      decision: null,
      revision: 1,
      policyEpoch: 1,
      toolName: 'run_command',
      reason: 'Tool requests shell.execute',
      target: 'desktop-control',
      impact: 'execute',
      execution: 'desktop-control launch',
      risk: 'medium' as const,
      capability: 'shell.execute' as const,
      challenge: 'redacted',
      createdAt,
      expiresAt: createdAt,
    };
    const listener = h.subscriptions[0]!.listener;
    listener({
      type: 'approval.canceled',
      taskId: 'task-a',
      turnId: 'turn-a',
      seq: 3,
      approvalId: withdrawn.id,
      approval: withdrawn,
    });
    expect(useAppStore.getState().approvalsByTask['task-a'] ?? []).toEqual([]);
    expect(useAppStore.getState().approvalHistoryByTask['task-a']).toEqual([withdrawn]);
    // A Turn that ended on its own is not recorded as stopped.
    expect(useAppStore.getState().canceledTurnIdsByTask['task-a']).toEqual(['old-turn']);
    listener({
      type: 'turn.completed',
      taskId: 'task-a',
      turnId: 'turn-a',
      seq: 4,
      state: 'canceled',
      diff: [],
    });
    expect(useAppStore.getState().canceledTurnIdsByTask['task-a']).toEqual(['old-turn', 'turn-a']);
  });

  it.each(['idle', 'queued', 'early', 'mid'])(
    'converges when A→B→A reads a newer reply and command list (snapshot: %s)',
    async (cut) => {
      const future = cut === 'idle' || cut === 'queued';
      const early = cut !== 'mid';
      const taskId = 'task-a',
        turnId = 'turn-a';
      const saved: TurnSnapshot = {
        ...snapshot(4),
        displayOrders: [
          {
            taskId,
            turnId,
            throughSeq: 4,
            parts: [
              { kind: 'text', seq: 3, messageId: 'reply', length: 5 },
              { kind: 'command', seq: 4, commandId: 'first' },
            ],
          },
        ],
      };
      const h = harness([
        Promise.resolve(snapshot(1)),
        Promise.resolve(snapshot(2, 'b')),
        Promise.resolve(
          early
            ? {
                ...saved,
                lastSeq: future ? (cut === 'idle' ? 1 : 0) : 2,
                displayOrders: [],
                knownTurnIds: future ? (cut === 'idle' ? [] : ['previous']) : [turnId],
                activeTurn: future
                  ? cut === 'idle'
                    ? null
                    : {
                        ...saved.activeTurn!,
                        turnId: 'previous',
                        messageId: null,
                        streamedText: '',
                      }
                  : { ...saved.activeTurn!, messageId: null, streamedText: '' },
              }
            : saved,
        ),
      ]);
      const select = useAppStore.getState().selectTask;
      await select(taskId);
      await select('task-b');
      const user = {
        taskId,
        turnId,
        id: 'user',
        author: 'user' as const,
        content: 'request',
        createdAt,
        attachments: [],
      };
      const message = {
        ...user,
        id: 'reply',
        author: 'assistant' as const,
        content: 'end',
        workContent: 'saved+more',
      };
      const extra = { ...user, id: 'extra', content: 'later' };
      const command = {
        taskId,
        turnId,
        id: 'second',
        callId: 'two',
        specDigest: 'a'.repeat(64),
        executable: 'two',
        argv: [],
        cwd: '/',
        envDelta: {},
        purpose: 'two',
        risk: 'low' as const,
        state: 'canceled' as const,
        pid: null,
        exitCode: null,
        signal: null,
        outputBytes: 3,
        truncated: false,
        createdAt,
        startedAt: createdAt,
        finishedAt: createdAt,
      };
      Object.assign(window.sprintCoder!, {
        tasks: { messages: async () => [user, message, extra] },
        commands: {
          list: async () => [command, { ...command, id: 'first', callId: 'one' }],
          outputTail: async () => ({ items: [] }),
        },
      });
      await select(taskId);
      const view = () => {
        const state = useAppStore.getState();
        const current = state.turnByTask[taskId];
        const result = timelineOrder(
          taskId,
          state.messagesByTask[taskId]!,
          state.commandsByTask[taskId]!,
          state.displayOrdersByTask[taskId],
          current?.status === 'running' ? current : undefined,
          state.awaitingTurnIdsByTask?.[taskId],
        );
        expect(result.live).toEqual([]);
        expect(result.afterRequest.size).toBe(0);
        expect(result.workByRequest.size).toBe(0);
        return result.byReply
          .get('reply')
          ?.map((item) => (item.kind === 'command' ? item.card.command.id : item.content));
      };
      const send = h.subscriptions[2]!.listener;
      if (future) {
        expect(view()).toEqual([]);
        if (cut === 'queued') {
          send({
            type: 'turn.completed',
            taskId,
            turnId: 'previous',
            seq: 1,
            state: 'completed',
            diff: [],
          });
          expect(view()).toEqual([]);
        }
        send({ type: 'turn.accepted', taskId, turnId, seq: 2, userMessage: user });
      }
      if (early) {
        expect(view()).toEqual([]);
        send(delta(3, 'saved'));
        expect(view()).toEqual(['saved']);
        send({
          type: 'command.started',
          taskId,
          turnId,
          seq: 4,
          command: { ...command, id: 'first', callId: 'one', state: 'running', finishedAt: null },
        });
      }
      expect(view()).toEqual(['saved', 'first']);
      h.subscriptions[0]!.listener(delta(5, 'stale'));
      send(delta(5, 'wrong-task', 'task-b'));
      send(delta(5, '+more'));
      expect(view()).toEqual(['saved', 'first', '+more']);
      const start: TurnEvent = {
        type: 'command.started',
        taskId,
        turnId,
        seq: 6,
        command: { ...command, state: 'running', finishedAt: null },
      };
      send(start);
      send(start);
      expect(view()).toEqual(['saved', 'first', '+more', 'second']);
      expect(
        useAppStore.getState().commandsByTask[taskId]?.find((c) => c.command.id === 'second')
          ?.command.state,
      ).toBe('canceled');
      const output: TurnEvent = {
        type: 'command.output',
        taskId,
        turnId,
        seq: 7,
        commandId: 'second',
        outputSeq: 1,
        stream: 'stdout',
        text: 'out',
        byteLength: 3,
      };
      send(output);
      send(output);
      const canceled: TurnEvent = { type: 'command.completed', taskId, turnId, seq: 8, command };
      send(canceled);
      send(canceled);
      send(delta(9, '\n\nend'));
      const end: TurnEvent = {
        type: 'turn.completed',
        taskId,
        turnId,
        seq: 10,
        state: 'completed',
        message,
        diff: [],
      };
      send(end);
      send(end);
      expect(view()).toEqual(['saved', 'first', '+more', 'second', '\n\nend']);
      expect(useAppStore.getState().messagesByTask[taskId]).toEqual([user, message, extra]);
      expect(
        useAppStore.getState().commandsByTask[taskId]?.find((c) => c.command.id === 'second')?.tail
          .lines,
      ).toHaveLength(1);
    },
  );

  it('keeps live progress with the selected task through background stages and completion', async () => {
    const h = harness([Promise.resolve(snapshot(1, 'turn-b')), Promise.resolve(snapshot(1))]);
    await useAppStore.getState().selectTask('task-b');
    const oldTurn = useAppStore.getState().turnByTask['task-b'];
    await useAppStore.getState().selectTask('task-a');
    const send = h.subscriptions.at(-1)!.listener;
    send({ type: 'stage.changed', taskId: 'task-a', turnId: 'turn-a', stage: 'planning', seq: 2 });
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
    useAppStore.setState((state) => ({ turnByTask: { ...state.turnByTask, 'task-b': oldTurn } }));
    handleTurnEvent(
      'task-b',
      { type: 'stage.changed', taskId: 'task-b', turnId: 'turn-b', stage: 'executing', seq: 2 },
      useAppStore.setState,
    );
    expect(useAppStore.getState().turnByTask['task-b']?.stage).toBe('executing');
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
    handleTurnEvent(
      'task-b',
      {
        type: 'turn.completed',
        taskId: 'task-b',
        turnId: 'turn-b',
        seq: 3,
        state: 'completed',
        diff: [],
      },
      useAppStore.setState,
    );
    expect(useAppStore.getState().turnByTask['task-b']?.status).toBe('completed');
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
  });

  it('clears the previous announcement when selecting a different task', async () => {
    const h = harness([Promise.resolve(snapshot(1)), Promise.resolve(snapshot(1, 'turn-b'))]);
    await useAppStore.getState().selectTask('task-a');
    h.subscriptions.at(-1)!.listener({
      type: 'stage.changed',
      taskId: 'task-a',
      turnId: 'turn-a',
      stage: 'planning',
      seq: 2,
    });
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
    await useAppStore.getState().selectTask('task-b');
    expect(useAppStore.getState().stageAnnouncement).toBe('');
  });

  it('announces only actual commands on the foreground turn and clears the label on the final exit', async () => {
    const taskId = 'task-progress';
    const turnId = 'turn-current';
    const h = harness([Promise.resolve(snapshot(1, turnId))]);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const command = {
      taskId,
      turnId,
      id: 'first',
      callId: 'test-call',
      specDigest: 'a'.repeat(64),
      executable: 'sample',
      argv: [],
      cwd: '/',
      envDelta: {},
      purpose: 'sample',
      risk: 'low' as const,
      state: 'running' as const,
      pid: 123,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt,
      startedAt: createdAt,
      finishedAt: null,
    };
    const announcement = () => useAppStore.getState().stageAnnouncement;
    const runningLabel = 'コマンドを実行中';
    send({ type: 'stage.changed', taskId, turnId, stage: 'executing', seq: 2 });
    const old = { ...command, id: 'old', turnId: 'previous' };
    send({ type: 'command.started', taskId, turnId: old.turnId, seq: 3, command: old });
    expect(announcement()).toBe(STAGE_LABEL.executing);
    send({ type: 'command.started', taskId, turnId, seq: 4, command });
    expect(announcement()).toBe(runningLabel);
    send({ type: 'stage.changed', taskId, turnId, stage: 'synthesizing', seq: 5 });
    expect(announcement()).toBe(runningLabel);
    const second = { ...command, id: 'second', callId: 'second-call' };
    send({ type: 'command.started', taskId, turnId, seq: 6, command: second });
    const exited = { state: 'exited' as const, finishedAt: createdAt, exitCode: 0 };
    send({ type: 'command.completed', taskId, turnId, seq: 7, command: { ...command, ...exited } });
    expect(announcement()).toBe(runningLabel);
    send({ type: 'command.completed', taskId, turnId, seq: 8, command: { ...second, ...exited } });
    expect(announcement()).toBe(STAGE_LABEL.synthesizing);

    const third = { ...command, id: 'third', callId: 'third-call' };
    send({ type: 'command.started', taskId, turnId, seq: 9, command: third });
    expect(announcement()).toBe(runningLabel);
    await expect(useAppStore.getState().cancelActiveTurn(taskId)).resolves.toBe(true);
    expect(announcement()).toBe('停止しています…');
    send({ type: 'command.completed', taskId, turnId, seq: 10, command: { ...third, ...exited } });
    expect(announcement()).toBe('停止しています…');
    send({ type: 'turn.completed', taskId, turnId, seq: 11, state: 'canceled', diff: [] });
    expect(announcement()).toBe('中止しました');
  });

  it('does not project a late approval onto a different live turn', async () => {
    const taskId = 'task-progress';
    const turnId = 'turn-current';
    const h = harness([Promise.resolve(snapshot(1, turnId, ''))]);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    send({ type: 'stage.changed', seq: 2, taskId, turnId, stage: 'planning' });
    const approval = lateApproval(taskId, 'turn-old');
    send({
      type: 'approval.requested',
      seq: 3,
      taskId,
      turnId: approval.turnId,
      approvalId: approval.id,
      approval,
    });
    expect(useAppStore.getState().turnByTask[taskId]?.stage).toBe('planning');
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.planning);
    expect(useAppStore.getState().approvalsByTask[taskId]).toContainEqual(approval);
  });

  it('restores the current approval stage if stopping fails after the request arrives', async () => {
    const taskId = 'task-progress';
    const turnId = 'turn-current';
    const h = harness([Promise.resolve(snapshot(1, turnId, ''))]);
    const failure = deferred<void>();
    h.cancel.mockReturnValueOnce(failure.promise);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const canceling = useAppStore.getState().cancelActiveTurn(taskId);
    const approval = lateApproval(taskId, turnId);
    send({ type: 'approval.requested', seq: 2, taskId, turnId, approvalId: approval.id, approval });
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceling');
    expect(useAppStore.getState().stageAnnouncement).not.toBe(STAGE_LABEL.waiting_approval);
    failure.reject(new Error('synthetic cancellation failure'));
    await expect(canceling).resolves.toBe(false);
    expect(useAppStore.getState().turnByTask[taskId]).toMatchObject({
      status: 'running',
      stage: 'waiting_approval',
    });
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.waiting_approval);
  });

  it('does not restore a resolved approval when stopping fails', async () => {
    const taskId = 'task-a';
    const turnId = 'turn-a';
    const h = harness([Promise.resolve(snapshot(1))]);
    const failure = deferred<void>();
    h.cancel.mockReturnValueOnce(failure.promise);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const approval = lateApproval(taskId, turnId);
    send({ type: 'approval.requested', seq: 2, taskId, turnId, approvalId: approval.id, approval });
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.waiting_approval);
    const canceling = useAppStore.getState().cancelActiveTurn(taskId);
    send({
      type: 'approval.resolved',
      seq: 3,
      taskId,
      turnId,
      approvalId: approval.id,
      decision: 'deny',
      approval: { ...approval, state: 'resolved', decision: 'deny' },
    });
    expect(useAppStore.getState().stageAnnouncement).toBe('停止しています…');
    failure.reject(new Error('synthetic cancellation failure'));
    await expect(canceling).resolves.toBe(false);
    const state = useAppStore.getState();
    expect(state.approvalsByTask[taskId]).toEqual([]);
    expect(state.turnByTask[taskId]).toMatchObject({ status: 'running', stage: 'executing' });
    expect(state.stageAnnouncement).toBe(STAGE_LABEL.executing);
  });

  it('keeps approval waiting only while this turn has another pending card', async () => {
    const taskId = 'task-progress';
    const turnId = 'turn-progress';
    const h = harness([Promise.resolve(snapshot(1, turnId, ''))]);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const approval = {
      id: 'first-progress',
      taskId,
      turnId,
      callId: 'first-call',
      state: 'pending' as const,
      decision: null,
      revision: 0,
      policyEpoch: 0,
      toolName: 'read_file',
      reason: 'test',
      target: 'fixture.txt',
      impact: 'read',
      execution: 'fixture',
      risk: 'low' as const,
      capability: 'workspace.read' as const,
      challenge: 'first-challenge',
      createdAt,
      expiresAt: createdAt,
    };
    const second = { ...approval, id: 'second-progress', callId: 'second-call' };
    send({ type: 'approval.requested', seq: 2, taskId, turnId, approvalId: approval.id, approval });
    send({
      type: 'approval.requested',
      seq: 3,
      taskId,
      turnId,
      approvalId: second.id,
      approval: second,
    });
    send({
      type: 'approval.canceled',
      seq: 4,
      taskId,
      turnId,
      approvalId: approval.id,
      approval: { ...approval, state: 'canceled' },
    });
    expect(useAppStore.getState().turnByTask[taskId]?.stage).toBe('waiting_approval');
    send({
      type: 'approval.canceled',
      seq: 5,
      taskId,
      turnId,
      approvalId: second.id,
      approval: { ...second, state: 'canceled' },
    });
    expect(useAppStore.getState().approvalsByTask[taskId]).toEqual([]);
    expect(useAppStore.getState().turnByTask[taskId]?.stage).toBe('executing');
    expect(useAppStore.getState().stageAnnouncement).toBe(STAGE_LABEL.executing);
    expect(useAppStore.getState().commandsByTask[taskId] ?? []).toEqual([]);
    send({ type: 'turn.completed', seq: 6, taskId, turnId, state: 'canceled', diff: [] });
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceled');
    expect(useAppStore.getState().stageAnnouncement).not.toBe(STAGE_LABEL.executing);
  });
  it('keeps denial before start separate from a canceled command and retains the failed partial reply', async () => {
    const taskId = 'denied',
      turnId = 'a';
    const h = harness([
      Promise.resolve({
        ...snapshot(4, turnId),
        displayOrders: [
          {
            taskId,
            turnId,
            throughSeq: 4,
            parts: [{ kind: 'text', messageId: 'reply', length: 5, seq: 4 }],
          },
        ],
      }),
    ]);
    await useAppStore.getState().selectTask(taskId);
    const send = h.subscriptions[0]!.listener;
    const approval = {
      id: 'request',
      taskId,
      turnId,
      callId: 'call',
      state: 'pending' as const,
      decision: null,
      revision: 0,
      policyEpoch: 0,
      toolName: 'exec_command',
      reason: 'synthetic',
      target: 'sample',
      impact: 'read',
      execution: 'synthetic',
      risk: 'low' as const,
      capability: 'workspace.read' as const,
      challenge: 'challenge',
      createdAt,
      expiresAt: createdAt,
    };
    send({ type: 'approval.requested', seq: 5, taskId, turnId, approvalId: approval.id, approval });
    send({
      type: 'approval.resolved',
      seq: 6,
      taskId,
      turnId,
      approvalId: approval.id,
      decision: 'deny',
      approval: { ...approval, state: 'resolved', decision: 'deny' },
    });
    send({ type: 'turn.completed', seq: 7, taskId, turnId, state: 'failed', diff: [] });
    const state = useAppStore.getState();
    expect(state.approvalHistoryByTask[taskId]?.[0]?.decision).toBe('deny');
    expect(state.commandsByTask[taskId] ?? []).toEqual([]);
    expect(state.messagesByTask[taskId]?.map((m) => m.content)).toEqual(['saved']);
    expect(state.displayOrdersByTask[taskId]?.get(turnId)?.parts.map((part) => part.kind)).toEqual([
      'text',
    ]);
  });

  it.each(['completed', 'failed'] as const)(
    'keeps A in place when B is denied before start and the Turn is %s',
    async (terminal) => {
      const taskId = 'denied',
        turnId = 'a';
      const restored = deferred<TurnSnapshot>();
      const h = harness([
        Promise.resolve(snapshot(1, turnId, '')),
        Promise.resolve(snapshot(0, 'other')),
        restored.promise,
      ]);
      const user = {
        taskId,
        turnId,
        id: 'user',
        author: 'user' as const,
        content: 'request',
        createdAt,
        attachments: [],
      };
      Object.assign(window.sprintCoder!, { tasks: { messages: async () => [user] } });
      await useAppStore.getState().selectTask(taskId);
      const send = (ev: TurnEvent) => {
        h.subscriptions[0]!.listener(ev);
        h.subscriptions[0]!.listener(ev);
      };
      const first = {
        taskId,
        turnId,
        id: 'first',
        callId: 'one',
        specDigest: 'a'.repeat(64),
        executable: 'sample',
        argv: [],
        cwd: '/',
        envDelta: {},
        purpose: 'sample',
        risk: 'low' as const,
        state: 'running' as const,
        pid: 123,
        exitCode: null,
        signal: null,
        outputBytes: 0,
        truncated: false,
        createdAt,
        startedAt: createdAt,
        finishedAt: null,
      };
      const view = () => {
        const s = useAppStore.getState();
        const active = s.turnByTask[taskId];
        const order = timelineOrder(
          taskId,
          s.messagesByTask[taskId]!,
          s.commandsByTask[taskId]!,
          s.displayOrdersByTask[taskId],
          active?.status === 'running' ? active : undefined,
        );
        return [
          ...[...order.afterRequest.values()].flat().map((card) => card.command.id),
          ...[...order.live, ...[...order.byReply.values()].flat()].map((item) =>
            item.kind === 'command' ? item.card.command.id : item.content,
          ),
        ];
      };
      send({ type: 'message.delta', taskId, turnId, messageId: 'reply', seq: 2, delta: 'A1' });
      send({ type: 'command.started', taskId, turnId, seq: 3, command: first });
      send({
        type: 'command.completed',
        taskId,
        turnId,
        seq: 4,
        command: { ...first, state: 'exited', exitCode: 0, finishedAt: createdAt },
      });
      send(delta(5, 'B', taskId, turnId));
      const approval = {
        id: 'request',
        taskId,
        turnId,
        callId: 'call',
        state: 'pending' as const,
        decision: null,
        revision: 0,
        policyEpoch: 0,
        toolName: 'exec_command',
        reason: 'synthetic',
        target: 'sample',
        impact: 'read',
        execution: 'synthetic',
        risk: 'low' as const,
        capability: 'workspace.read' as const,
        challenge: 'challenge',
        createdAt,
        expiresAt: createdAt,
      };
      send({
        type: 'approval.requested',
        seq: 6,
        taskId,
        turnId,
        approvalId: approval.id,
        approval,
      });
      send({
        type: 'approval.resolved',
        seq: 7,
        taskId,
        turnId,
        approvalId: approval.id,
        decision: 'deny',
        approval: { ...approval, state: 'resolved', decision: 'deny' },
      });
      expect(view()).toEqual(['A1', 'first', 'B']);
      const denied = {
        ...first,
        id: 'second',
        callId: approval.callId,
        state: 'canceled' as const,
        startedAt: null,
        pid: null,
        finishedAt: createdAt,
      };
      send({ type: 'command.completed', seq: 8, taskId, turnId, command: denied });
      const live = view();
      send({ type: 'turn.completed', seq: 9, taskId, turnId, state: terminal, diff: [] });
      const state = useAppStore.getState();
      expect(state.approvalHistoryByTask[taskId]?.[0]?.decision).toBe('deny');
      expect(state.commandsByTask[taskId]?.map((c) => c.command.state)).toEqual([
        'exited',
        'canceled',
      ]);
      expect(state.messagesByTask[taskId]?.map((m) => m.content)).toEqual(['request', 'A1B']);
      expect(view()).toEqual(['A1', 'first', 'B', 'second']);
      expect(live).toEqual(view());
      const order = state.displayOrdersByTask[taskId]!.get(turnId)!;
      expect(order.parts.map((part) => part.seq)).toEqual([2, 3, 5, 8]);
      // Legacy rows without a notification still use the single request fallback.
      const sparse = timelineOrder(
        taskId,
        state.messagesByTask[taskId]!,
        state.commandsByTask[taskId]!,
        new Map([[turnId, { ...order, parts: order.parts.slice(0, -1) }]]),
        undefined,
      );
      expect(sparse.afterRequest.get(user.id)?.map((c) => c.command.id)).toEqual([
        'first',
        'second',
      ]);
      expect(sparse.byReply.size).toBe(0);
      await state.selectTask('other');
      Object.assign(window.sprintCoder!, {
        tasks: { messages: async () => state.messagesByTask[taskId] },
        commands: {
          list: async () => state.commandsByTask[taskId]!.map((c) => c.command),
          outputTail: async () => ({ items: [] }),
        },
      });
      restored.resolve({
        ...snapshot(9),
        activeTurn: null,
        queued: [],
        knownTurnIds: [turnId],
        displayOrders: [order],
      });
      await state.selectTask(taskId);
      expect(view()).toEqual(live);
      expect(useAppStore.getState().commandsByTask[taskId]?.[1]?.command).toMatchObject({
        state: 'canceled',
        startedAt: null,
        pid: null,
      });
    },
  );
  it('applies the Goal proof only to its own snapshot plus later deltas', async () => {
    const taskId = 'task-a',
      turnId = 'turn-a';
    const report =
      '```sprint-goal\n' +
      JSON.stringify({ turnId, status: 'achieved', summary: '要約' }) +
      '\n```';
    const data = snapshot(2, turnId, '説明');
    data.displayOrders = [
      {
        taskId,
        turnId,
        throughSeq: 2,
        parts: [
          { kind: 'text', messageId: 'reply', seq: 1, length: 2 },
          { kind: 'command', commandId: 'cmd', seq: 2 },
        ],
      },
    ];
    const { subscriptions } = harness([Promise.resolve(data)]);
    await useAppStore.getState().selectTask(taskId);
    const send = subscriptions[0]!.listener;
    send(delta(3, '回答\n' + report));
    const done: TurnEvent = {
      type: 'turn.completed',
      taskId,
      turnId,
      seq: 4,
      state: 'completed',
      diff: [],
      message: {
        id: 'reply',
        taskId,
        turnId,
        author: 'assistant',
        content: '説明回答',
        attachments: [],
        createdAt,
      },
    };
    send(done);
    send(done);
    expect(useAppStore.getState().displayOrdersByTask[taskId]?.get(turnId)?.conclusion).toEqual({
      retained: 4,
      summary: false,
    });
  });
});
