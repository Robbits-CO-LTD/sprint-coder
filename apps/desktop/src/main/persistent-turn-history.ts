import { turnEventSchema, type TurnEvent } from '@sprint-coder/contracts';

type Acceptance = Extract<TurnEvent, { type: 'turn.codex_persistent_accepted' }>;
type Terminal = Pick<Extract<TurnEvent, { type: 'turn.completed' }>, 'seq' | 'state'>;
type History = { acceptance: Acceptance; terminal?: Terminal };
type EventRow = Readonly<{
  task_id: string;
  turn_id: string;
  seq: number;
  type: string;
  payload_json: string;
}>;

function readEvent(row: EventRow) {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    return undefined;
  }
  const event = turnEventSchema.safeParse(payload).data;
  if (
    !event ||
    (event.type !== 'turn.codex_persistent_accepted' && event.type !== 'turn.completed') ||
    event.type !== row.type ||
    event.taskId !== row.task_id ||
    event.turnId !== row.turn_id ||
    event.seq !== row.seq
  )
    return undefined;
  return event;
}

// Read the two event kinds in task sequence order. Gaps are expected in this filtered
// stream. A terminal turn with missing evidence must never become a running clock.
export function projectPersistentHistory(
  snapshot: Readonly<{
    taskId: string;
    lastSeq: number;
    activeTurnId: string | null;
    terminalStates: ReadonlyMap<string, Terminal['state']>;
  }>,
  rows: Iterable<EventRow>,
): ReadonlyMap<string, History> {
  const { taskId, lastSeq, activeTurnId, terminalStates } = snapshot;
  const history = new Map<string, History>();
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 1) return history;
  const invalid = new Set<string>();
  let previous: EventRow | undefined;
  for (const row of rows) {
    const id = row.turn_id;
    if (
      row.task_id !== taskId ||
      row.seq > lastSeq ||
      invalid.has(id) ||
      (id !== activeTurnId && !terminalStates.has(id))
    )
      continue;
    if (previous?.seq === row.seq) {
      if (
        previous.turn_id === id &&
        previous.type === row.type &&
        previous.payload_json === row.payload_json
      )
        continue;
      invalid.add(previous.turn_id);
      invalid.add(id);
      continue;
    }
    previous = row;
    const event = readEvent(row);
    const current = history.get(id);
    if (event?.type === 'turn.codex_persistent_accepted' && !current) {
      history.set(id, { acceptance: event });
    } else if (
      event?.type === 'turn.completed' &&
      current &&
      !current.terminal &&
      current.acceptance.seq < event.seq &&
      id !== activeTurnId &&
      terminalStates.get(id) === event.state
    ) {
      current.terminal = { seq: event.seq, state: event.state };
    } else {
      invalid.add(id);
    }
  }
  for (const [id, entry] of history) {
    if (invalid.has(id) || (id === activeTurnId ? terminalStates.has(id) : !entry.terminal))
      history.delete(id);
  }
  return history;
}
