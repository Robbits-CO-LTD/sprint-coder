type TurnIdentity = Readonly<{ taskId: string; turnId: string }>;

type PersistentAcceptance = TurnIdentity & {
  seq: number;
  startedAtMs?: number;
  deadlineAtMs?: number;
};

type ActiveState = 'running' | 'waiting_approval' | 'canceling';
type TerminalState =
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'stop_confirmed'
  | 'stop_unconfirmed'
  | 'deadline_reached';

type PersistentTurn = TurnIdentity & { lastSeq: number } & (
    { state: ActiveState } | { state: TerminalState; terminalSeq: number }
  );

type PersistentDisplay = {
  state: ActiveState | TerminalState;
  elapsedMs?: number;
  remainingMs?: number;
};

// The store supplies the ordered, reconciled turn and its recorded CLI acceptance.
// Only the runtime can establish a terminal reason. A countdown reaching zero cannot.
export function projectPersistentTurn(
  turn: PersistentTurn,
  acceptance: PersistentAcceptance | undefined,
  nowMs: number,
): PersistentDisplay | undefined {
  if (
    !acceptance ||
    acceptance.taskId !== turn.taskId ||
    acceptance.turnId !== turn.turnId ||
    acceptance.seq > turn.lastSeq
  )
    return undefined;
  if ('terminalSeq' in turn)
    return acceptance.seq < turn.terminalSeq ? { state: turn.state } : undefined;

  const { startedAtMs, deadlineAtMs } = acceptance;
  const display: PersistentDisplay = { state: turn.state };
  if (startedAtMs !== undefined && nowMs >= startedAtMs) display.elapsedMs = nowMs - startedAtMs;
  if (deadlineAtMs !== undefined) display.remainingMs = Math.max(0, deadlineAtMs - nowMs);
  return display;
}
