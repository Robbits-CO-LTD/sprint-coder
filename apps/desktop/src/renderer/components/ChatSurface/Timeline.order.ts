import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { TurnDisplayOrder } from '@sprint-coder/contracts';
import type { ChatMessage } from '../../types/sprint-coder';
import type { CommandCardState, TurnRuntimeState } from '../../store/appStore';
import { projectDisplaySlices } from '../../store/task-turn-projection';

const parser = unified().use(remarkParse).use(remarkGfm);

type Block = ReturnType<typeof parser.parse>['children'][number];

// References are resolved across a whole document by remark, but each bubble
// is rendered separately. Carry only the definitions used by that bubble.
// Keep the original deltas, offsets and message contents untouched.
function markdownDocument(text: string) {
  const blocks = parser.parse(text).children;
  const definitions = new Map<string, { start: number; end: number; uses: string[] }>();
  const references: { start: number; key: string }[] = [];
  const notes = new Map<string, { start: number; end: number }>();
  // A footnote body must be emitted only once. Nested definitions cannot
  // safely be lifted out of a list/quote, nor can a later definition win
  // over the first one. Protect just the affected blocks in those cases.
  const scopes = new Map<string, { start: number; end: number; shared: boolean }>();
  function collect(node: Block, block: Block, uses?: string[]) {
    if ('identifier' in node) {
      const note = node.type === 'footnoteDefinition' || node.type === 'footnoteReference';
      const key = (note ? 'note:' : 'link:') + node.identifier;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const scope = scopes.get(key) ?? {
        start: block.position?.start.offset ?? 0,
        end,
        shared: false,
      };
      scope.end = block.position?.end.offset ?? text.length;
      scopes.set(key, scope);
      if (node.type === 'definition' || node.type === 'footnoteDefinition') {
        if (node !== block || definitions.has(key)) scope.shared = true;
        uses = [];
        definitions.set(key, { start, end, uses });
      } else {
        if (uses) uses.push(key);
        else {
          references.push({ start, key });
          if (note) {
            const previous = notes.get(key);
            if (previous) previous.end = end;
            else notes.set(key, { start, end });
          }
        }
      }
    }
    if ('children' in node) for (const child of node.children) collect(child, block, uses);
  }
  if (text.includes(']:')) for (const block of blocks) collect(block, block);
  const protectedRanges = [
    ...Array.from(scopes.values()).filter((scope) => scope.shared),
    ...notes.values(),
  ].sort((a, b) => a.start - b.start);
  const adjust = markdownBoundary(blocks, text);
  let range = 0;
  function boundary(offset: number) {
    let end = adjust(offset);
    while (range < protectedRanges.length && protectedRanges[range]!.start < end) {
      const span = protectedRanges[range++]!;
      if (end < span.end) end = adjust(span.end);
    }
    return end;
  }
  let cursor = 0;
  let ref = 0;
  function render(content: string) {
    const start = cursor;
    cursor += content.length;
    const needed = new Set<string>();
    while (ref < references.length && references[ref]!.start < cursor)
      needed.add(references[ref++]!.key);
    let markdown = content;
    for (const key of needed) {
      const definition = definitions.get(key);
      if (!definition) continue;
      for (const dependency of definition.uses) needed.add(dependency);
      if (definition.start < start || definition.end > cursor)
        markdown += '\n\n' + text.slice(definition.start, definition.end);
    }
    return markdown;
  }
  return { boundary, render };
}

// A tool may interrupt a fenced block, list or inline construct. Finish that
// unit in the preceding bubble rather than interpreting its tail as new markup.
function markdownBoundary(blocks: Block[], text: string) {
  let index = 0;
  return (offset: number) => {
    if (!offset || offset === text.length) return offset;
    while (index < blocks.length && (blocks[index]?.position?.end.offset ?? 0) <= offset) index++;
    const block = blocks[index];
    if (!block || (block.position?.start.offset ?? 0) >= offset) return offset;
    if (block.type === 'list' || block.type === 'blockquote') {
      // CommonMark combines separate progress paragraphs into a loose list.
      // Keep a single item intact, not later sibling items across a tool call.
      const item = block.children.find(
        (child) =>
          (child.position?.start.offset ?? 0) < offset &&
          (child.position?.end.offset ?? 0) > offset,
      );
      return item?.position?.end.offset ?? offset;
    }
    if (block.type === 'paragraph') {
      const inline = block.children.find(
        (child) =>
          (child.position?.start.offset ?? 0) < offset &&
          (child.position?.end.offset ?? 0) > offset,
      );
      if (!inline || inline.type === 'text') return offset;
      return inline.position?.end.offset ?? text.length;
    }
    return block.position?.end.offset ?? text.length;
  };
}

type Item =
  | { kind: 'text'; seq: number; content: string; markdown?: string }
  | { kind: 'command'; card: CommandCardState };

export function timelineOrder(
  taskId: string,
  messages: readonly ChatMessage[],
  commands: readonly CommandCardState[],
  orders: ReadonlyMap<string, TurnDisplayOrder> | undefined,
  active: TurnRuntimeState | undefined,
  awaiting?: ReadonlySet<string>,
) {
  const byReply = new Map<string, Item[]>();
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
    let document: ReturnType<typeof markdownDocument> | undefined;
    const parts =
      order && order.taskId === taskId && order.turnId === turnId
        ? projectDisplaySlices(order, owner, ids, (source) => {
            document = markdownDocument(source);
            return document.boundary;
          })
        : null;
    if (!parts) {
      // No trustworthy evidence: retain the legacy placement once per Turn.
      const visible = [...group.values()].filter((card) => ids.has(card.command.id));
      if (userId) afterRequest.set(userId, visible);
      else if (reply) {
        const fallback: Item[] = Array.from(visible, (card) => ({ kind: 'command', card }));
        if (reply.workContent) fallback.push({ kind: 'text', seq: -1, content: reply.workContent });
        fallback.push({ kind: 'text', seq: 0, content: reply.content });
        byReply.set(reply.id, fallback);
      }
      continue;
    }
    const items: Item[] = parts.map((part) => {
      if (part.kind === 'command') return { kind: 'command', card: group.get(part.commandId)! };
      const markdown = document?.render(part.content);
      return markdown !== undefined && markdown !== part.content ? { ...part, markdown } : part;
    });
    if (owner && assistants.get(owner.id)?.turnId === turnId) byReply.set(owner.id, items);
    else if (running) live = items;
    else if (userId)
      afterRequest.set(
        userId,
        items.flatMap((item) => (item.kind === 'command' ? [item.card] : [])),
      );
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
  return { byReply, afterRequest, workByRequest, live };
}
