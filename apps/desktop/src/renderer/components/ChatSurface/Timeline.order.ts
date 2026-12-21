import type { TurnDisplayOrder } from '@sprint-coder/contracts';
import type { ChatMessage } from '../../types/sprint-coder';
import type { CommandCardState, TurnRuntimeState } from '../../store/appStore';
import { projectDisplaySlices } from '../../store/task-turn-projection';

type Item =
  | { kind: 'summary' | 'fallback'; content: string }
  | { kind: 'text'; seq: number; content: string }
  | { kind: 'command'; card: CommandCardState };

export function timelineOrder(
  taskId: string,
  messages: readonly ChatMessage[],
  commands: readonly CommandCardState[],
  orders: ReadonlyMap<string, TurnDisplayOrder> | undefined,
  active: TurnRuntimeState | undefined,
  awaiting?: ReadonlySet<string>,
  terminals?: ReadonlyMap<string, ChatMessage | null>,
) {
  const byReply = new Map<string, Item[]>();
  const withoutReply = new Map<string, Item[]>();
  const afterRequest = new Map<string, CommandCardState[]>();
  const workByRequest = new Map<string, string>();
  const firstUser = new Map<string, string>();
  const assistants = new Map<string, ChatMessage>();
  const replies = new Map<string, ChatMessage>();
  const cards = new Map<string, Map<string, CommandCardState>>();
  for (const message of messages) {
    const id = message.turnId;
    if (!id || message.taskId !== taskId) continue;
    if (message.author === 'user' && !firstUser.has(id)) firstUser.set(id, message.id);
    if (message.author === 'assistant') {
      // Before the first delta a later messages() read can already contain the
      // final row. Reserve that slot without exposing the future answer.
      if (awaiting?.has(id) || (active?.turnId === id && !active.streamingMessageId))
        byReply.set(message.id, []);
      assistants.set(message.id, message);
      replies.set(id, message);
    }
  }
  for (const card of commands) {
    const { turnId, id } = card.command;
    if (card.command.taskId !== taskId || awaiting?.has(turnId)) continue;
    const group = cards.get(turnId) ?? new Map<string, CommandCardState>();
    group.set(id, card);
    cards.set(turnId, group);
  }
  let live: Item[] = [];
  const stream = active?.streamingMessageId
    ? { id: active.streamingMessageId, content: active.streamingContent }
    : undefined;
  if (active && stream) {
    // listMessages may already contain this in-flight row (even its future
    // conclusion). Use snapshot + replay until turn.completed owns the reply.
    const item: Item = { kind: 'text', seq: 0, content: stream.content };
    if (assistants.get(stream.id)?.turnId === active.turnId) byReply.set(stream.id, [item]);
    else live = [item];
  }
  for (const [turnId, group] of cards) {
    const order = orders?.get(turnId);
    const running = active?.turnId === turnId;
    const text = order?.parts.find((part) => part.kind === 'text');
    const match = text ? assistants.get(text.messageId) : replies.get(turnId);
    const reply = match?.turnId === turnId ? match : undefined;
    const owner = running ? stream : reply;
    const userId = firstUser.get(turnId);
    // The command list can be ahead of the active snapshot. Do not move
    // known cards back to the request while their later peers await replay.
    const known = new Set(
      order?.parts.flatMap((part) => (part.kind === 'command' ? [part.commandId] : [])),
    );
    const ids = new Set(group.keys());
    // Only filter ahead-of-snapshot rows when replay can supply their starts.
    // Later deltas cannot recover pre-snapshot starts in legacy history.
    if (running && !active.legacyCommandPlacement) {
      if (!order) continue;
      for (const id of ids) if (!known.has(id)) ids.delete(id);
    }
    // Keep UTF-16 source offsets intact. Only the renderer can decide where resolved markup splits.
    const parts =
      order &&
      order.taskId === taskId &&
      order.turnId === turnId &&
      (!order.conclusion ||
        (!running &&
          reply &&
          replies.get(turnId) === reply &&
          ('kind' in order.conclusion
            ? !terminals?.get(turnId)
            : !terminals || terminals.get(turnId) === reply)))
        ? projectDisplaySlices(order, owner, ids, () => (offset) => offset)
        : null;
    if (!parts) {
      // No trustworthy evidence: retain the legacy placement once per Turn.
      const visible = [...group.values()].filter((card) => ids.has(card.command.id));
      if (userId) afterRequest.set(userId, visible);
      else if (reply) {
        const fallback: Item[] = Array.from(visible, (card) => ({ kind: 'command', card }));
        if (reply.workContent) fallback.push({ kind: 'text', seq: -1, content: reply.workContent });
        // Without a request row the explanation is here too. Keep the answer
        // independent so its opening fence cannot join the preceding line.
        if (reply.workContent) fallback.push({ kind: 'fallback', content: reply.content });
        else fallback.push({ kind: 'text', seq: 0, content: reply.content });
        byReply.set(reply.id, fallback);
      }
      continue;
    }
    const items: Item[] = parts.map((part) => {
      if (part.kind === 'command') return { kind: 'command', card: group.get(part.commandId)! };
      return part;
    });
    if (order?.conclusion && 'summary' in order.conclusion && order.conclusion.summary && reply)
      items.push({ kind: 'summary', content: reply.content });
    if (owner && assistants.get(owner.id)?.turnId === turnId) byReply.set(owner.id, items);
    else if (running) live = items;
    else if (userId) withoutReply.set(userId, items);
  }
  for (const message of assistants.values()) {
    if (!message.turnId || !message.workContent || byReply.has(message.id)) continue;
    const request = firstUser.get(message.turnId);
    if (request)
      workByRequest.set(
        request,
        [workByRequest.get(request), message.workContent].filter(Boolean).join('\n\n'),
      );
  }
  return { byReply, afterRequest, workByRequest, live, replies, withoutReply, cardTurns: cards };
}
