import { createContext, lazy, useContext, useMemo, useState, type ReactNode } from 'react';
import { nestedToFlat } from '@json-render/core';
import {
  JSONUIProvider,
  Renderer,
  useStateStore,
  type ComponentRenderProps,
} from '@json-render/react';
import { calculate, formatNumber, parseVisual, type Leaf } from './visual-spec';
import { VisualBoundary } from './VisualBlock';
import './visual.css';

const VisualChart = lazy(() => import('./VisualChart'));
const FailureContext = createContext<() => void>(() => {});

type Props<K extends Leaf['type']> = Extract<Leaf, { type: K }>['props'];

// json-render normally swallows individual component errors. Catch them inside its
// boundary so a broken chart never leaves a misleading partial comparison.
function part<P extends object>(View: (props: P) => ReactNode) {
  return function Part({ element }: ComponentRenderProps<P>) {
    const fail = useContext(FailureContext);
    return (
      <VisualBoundary onError={fail}>
        <View {...element.props} />
      </VisualBoundary>
    );
  };
}

const registry = {
  stack: ({ children }: ComponentRenderProps) => <div className="visual-stack">{children}</div>,
  heading: part(({ text }: Props<'heading'>) => <h3>{text}</h3>),
  text: part(({ text }: Props<'text'>) => <p>{text}</p>),
  steps: part(({ items }: Props<'steps'>) => (
    <ol>
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ol>
  )),
  comparison: part(({ cards }: Props<'comparison'>) => (
    <div className="visual-comparison">
      {cards.map(({ title, items }, index) => (
        <section className="visual-card" key={index}>
          <strong>{title}</strong>
          <dl>
            {items.map(({ label, value }, i) => (
              <div key={i}>
                <dt>{label}</dt>
                <dd>{typeof value === 'number' ? formatNumber(value) : value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  )),
  metric: part(Metric),
  slider: part(Slider),
  select: part(Select),
  bar: part((props: Props<'bar'>) => <VisualChart kind="bar" chart={props} />),
  line: part((props: Props<'line'>) => <VisualChart kind="line" chart={props} />),
};

function Metric({ label, value, description, unit }: Props<'metric'>) {
  const { state } = useStateStore();
  const result = calculate(value, state);
  return (
    <div className="visual-card">
      <span>{label}</span>
      <output aria-label={label}>
        {result === null ? (
          '計算できません'
        ) : (
          <>
            {formatNumber(result)}
            <small>{unit}</small>
          </>
        )}
      </output>
      {description && <span>{description}</span>}
    </div>
  );
}

function Slider({ id, label, min, max, step, unit }: Props<'slider'>) {
  const { state, set } = useStateStore();
  const value = Number(state[id]);
  return (
    <label className="visual-control">
      <span>{label}</span>
      <strong>
        {formatNumber(value)}
        {unit}
      </strong>
      <input
        type="range"
        aria-label={label}
        aria-valuetext={formatNumber(value) + (unit ?? '')}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => set('/' + id, event.currentTarget.valueAsNumber)}
      />
    </label>
  );
}

function Select({ id, label, options }: Props<'select'>) {
  const { state, set } = useStateStore();
  return (
    <label className="visual-control">
      <span>{label}</span>
      <select
        aria-label={label}
        value={Number(state[id])}
        onChange={(event) => set('/' + id, Number(event.currentTarget.value))}
      >
        {options.map(({ label, value }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function Visual({
  source,
  fallback,
}: {
  source: string;
  fallback: (reason: string) => ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const parsed = useMemo(() => {
    const result = parseVisual(source);
    return 'reason' in result ? result : { spec: nestedToFlat(result.tree), inputs: result.inputs };
  }, [source]);
  if ('reason' in parsed) return fallback(parsed.reason);
  if (failed) return fallback('図を表示できません。');
  return (
    <div className="md-visual">
      <FailureContext.Provider value={() => setFailed(true)}>
        <JSONUIProvider registry={registry} initialState={parsed.inputs}>
          <Renderer spec={parsed.spec} registry={registry} />
        </JSONUIProvider>
      </FailureContext.Provider>
    </div>
  );
}
