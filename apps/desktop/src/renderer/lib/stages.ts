import type { CommandCardState, TurnRuntimeState } from '../store/appStore';
import type { TurnStage } from '../types/sprint-coder';

// Turn stage vocabulary. Extracted from store/appStore.ts (issue #16) to break a cycle: the progress
// arithmetic needs the order, and the store needs the arithmetic, so neither can own it. This module
// depends on nothing but the type, which makes it a safe base for both.
//
// This is also the documented source of truth for §4.3's five stages — the design doc points here.

export const STAGE_LABEL: Record<TurnStage, string> = {
  understanding: 'ユーザーの依頼を理解中',
  planning: '方針を組み立て中',
  executing: '処理中',
  synthesizing: '回答をまとめ中',
  waiting_approval: '承認を待っています',
};

export const STAGE_ORDER: TurnStage[] = [
  'understanding',
  'planning',
  'executing',
  'waiting_approval',
  'synthesizing',
];

export const COMMAND_RUNNING_LABEL = 'コマンドを実行中';

/** A generic stage or approval does not imply a process was launched. */
export function hasRunningCommand(
  turn: TurnRuntimeState | undefined,
  commands: readonly CommandCardState[] | undefined,
): boolean {
  return (
    turn?.status === 'running' &&
    !turn.runtimeStarting &&
    turn.stage !== 'waiting_approval' &&
    (commands?.some(
      ({ command, unconfirmedRunning }) =>
        !unconfirmedRunning &&
        (!turn.progress ||
          (turn.stage === 'executing' &&
            turn.progress.phase === 'operation' &&
            turn.progress.kind === 'command' &&
            turn.progress.state === 'starting' &&
            command.pid !== null &&
            command.startedAt !== null &&
            turn.progress.id === command.id)) &&
        command.turnId === turn.turnId &&
        command.state === 'running' &&
        command.finishedAt === null &&
        command.desktopAction === undefined,
    ) ??
      false)
  );
}

/** Only current, foreground evidence can override the generic running label. */
export function activityLabel(
  turn: TurnRuntimeState | undefined,
  commands: readonly CommandCardState[] | undefined,
): string | undefined {
  if (
    !turn ||
    turn.status !== 'running' ||
    turn.runtimeStarting ||
    turn.stage === 'waiting_approval'
  )
    return;
  if (hasRunningCommand(turn, commands)) return COMMAND_RUNNING_LABEL;
  const progress = turn.progress;
  if (!progress || turn.stage !== 'executing') return;
  if (progress.phase === 'waiting') return '応答待ち';
  if (progress.phase === 'generating') return '回答を生成中';
  if (progress.phase !== 'operation') return STAGE_LABEL.executing;
  if (progress.kind === 'command') {
    const row = commands?.find(
      ({ command }) => command.id === progress.id && command.turnId === turn.turnId,
    );
    if (
      (!row && turn.restoredCommandId === progress.id) ||
      (row &&
        (row.unconfirmedRunning ||
          row.command.finishedAt !== null ||
          row.command.desktopAction ||
          row.command.state === 'running'))
    )
      return STAGE_LABEL.executing;
    return progress.state === 'requested' ? '操作を要求中' : '開始待ち';
  }
  if (progress.state === 'requested') return '操作を要求中';
  if (progress.state === 'starting') return '開始待ち';
  if (progress.kind === 'read') return 'ファイルを読み取り中';
  if (progress.kind === 'write') return 'ファイルを書き込み中';
  return '操作中';
}

export function runningAnnouncement(
  turn: TurnRuntimeState,
  commands: readonly CommandCardState[] | undefined,
): string {
  if (turn.runtimeStarting) return 'Runtime起動待ち';
  return activityLabel(turn, commands) ?? STAGE_LABEL[turn.stage];
}
