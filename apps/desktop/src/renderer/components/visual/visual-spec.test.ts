import { describe, expect, it } from 'vitest';
import { calculate, formatNumber, parseVisual, type Expression } from './visual-spec';

describe('visual expressions', () => {
  it('supports only numeric inputs, arithmetic, min/max and rounding', () => {
    const inputs = { a: 8, b: 3 };
    for (const [op, expected] of [
      ['+', 11],
      ['-', 5],
      ['*', 24],
      ['/', 8 / 3],
      ['min', 3],
      ['max', 8],
    ] as const) {
      expect(calculate({ op, args: [{ ref: 'a' }, { ref: 'b' }] }, inputs)).toBe(expected);
    }
    expect(calculate({ op: 'round', args: [{ op: '/', args: [8, 3] }] }, {})).toBe(3);
  });

  it('shows numbers for reading and accepts ordinary labels', () => {
    expect([36000, 0.1 + 0.2, 8 / 3, 0.0001234, 1234567.5, 0].map(formatNumber)).toEqual([
      '36,000',
      '0.3',
      '2.667',
      '0.0001234',
      '1,234,567.5',
      '0',
    ]);
    for (const text of ['<5 ms', 'React:19', '比率 a:b', '10 > 5'])
      expect(parseVisual(JSON.stringify({ type: 'text', props: { text } }))).toHaveProperty('tree');
  });

  it('propagates invalid results without converting them to zero', () => {
    expect(calculate(NaN, {})).toBeNull();
    expect(calculate({ ref: 'a' }, { a: NaN })).toBeNull();
    expect(calculate({ op: '*', args: [1e308, 2] }, {})).toBeNull();
    expect(calculate({ op: 'min', args: [{ op: '/', args: [1, 0] }, 4] }, {})).toBeNull();
  });

  it('limits expression depth and counts all scalar points in a single visual', () => {
    const nested = (depth: number): Expression =>
      depth === 1 ? 1 : { op: 'round', args: [nested(depth - 1)] };
    const parse = (depth: number) =>
      parseVisual(JSON.stringify({ type: 'metric', props: { label: '数', value: nested(depth) } }));
    expect(parse(8)).toHaveProperty('tree');
    expect(parse(9)).toHaveProperty('reason');
    const chart = (size: number) => ({
      type: 'bar',
      props: {
        title: '図',
        labels: Array.from({ length: size }, (_, i) => String(i)),
        series: Array.from({ length: 4 }, (_, i) => ({
          name: String(i),
          values: Array(size).fill(1),
        })),
      },
    });
    const charts = (size: number) =>
      parseVisual(JSON.stringify({ type: 'stack', children: [chart(48), chart(size)] }));
    expect(charts(16)).toHaveProperty('tree');
    expect(charts(17)).toHaveProperty('reason');
  });
});
