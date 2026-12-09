import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BookOpen, ImageIcon, Plus, Target, Terminal, Users } from '../icons';

export type SlashMenuItem = Readonly<{
  key: string;
  group:
    | 'コマンド'
    | 'Chat Skills'
    | 'Team Skills'
    | 'Built-in Skills'
    | 'Codex Skills'
    | 'Claude Code Skills'
    | 'Grok Skills'
    | 'OpenCode Skills'
    | 'Antigravity Skills'
    | 'Cursor Skills';
  command: string;
  label: string;
  description: string;
  unavailable?: string;
}>;

/** One option row: icon tile, name + command on one line, a one-line description. */
const ITEM_HEIGHT = 48;
/** A group heading, shown wherever the group changes from the row above. */
const HEADING_HEIGHT = 30;
const VIEWPORT_HEIGHT = 300;
const OVERSCAN_PX = 200;

type Row =
  | { kind: 'heading'; group: SlashMenuItem['group']; top: number }
  | { kind: 'item'; item: SlashMenuItem; index: number; top: number };

/** Lays the list out as headings and items with their offsets (items need not be sorted by group). */
export function slashMenuRows(items: readonly SlashMenuItem[]): {
  rows: Row[];
  itemTops: number[];
  height: number;
} {
  const rows: Row[] = [];
  const itemTops: number[] = [];
  let top = 0;
  let previous: SlashMenuItem['group'] | null = null;
  items.forEach((item, index) => {
    if (item.group !== previous) {
      rows.push({ kind: 'heading', group: item.group, top });
      top += HEADING_HEIGHT;
      previous = item.group;
    }
    rows.push({ kind: 'item', item, index, top });
    itemTops.push(top);
    top += ITEM_HEIGHT;
  });
  return { rows, itemTops, height: top };
}

function rowHeight(row: Row): number {
  return row.kind === 'heading' ? HEADING_HEIGHT : ITEM_HEIGHT;
}

/** First row whose bottom edge is below `y` (rows are sorted by `top`). */
function firstRowBelow(rows: readonly Row[], y: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const row = rows[mid]!;
    if (row.top + rowHeight(row) <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function itemIcon(item: SlashMenuItem): ReactNode {
  switch (item.key) {
    case 'command:new':
      return <Plus />;
    case 'command:goal':
      return <Target />;
    case 'command:team':
      return <Users />;
    case 'command:image':
      return <ImageIcon />;
    default:
      return item.group === 'コマンド' ? <Terminal /> : <BookOpen />;
  }
}

export function SlashCommandMenu({
  items,
  selectedIndex,
  onSelect,
  onHover,
}: {
  items: readonly SlashMenuItem[];
  selectedIndex: number;
  onSelect: (item: SlashMenuItem) => void;
  onHover: (index: number) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const layout = useMemo(() => slashMenuRows(items), [items]);
  // An empty result unmounts the viewport; the next list starts at the top.
  if (items.length === 0 && scrollTop !== 0) setScrollTop(0);
  // The list can shrink under a stale scroll position (a search narrows it, or empties it and
  // the viewport is remounted), so window from a position that still lies inside the list.
  const top = Math.min(scrollTop, Math.max(0, layout.height - VIEWPORT_HEIGHT));
  const start = Math.min(
    Math.max(0, layout.rows.length - 1),
    firstRowBelow(layout.rows, top - OVERSCAN_PX),
  );
  const end = firstRowBelow(layout.rows, top + VIEWPORT_HEIGHT + OVERSCAN_PX) + 1;
  const visible = layout.rows.slice(start, end);
  const paddingTop = visible[0]?.top ?? 0;
  const last = visible[visible.length - 1];
  const paddingBottom = last ? Math.max(0, layout.height - last.top - rowHeight(last)) : 0;
  const selected = selectedIndex >= 0 ? items[selectedIndex] : undefined;

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || selectedIndex < 0) return;
    const itemTop = layout.itemTops[selectedIndex];
    if (itemTop === undefined) return;
    // Keep a group's heading in view when its first item is selected.
    const opensGroup =
      selectedIndex === 0 || items[selectedIndex - 1]?.group !== items[selectedIndex]?.group;
    const top = opensGroup ? itemTop - HEADING_HEIGHT : itemTop;
    const bottom = itemTop + ITEM_HEIGHT;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (bottom > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = bottom - viewport.clientHeight;
  }, [selectedIndex, layout, items]);

  return (
    <div
      id="composer-slash-commands"
      className="slash-command-menu"
      role="listbox"
      aria-label="コマンドとSkill"
      data-testid="slash-command-menu"
    >
      {items.length === 0 ? (
        <div className="slash-command-empty" role="status">
          一致するコマンドまたはSkillはありません
        </div>
      ) : (
        <div
          ref={viewportRef}
          className="slash-command-viewport"
          style={{ maxHeight: VIEWPORT_HEIGHT }}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <div style={{ height: paddingTop }} aria-hidden="true" />
          {visible.map((row) => {
            if (row.kind === 'heading') {
              return (
                <div
                  key={`heading:${row.group}:${row.top}`}
                  className="slash-command-group-heading"
                  role="presentation"
                  style={{ height: HEADING_HEIGHT }}
                >
                  {row.group}
                </div>
              );
            }
            const { item, index } = row;
            const isSelected = index === selectedIndex;
            const testId = item.key.startsWith('command:')
              ? `slash-command-${item.key.slice('command:'.length)}`
              : `slash-item-${item.key}`;
            return (
              <button
                key={item.key}
                id={`slash-item-${item.key}`}
                data-testid={testId}
                type="button"
                role="option"
                aria-selected={isSelected}
                aria-disabled={item.unavailable === undefined ? undefined : true}
                aria-description={item.group}
                className={`slash-command-item${isSelected ? ' selected' : ''}${
                  item.unavailable === undefined ? '' : ' unavailable'
                }`}
                style={{ height: ITEM_HEIGHT }}
                onMouseEnter={() => onHover(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  if (item.unavailable === undefined) onSelect(item);
                }}
              >
                <span className="slash-command-icon">{itemIcon(item)}</span>
                <span className="slash-command-copy">
                  <span className="slash-command-title">
                    <span className="slash-command-label">{item.label}</span>
                    <span className="slash-command-name">{item.command}</span>
                  </span>
                  <span className="slash-command-description">
                    {item.unavailable ?? item.description}
                  </span>
                </span>
              </button>
            );
          })}
          <div style={{ height: paddingBottom }} aria-hidden="true" />
        </div>
      )}
      <div className="slash-command-footer">
        {selected && (
          <p className="slash-command-detail" aria-hidden="true">
            {selected.unavailable ?? selected.description}
          </p>
        )}
        <div className="slash-command-keys" aria-hidden="true">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 選択
          </span>
          <span>
            <kbd>Enter</kbd> 追加
          </span>
          <span>
            <kbd>Esc</kbd> 閉じる
          </span>
        </div>
      </div>
    </div>
  );
}
