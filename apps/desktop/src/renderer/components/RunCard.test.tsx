import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore, type TurnRuntimeState } from '../store/appStore';
import { formatWorkElapsed } from '../lib/format';
import {
  applyTaskTurnEvent,
  type TaskTurnEvent,
  type TaskTurnProjection,
} from '../store/task-turn-projection';
import { RunCard } from './RunCard';

function renderRunCard(turn: TurnRuntimeState): string {
  return renderToStaticMarkup(<RunCard turn={turn} taskId="task-191" onStop={() => undefined} />);
}

describe('RunCard terminal status', () => {
  beforeEach(() => {
    useAppStore.setState({ reasoningSeenByTurn: {}, teamByTask: {} });
  });

  const terminalTurn: TurnRuntimeState = {
    turnId: 'turn-191',
    stage: 'synthesizing',
    runtimeStarting: false,
    reachedStageIndex: 4,
    status: 'failed',
    startedAt: 0,
    finishedAt: 1_000,
    streamingMessageId: 'message-191',
    streamingContent: '調査結果の本文',
  };

  it('settles a failed Turn with content as a partial answer', () => {
    const html = renderRunCard(terminalTurn);

    expect(html).toContain('失敗');
    expect(html).toContain('部分回答');
    expect(html).not.toContain('回答をまとめ中');
    expect(html).not.toContain('run-card-stop-button');
  });

  it('uses only the current Provider round, keeping a read distinct from a command and from approval', () => {
    const active = { ...terminalTurn, status: 'running', stage: 'executing' } as const;
    const operation = {
      phase: 'operation',
      round: 2,
      id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      kind: 'read',
      state: 'running',
    } as const;
    const wait = renderRunCard({ ...active, progress: { round: 2, phase: 'waiting' } });
    expect(wait).toContain('応答待ち');
    expect(wait).not.toMatch(/思考中|生成中|読み取り中|コマンド/);
    const read = renderRunCard({ ...active, progress: operation });
    expect(read.match(/ファイルを読み取り中/g)).toHaveLength(1);
    expect(read).not.toMatch(/思考中|コマンド/);
    expect(renderRunCard({ ...active, progress: { ...operation, kind: 'write' } })).toContain(
      'ファイルを書き込み中',
    );
    for (const turn of [
      { ...active, stage: 'waiting_approval' as const },
      { ...active, status: 'canceling' as const },
      { ...active, stage: 'synthesizing' as const },
      terminalTurn,
    ])
      expect(renderRunCard({ ...turn, progress: operation })).not.toContain('読み取り中');
  });

  it('settles a failed Turn without content as incomplete', () => {
    const html = renderRunCard({
      ...terminalTurn,
      streamingMessageId: null,
      streamingContent: '',
    });

    expect(html).toContain('失敗');
    expect(html).toContain('未完了');
    expect(html).not.toContain('回答をまとめ中');
  });

  it('settles an interrupted Turn without content as incomplete', () => {
    const html = renderRunCard({
      ...terminalTurn,
      status: 'interrupted',
      streamingMessageId: null,
      streamingContent: '',
    });

    expect(html).toContain('中断');
    expect(html).toContain('未完了');
  });

  it('distinguishes Runtime startup from model understanding', () => {
    const html = renderRunCard({
      ...terminalTurn,
      stage: 'understanding',
      reachedStageIndex: 0,
      status: 'running',
      runtimeStarting: true,
      streamingMessageId: null,
      streamingContent: '',
    });

    expect(html).toContain('起動中');
    expect(html).toContain('Runtime起動待ち');
    expect(html).not.toContain('ユーザーの依頼を理解中');
  });

  it('settles a completed Turn as a fold: status, compact duration and a rule, no stop', () => {
    const html = renderRunCard({ ...terminalTurn, status: 'completed', finishedAt: 12_000 });

    expect(html).toContain('完了');
    expect(html).toContain('12s');
    expect(html).toContain('run-rule');
    expect(html).not.toContain('run-stage-inline');
    expect(html).not.toContain('run-card-stop-button');
  });

  it('shows a neutral CLI stage before tools and preserves approval and cancel labels', () => {
    const { finishedAt: _settled, ...unsettled } = terminalTurn;
    const turnId = unsettled.turnId;
    const taskId = 'task-191';
    let projection: TaskTurnProjection = {
      queued: [],
      turn: {
        ...unsettled,
        stage: 'planning',
        reachedStageIndex: 1,
        status: 'running',
        streamingMessageId: null,
        streamingContent: '',
      },
    };
    const applyAndRender = (event: TaskTurnEvent): string => {
      projection = applyTaskTurnEvent(projection, event, 1_000);
      if (!projection.turn) throw new Error('Expected a projected turn');
      return renderRunCard(projection.turn);
    };

    const waiting = applyAndRender({
      type: 'stage.changed',
      seq: 1,
      taskId,
      turnId,
      stage: 'executing',
    });
    expect(waiting).toContain('処理中');
    expect(waiting).not.toContain('ファイル・コマンドを実行中');

    const generating = applyAndRender({
      type: 'message.delta',
      seq: 2,
      taskId,
      turnId,
      messageId: 'message-191',
      delta: 'テキストのみ',
    });
    expect(generating).toContain('処理中');

    const approval = applyAndRender({
      type: 'approval.requested',
      seq: 3,
      taskId,
      turnId,
      approvalId: 'approval-191',
      approval: {
        id: 'approval-191',
        taskId,
        turnId,
        callId: 'read-191',
        state: 'pending',
        decision: null,
        revision: 0,
        policyEpoch: 0,
        toolName: 'read_file',
        reason: 'Fixture',
        target: 'sample.txt',
        impact: 'read',
        execution: 'Fixture',
        risk: 'low',
        capability: 'workspace.read',
        challenge: 'challenge-191',
        createdAt: '2026-12-16T00:00:00.000Z',
        expiresAt: '2026-12-16T00:01:00.000Z',
      },
    });
    expect(approval).toContain('承認を待っています');
    expect(approval).not.toContain('処理中');

    const canceled = applyAndRender({
      type: 'turn.completed',
      seq: 4,
      taskId,
      turnId,
      state: 'canceled',
      diff: [],
    });
    expect(canceled).toContain('中止');
    expect(canceled).not.toContain('承認を待っています');
    expect(canceled).not.toContain('run-card-stop-button');
  });

  it('prints a running Turn left to right with stage, compact elapsed time and stop', () => {
    const { finishedAt: _settled, ...unsettled } = terminalTurn;
    const html = renderRunCard({ ...unsettled, status: 'running', startedAt: Date.now() });

    expect(html).toContain('思考中');
    expect(html).toContain('回答をまとめ中');
    expect(html).toContain('0s');
    expect(html).toContain('run-card-stop-button');
    expect(html).not.toContain('run-rule');
  });
});

describe('formatWorkElapsed', () => {
  it('formats seconds, minutes and hours compactly', () => {
    expect(formatWorkElapsed(-5)).toBe('0s');
    expect(formatWorkElapsed(12_900)).toBe('12s');
    expect(formatWorkElapsed(63_000)).toBe('1m 03s');
    expect(formatWorkElapsed(3_720_000)).toBe('1h 02m');
  });
});
