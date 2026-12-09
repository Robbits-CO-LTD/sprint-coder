// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlashCommandMenu, slashMenuRows, type SlashMenuItem } from './SlashCommandMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (key: string, group: SlashMenuItem['group'], extra: Partial<SlashMenuItem> = {}) =>
  ({
    key,
    group,
    command: `/${key.split(':').pop()}`,
    label: key,
    description: `${key} description`,
    ...extra,
  }) satisfies SlashMenuItem;

let container: HTMLDivElement | null = null;
afterEach(() => {
  container?.remove();
  container = null;
});

function render(items: SlashMenuItem[], selectedIndex: number) {
  container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <SlashCommandMenu
        items={items}
        selectedIndex={selectedIndex}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    ),
  );
  return container;
}

describe('slashMenuRows', () => {
  it('adds a heading wherever the group changes', () => {
    const { rows, itemTops, height } = slashMenuRows([
      item('command:new', 'コマンド'),
      item('command:goal', 'コマンド'),
      item('skill:a', 'Chat Skills'),
      item('skill:b', 'Built-in Skills'),
    ]);
    expect(rows.map((row) => (row.kind === 'heading' ? `# ${row.group}` : row.item.key))).toEqual([
      '# コマンド',
      'command:new',
      'command:goal',
      '# Chat Skills',
      'skill:a',
      '# Built-in Skills',
      'skill:b',
    ]);
    expect(itemTops).toEqual([30, 78, 156, 234]);
    expect(height).toBe(282);
  });
});

describe('SlashCommandMenu', () => {
  it('shows group headings, and the full description of the selected item below the list', () => {
    const long = 'とても長い説明。'.repeat(20);
    const el = render(
      [item('command:new', 'コマンド'), item('skill:x', 'Built-in Skills', { description: long })],
      1,
    );
    expect(
      [...el.querySelectorAll('.slash-command-group-heading')].map((node) => node.textContent),
    ).toEqual(['コマンド', 'Built-in Skills']);
    expect(el.querySelector('.slash-command-detail')?.textContent).toBe(long);
    const option = el.querySelector('[data-testid="slash-item-skill:x"]')!;
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(option.getAttribute('aria-description')).toBe('Built-in Skills');
  });

  it('shows why an unavailable item cannot be chosen', () => {
    const el = render(
      [item('command:image', 'コマンド', { unavailable: 'Codexでのみ使えます' })],
      0,
    );
    expect(el.querySelector('.slash-command-detail')?.textContent).toBe('Codexでのみ使えます');
    expect(
      el.querySelector('[data-testid="slash-command-image"]')?.getAttribute('aria-disabled'),
    ).toBe('true');
  });
});
