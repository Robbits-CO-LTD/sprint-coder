import { useId } from 'react';
import { useStateStore } from '@json-render/react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from 'recharts';
import { calculate, formatNumber, type ChartProps } from './visual-spec';

const colors = ['var(--accent)', 'var(--success)', 'var(--warning)', 'var(--ai-accent)'] as const;
const dashes = ['none', '8 4', '2 3', '8 3 2 3'];
const compact = new Intl.NumberFormat('ja-JP', {
  notation: 'compact',
  maximumSignificantDigits: 3,
});

export default function VisualChart({ kind, chart }: { kind: 'bar' | 'line'; chart: ChartProps }) {
  const { state } = useStateStore();
  const id = useId();
  const { title, series, labels, unit, xLabel, yLabel } = chart;
  const data = labels.map((label, index) => ({
    label,
    values: series.map(({ values }) => calculate(values[index]!, state)),
  }));
  const invalid = data.some(({ values }) => values.includes(null));
  const Chart = kind === 'bar' ? BarChart : LineChart;
  const yTitle = [yLabel, unit && '（' + unit + '）'].join('');
  const fill = (index: number) => (index === 0 ? colors[0] : 'url(#' + id + '-' + index + ')');

  return (
    <figure className="visual-chart">
      <figcaption>{title}</figcaption>
      <div className="visual-legend">
        {series.map(({ name }, i) => (
          <span key={name}>
            <svg width="24" height="12" aria-hidden="true">
              {kind === 'bar' ? (
                <>
                  {i > 0 && (
                    <defs>
                      <pattern
                        id={id + '-' + i}
                        width="5"
                        height="5"
                        patternUnits="userSpaceOnUse"
                        patternTransform={'rotate(' + [0, 45, -45, 90][i] + ')'}
                      >
                        <rect width="3.5" height="5" fill={colors[i]} />
                      </pattern>
                    </defs>
                  )}
                  <rect width="24" height="12" fill={fill(i)} />
                </>
              ) : (
                <line
                  x2="24"
                  y1="6"
                  y2="6"
                  stroke={colors[i]}
                  strokeWidth="2.5"
                  strokeDasharray={dashes[i]}
                />
              )}
            </svg>
            {name}
          </span>
        ))}
      </div>
      {yTitle && <div className="visual-axis">{yTitle}</div>}
      <div
        role="img"
        aria-label={title + (kind === 'bar' ? 'の棒グラフ' : 'の折れ線グラフ')}
        className="visual-plot"
      >
        <ResponsiveContainer
          width="100%"
          height={210}
          initialDimension={{ width: 280, height: 210 }}
          minWidth={labels.length * (kind === 'bar' ? series.length * 6 + 5 : 12) + 68}
        >
          <Chart
            data={data}
            accessibilityLayer={false}
            margin={{ top: 8, right: 12, bottom: 0, left: 0 }}
            barGap={1}
          >
            <CartesianGrid vertical={false} stroke="var(--hairline-strong)" />
            <XAxis
              dataKey="label"
              stroke="var(--text-secondary)"
              tickLine={false}
              fontSize={12}
              tickFormatter={(value: string) =>
                Array.from(value).length > 8 ? Array.from(value).slice(0, 7).join('') + '…' : value
              }
            />
            <YAxis
              stroke="var(--text-secondary)"
              tickLine={false}
              axisLine={false}
              fontSize={11}
              tickFormatter={(value: number) => compact.format(value)}
            />
            {series.map(({ name }, i) =>
              kind === 'bar' ? (
                <Bar
                  key={name}
                  dataKey={'values.' + i}
                  fill={fill(i)}
                  maxBarSize={50}
                  isAnimationActive={false}
                />
              ) : (
                <Line
                  key={name}
                  dataKey={'values.' + i}
                  stroke={colors[i]!}
                  strokeDasharray={dashes[i]!}
                  strokeWidth={2.5}
                  dot={{ r: 2 }}
                  activeDot={false}
                  isAnimationActive={false}
                />
              ),
            )}
          </Chart>
        </ResponsiveContainer>
      </div>
      {xLabel && <div className="visual-axis visual-x">{xLabel}</div>}
      {invalid && <span role="status">計算できません</span>}
      <details>
        <summary>値を表で見る</summary>
        <div className="md-table-wrap">
          <table aria-label={title + 'の値'}>
            <thead>
              <tr>
                <th scope="col">{xLabel ?? '項目'}</th>
                {series.map(({ name }) => (
                  <th scope="col" key={name}>
                    {name}
                    {unit && '（' + unit + '）'}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map(({ label, values }, i) => (
                <tr key={i}>
                  <th scope="row">{label}</th>
                  {values.map((value, j) => (
                    <td key={j}>{value === null ? '計算できません' : formatNumber(value)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
