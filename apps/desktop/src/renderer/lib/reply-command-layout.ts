import type { CommandCardState } from '../store/appStore';

export type ReplyPiece =
  | Readonly<{ kind: 'text'; key: string; text: string }>
  | Readonly<{ kind: 'command'; key: string; card: CommandCardState }>;

/**
 * A Turn's reply with its command cards placed where they ran (issue #1627): each card goes at
 * the point of the reply that had been written when its command started (`replyOffset`, recorded
 * by Main), so "explanation 1 → command 1 → explanation 2 → command 2 → answer" reads in that order
 * live and after a reload alike.
 *
 * `workLength` is the length of the reply's work part when Main split a finished reply into work
 * and conclusion (`workContent` + "\n\n" + `content`): a card is never placed inside the
 * conclusion, whose boundary the split may have moved by its separator.
 *
 * Returns null when no card carries a position, or a position lies past the text (a reply that was
 * rewritten or shortened after the fact); the caller then keeps the old placement rather than guess.
 */
export function layoutReplyWithCommands(
  text: string,
  cards: readonly CommandCardState[],
  workLength?: number,
): readonly ReplyPiece[] | null {
  const placed = cards.flatMap((card, index) => {
    const offset = card.command.replyOffset;
    if (offset === undefined) return [];
    return [
      { card, index, offset: workLength === undefined ? offset : Math.min(offset, workLength) },
    ];
  });
  if (placed.length === 0) return null;
  if (placed.some(({ offset }) => offset > text.length)) return null;
  placed.sort((a, b) => a.offset - b.offset || a.index - b.index);
  const pieces: ReplyPiece[] = [];
  const pushText = (start: number, end: number) => {
    const slice = text.slice(start, end).replace(/^\n+|\n+$/gu, '');
    if (slice.trim().length > 0) pieces.push({ kind: 'text', key: `text-${start}`, text: slice });
  };
  let cursor = 0;
  for (const { card, offset } of placed) {
    if (offset > cursor) {
      pushText(cursor, offset);
      cursor = offset;
    }
    pieces.push({ kind: 'command', key: `command-${card.command.id}`, card });
  }
  pushText(cursor, text.length);
  return pieces;
}
