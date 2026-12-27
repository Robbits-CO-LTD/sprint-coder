import { z } from 'zod';

// Text is only ever rendered as text. Refuse addresses and markup, but keep "<5 ms" and "React:19".
const resourceOrMarkup =
  /<[a-z!/?]|\/\/|\b(?:data|file|javascript|vbscript|mailto|blob|tel|sms):|www\.|url\s*\(|\]\s*(?:\(|\[)|\p{Cc}/iu;
const text = (length: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(length)
    .refine((value) => !resourceOrMarkup.test(value));
const label = text(60);
const unit = text(16).optional();
const number = z.number().finite().min(-1e12).max(1e12);
const id = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,23}$/)
  .refine((key) => !Object.hasOwn(Object.prototype, key));

const operator = z.enum(['+', '-', '*', '/', 'min', 'max', 'round']);
export type Expression =
  number | { ref: string } | { op: z.infer<typeof operator>; args: Expression[] };
const expression: z.ZodType<Expression> = z.lazy(() =>
  z.union([
    number,
    z.strictObject({ ref: id }),
    z
      .strictObject({ op: operator, args: z.array(expression).min(1).max(2) })
      .refine(({ op, args }) => args.length === (op === 'round' ? 1 : 2)),
  ]),
);

const chart = z
  .strictObject({
    title: label,
    xLabel: label.optional(),
    yLabel: label.optional(),
    unit,
    labels: z.array(label).min(1).max(48),
    series: z
      .array(
        z.strictObject({
          name: label,
          values: z.array(expression).min(1).max(48),
        }),
      )
      .min(1)
      .max(4),
  })
  .refine(
    ({ labels, series }) =>
      series.every(({ values }) => values.length === labels.length) &&
      new Set(series.map(({ name }) => name)).size === series.length,
  );
export type ChartProps = z.infer<typeof chart>;

const slider = z
  .strictObject({
    id,
    label,
    min: number,
    max: number,
    value: number,
    step: number.positive().default(1),
    unit,
  })
  .refine(({ min, max, value, step }) => {
    const steps = (value - min) / step;
    return (
      min < max &&
      value >= min &&
      value <= max &&
      step <= max - min &&
      (max - min) / step <= 10000 &&
      Math.abs(steps - Math.round(steps)) < 1e-8
    );
  });
const select = z
  .strictObject({
    id,
    label,
    value: number,
    options: z
      .array(z.strictObject({ label, value: number }))
      .min(2)
      .max(8),
  })
  .refine(
    ({ options, value }) =>
      options.some((option) => option.value === value) &&
      new Set(options.map((option) => option.value)).size === options.length,
  );
const comparison = z.strictObject({
  cards: z
    .array(
      z.strictObject({
        title: label,
        items: z
          .array(z.strictObject({ label, value: z.union([text(100), number]) }))
          .min(1)
          .max(8),
      }),
    )
    .min(2)
    .max(4),
});

function component<T extends string, P extends z.ZodType>(type: T, props: P) {
  return z.strictObject({ type: z.literal(type), props });
}

const leaf = z.discriminatedUnion('type', [
  component('bar', chart),
  component('line', chart),
  component('comparison', comparison),
  component(
    'metric',
    z.strictObject({ label, value: expression, unit, description: text(120).optional() }),
  ),
  component('steps', z.strictObject({ items: z.array(text(120)).min(1).max(10) })),
  component('slider', slider),
  component('select', select),
  component('heading', z.strictObject({ text: label })),
  component('text', z.strictObject({ text: text(240) })),
]);
export type Leaf = z.infer<typeof leaf>;
type Visual = Leaf | { type: 'stack'; children: Visual[] };
const visual: z.ZodType<Visual> = z.lazy(() =>
  z.union([
    leaf,
    z.strictObject({ type: z.literal('stack'), children: z.array(visual).min(1).max(24) }),
  ]),
);

// Bound recursion before Zod descends into untrusted objects, including unknown fields.
function withinBudget(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (!value || typeof value !== 'object') return true;
  if (Object.hasOwn(value, '__proto__')) return false;
  const entries = Object.values(value);
  return entries.length <= 48 && entries.every((child) => withinBudget(child, depth + 1));
}

// 36,000 and 0.3, not 36000 and 0.30000000000000004. Small values keep four digits.
const readable = new Intl.NumberFormat('ja-JP', {
  maximumFractionDigits: 3,
  maximumSignificantDigits: 4,
  roundingPriority: 'morePrecision',
} as Intl.NumberFormatOptions);
export const formatNumber = (value: number): string => readable.format(value);

type Result = { reason: string } | { tree: Visual; inputs: Record<string, number> };
export function parseVisual(source: string): Result {
  if (source.length > 20000) return { reason: '図の文字数が上限を超えています。' };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { reason: '図のJSONを読み取れません。' };
  }
  if (!withinBudget(raw)) return { reason: '図の構造が上限を超えているか、不正です。' };
  const parsed = visual.safeParse(raw, { jitless: true });
  if (!parsed.success) return { reason: '図の形式や値を確認してください。' };

  const inputs = new Map<string, number>();
  const refs = new Set<string>();
  let components = 0;
  let charts = 0;
  let points = 0;

  function checkExpression(expr: Expression) {
    let size = 0;
    function visit(value: Expression, depth: number): boolean {
      if (++size > 63 || depth > 8) return false;
      if (typeof value === 'number') return true;
      if ('ref' in value) {
        refs.add(value.ref);
        return true;
      }
      return value.args.every((arg) => visit(arg, depth + 1));
    }
    return visit(expr, 1);
  }

  function check(node: Visual, depth: number): boolean {
    if (++components > 24 || depth > 5) return false;
    switch (node.type) {
      case 'stack':
        return node.children.every((child) => check(child, depth + 1));
      case 'slider':
      case 'select':
        if (inputs.has(node.props.id)) return false;
        inputs.set(node.props.id, node.props.value);
        return true;
      case 'metric':
        return checkExpression(node.props.value);
      case 'bar':
      case 'line':
        points += node.props.labels.length * node.props.series.length;
        return (
          ++charts <= 4 &&
          points <= 256 &&
          node.props.series.every(({ values }) => values.every(checkExpression))
        );
      default:
        return true;
    }
  }
  if (!check(parsed.data, 1)) return { reason: '図の上限を超えているか、入力が重複しています。' };
  if ([...refs].some((ref) => !inputs.has(ref))) return { reason: '図の入力が見つかりません。' };
  return { tree: parsed.data, inputs: Object.fromEntries(inputs) };
}

export function calculate(
  expr: Expression,
  inputs: Readonly<Record<string, unknown>>,
): number | null {
  if (typeof expr === 'number') return Number.isFinite(expr) ? expr : null;
  if ('ref' in expr) {
    const value = inputs[expr.ref];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  const [a, b] = expr.args.map((arg) => calculate(arg, inputs));
  if (a == null) return null;
  if (expr.op === 'round') return Math.round(a);
  if (b == null) return null;
  let result: number;
  switch (expr.op) {
    case '+':
      result = a + b;
      break;
    case '-':
      result = a - b;
      break;
    case '*':
      result = a * b;
      break;
    case '/':
      if (b === 0) return null;
      result = a / b;
      break;
    case 'min':
      result = Math.min(a, b);
      break;
    case 'max':
      result = Math.max(a, b);
      break;
  }
  return Number.isFinite(result) ? result : null;
}
