// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from '../Markdown';
import { OrderedReply } from '../MessageBubble';
import { CONTEXT_SYSTEM_PROMPT } from '../../../main/context-ledger';
// Load the real chart library during collection. VisualBlock.test exercises the cold import.
import './VisualChart';

const slider = {
  type: 'slider',
  props: { id: 'n', label: '人数', min: 0, max: 10, value: 2, unit: '人' },
};
const select = {
  type: 'select',
  props: {
    id: 'price',
    label: 'プラン',
    value: 10,
    options: [
      { label: '通常', value: 10 },
      { label: '割引', value: 5 },
    ],
  },
};
const cost = { op: '*', args: [{ ref: 'n' }, { ref: 'price' }] };
const metric = (value: unknown) => ({
  type: 'metric',
  props: { label: '合計', value, unit: '円', description: '1日分' },
});
const chart = (type: string, value: unknown = cost) => ({
  type,
  props: {
    title: '予算',
    unit: '円',
    xLabel: '月',
    yLabel: '費用',
    labels: ['今月', '来月'],
    series: [
      { name: '見積', values: [value, 25] },
      { name: '上限', values: [40, 40] },
    ],
  },
});
const stack = (...children: unknown[]) => ({ type: 'stack', children });
const interactive = stack(slider, select, metric(cost), chart('bar'), chart('line'));
const fence = (data: unknown) =>
  '~~~sprint-visual\n' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n~~~';
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(content: string) {
  await act(async () => root.render(<Markdown content={content} />));
  await act(() => vi.dynamicImportSettled());
  await act(() => vi.dynamicImportSettled());
}

function assertInert() {
  expect(
    container.querySelector('img,a,iframe,script,object,embed,link,style,image,foreignObject'),
  ).toBeNull();
  expect(container.querySelector('button')).toBeNull();
}

function key(target: HTMLElement, key: string) {
  target.focus();
  expect(document.activeElement).toBe(target);
  expect(
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
  ).toBe(true);
}

describe('sprint-visual', () => {
  it('renders the example sent to models, with ordinary paragraphs on either side', async () => {
    const example = CONTEXT_SYSTEM_PROMPT.split('\n').find((line) => line.startsWith('{"type":'))!;
    await render('前文\n\n' + fence(example) + '\n\n後文');
    expect(container.querySelector('p + .md-visual + p')?.textContent).toBe('後文');
    expect(container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(2);
    assertInert();
  });

  it('uses text, headings, numbered steps and two to four comparison cards', async () => {
    for (const count of [2, 4]) {
      const cards = Array.from({ length: count }, (_, i) => ({
        title: '案' + i,
        items: [
          { label: '料金', value: i },
          { label: '特典', value: 'あり' },
        ],
      }));
      await render(
        fence(
          stack(
            { type: 'heading', props: { text: '候補' } },
            { type: 'text', props: { text: '**比較**' } },
            { type: 'comparison', props: { cards } },
            stack({ type: 'steps', props: { items: ['確認', '決定'] } }),
          ),
        ),
      );
      expect(container.querySelector('h3')?.textContent).toBe('候補');
      expect(container.querySelector('p')?.textContent).toBe('**比較**');
      expect(container.querySelectorAll('section dl')).toHaveLength(count);
      expect(container.querySelectorAll('dt')).toHaveLength(2 * count);
      expect(container.querySelector('dd')?.textContent).toBe('0');
      expect(container.querySelector('ol li:nth-child(2)')?.textContent).toBe('決定');
      assertInert();
    }
  });

  it('updates the cards, both graph geometries and their tables locally, then reopens at the declared values', async () => {
    const content = fence(interactive);
    await render(content);
    const range = container.querySelector<HTMLInputElement>('input[type=range]')!;
    const menu = container.querySelector('select')!;
    const summary = container.querySelector('summary')!;
    expect(range.getAttribute('aria-label')).toBe('人数');
    expect(range.getAttribute('aria-valuetext')).toBe('2人');
    expect(menu.getAttribute('aria-label')).toBe('プラン');
    expect(container.querySelectorAll('figure')).toHaveLength(2);
    expect(container.querySelector('[role=img][aria-label="予算の棒グラフ"] svg')).not.toBeNull();
    expect(
      container.querySelector('[role=img][aria-label="予算の折れ線グラフ"] svg'),
    ).not.toBeNull();
    expect(container.querySelector('figcaption')?.textContent).toBe('予算');
    expect(container.querySelector('.visual-axis')?.textContent).toBe('費用（円）');
    expect(container.querySelector('.visual-x')?.textContent).toBe('月');
    expect(container.querySelectorAll('table[aria-label="予算の値"]')).toHaveLength(2);
    expect(container.querySelector('thead')?.textContent).toBe('月見積（円）上限（円）');
    expect(container.querySelectorAll('.recharts-line-curve')).toHaveLength(2);
    expect(container.querySelector('pattern')).not.toBeNull();
    expect(container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(4);
    const path = (selector: string) => container.querySelector(selector)!.getAttribute('d');
    const bar = () => path('.recharts-bar-rectangle path');
    const line = () => path('.recharts-line-curve');
    const original = [bar(), line()];
    function check(value: number) {
      expect(container.querySelector('output')?.textContent).toBe(value + '円');
      expect(
        Array.from(
          container.querySelectorAll('tbody tr:first-child td:first-of-type'),
          (node) => node.textContent,
        ),
      ).toEqual([String(value), String(value)]);
      assertInert();
    }
    check(20);
    // jsdom has no native keyboard defaults. Verify the key is not consumed and
    // deliver the same native value/input or activation that the browser would.
    key(range, 'ArrowRight');
    await act(async () => {
      range.stepUp();
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    check(30);
    expect(bar()).not.toBe(original[0]);
    expect(line()).not.toBe(original[1]);
    key(menu, 'ArrowDown');
    await act(async () => {
      menu.selectedIndex = 1;
      menu.dispatchEvent(new Event('change', { bubbles: true }));
    });
    check(15);
    key(summary, 'Enter');
    await act(async () => summary.click());
    expect(container.querySelector('details')!.open).toBe(true);
    await render('別の回答');
    await render(content);
    check(20);
    expect([bar(), line()]).toEqual(original);
  });

  it('shows division by zero on the card and chart without losing valid data, and recovers', async () => {
    const division = { op: '/', args: [12, { ref: 'n' }] };
    await render(
      fence(
        stack(
          { ...slider, props: { ...slider.props, value: 0 } },
          metric(division),
          chart('line', division),
        ),
      ),
    );
    expect(container.querySelector('output')?.textContent).toBe('計算できません');
    expect(container.querySelector('td')?.textContent).toBe('計算できません');
    expect(container.querySelector('tbody tr:last-child td')?.textContent).toBe('25');
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    const range = container.querySelector('input')!;
    await act(async () => {
      range.stepUp();
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelector('output')?.textContent).toBe('12円');
    expect(container.textContent).not.toContain('計算できません');
    assertInert();
  });

  it('counts fences across command cards before partitioning and keeps state per fence', async () => {
    const item = fence(stack(slider, metric({ ref: 'n' })));
    const content = Array.from({ length: 5 }, (_, i) =>
      i % 2 ? item.replaceAll('~~~', '```') : item,
    ).join('\n\n');
    await act(async () =>
      root.render(
        <OrderedReply
          source={content}
          finalSource={content}
          cards={[{ offset: item.length, element: <span key="cmd">コマンド</span> }]}
          isStreaming={false}
        />,
      ),
    );
    await act(() => vi.dynamicImportSettled());
    expect(container.querySelectorAll('.md-visual')).toHaveLength(4);
    expect(container.querySelectorAll('pre')).toHaveLength(1);
    expect(container.textContent).toContain('上限');
    const range = container.querySelector('input')!;
    await act(async () => {
      range.stepUp();
      range.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(Array.from(container.querySelectorAll('output'), (o) => o.textContent)).toEqual([
      '3円',
      '2円',
      '2円',
      '2円',
    ]);
  });

  it('limits the aggregate source length separately from the fence count', async () => {
    const block = fence(JSON.stringify(metric(1)) + ' '.repeat(14000));
    await render([block, block, block].join('\n\n'));
    expect(container.querySelectorAll('output')).toHaveLength(2);
    expect(container.querySelectorAll('pre')).toHaveLength(1);
    expect(container.textContent).toContain('上限');
  });

  const many = Array(49).fill(1);
  const deep = (depth: number): unknown => (depth ? stack(deep(depth - 1)) : metric(1));
  const tree = (depth: number): unknown =>
    depth ? { op: '+', args: [tree(depth - 1), tree(depth - 1)] } : 1;
  const bad = [
    '{',
    'not JSON',
    '{}',
    '['.repeat(8000) + ']'.repeat(8000),
    '{"type":"text","props":{"text":"ok","__proto__":{"x":1}}}',
    ...['NaN', '1e999', '1e90', 'Infinity'].map(
      (v) => '{"type":"metric","props":{"label":"額","value":' + v + '}}',
    ),
    ...[
      'https://example.org',
      '//example.org',
      '<img src=x>',
      '<svg onload="x">',
      'data:text/html,x',
      '[link](a)',
      '[link][ref]',
      'tel:1234',
      '![img](x)',
      'javascript:x',
    ].map((text) => ({ type: 'text', props: { text } })),
    ...[
      'class',
      'style',
      'color',
      'onClick',
      'href',
      'src',
      'html',
      'action',
      'on',
      'watch',
      'visible',
      '$state',
    ].map((key) => ({ type: 'text', props: { text: '例', [key]: 'x' } })),
    { ...slider, on: { change: { action: 'submit' } } },
    { type: 'other', props: {} },
    { type: 'heading', props: { text: 'a'.repeat(61) } },
    metric('1+2'),
    metric({ op: 'eval', args: [1, 2] }),
    metric({ op: 'round', args: [1, 2] }),
    metric({ ref: 'unknown' }),
    metric({ $bindState: '/n' }),
    stack(slider, slider),
    stack({ ...slider, props: { ...slider.props, id: 'constructor' } }),
    stack(...Array(24).fill(metric(1))),
    deep(5),
    metric(tree(6)),
    { type: 'comparison', props: { cards: [] } },
    {
      type: 'bar',
      props: { title: '図', labels: many.map(String), series: [{ name: '数', values: many }] },
    },
    {
      type: 'line',
      props: {
        title: '図',
        labels: ['a'],
        series: Array.from({ length: 5 }, (_, i) => ({ name: String(i), values: [1] })),
      },
    },
    {
      type: 'line',
      props: { title: '図', labels: ['a'], series: [{ name: '数', values: [1, 2] }] },
    },
    stack(...Array(5).fill(chart('bar', 1))),
    ' '.repeat(20001) + JSON.stringify(metric(1)),
  ];
  it.each(
    bad.map(
      (value, index) =>
        [
          index,
          typeof value === 'string' ? value : JSON.stringify(stack(metric(1), value)),
        ] as const,
    ),
  )('keeps the entire source and conversation for rejected input %i', async (_index, source) => {
    await render('前文\n\n' + fence(source) + '\n\n後文');
    expect(container.querySelector('pre code')?.textContent).toBe(source + '\n');
    expect(container.querySelector('.visual-reason')?.textContent).toBeTruthy();
    expect(container.querySelector('.md-visual, output')).toBeNull();
    expect(container.textContent).toContain('前文');
    expect(container.textContent).toContain('後文');
    assertInert();
  });
});
