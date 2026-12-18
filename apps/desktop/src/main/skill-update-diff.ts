/**
 * What a Skill update changes, file by file, for the person to read on the approval card before it
 * is applied (issue #1637). Lines starting with "-" are removed, "+" added, "  " unchanged context.
 */
export type SkillFileChange = Readonly<{
  path: string;
  status: 'added' | 'changed' | 'removed';
  diff: string;
}>;

type SkillFile = Readonly<{ path: string; content: string }>;

export const SKILL_UPDATE_NOT_EDITABLE_MESSAGE =
  '直接書き換えられるのは、作成・取り込み済み（created）のSkillだけです。組み込みやCLIのSkillを直すときは、新しい名前でコピーを作成してください。';
export const SKILL_UPDATE_NOT_SELECTED_MESSAGE =
  '改善するSkillがこの依頼で選ばれていません。入力欄の / で対象のSkillを選んでから、もう一度依頼してください。';

const CONTEXT_LINES = 2;
/** Above this many line pairs the table would be too large; the file is shown as replaced. */
const MAX_LCS_CELLS = 4_000_000;

export function skillFileChanges(
  before: readonly SkillFile[],
  after: readonly SkillFile[],
): SkillFileChange[] {
  const previous = new Map(before.map((file) => [file.path, file.content]));
  const next = new Map(after.map((file) => [file.path, file.content]));
  const paths = [...new Set([...previous.keys(), ...next.keys()])].sort((left, right) =>
    left === 'SKILL.md' ? -1 : right === 'SKILL.md' ? 1 : left.localeCompare(right),
  );
  const changes: SkillFileChange[] = [];
  for (const path of paths) {
    const old = previous.get(path);
    const now = next.get(path);
    if (old === now) continue;
    if (old === undefined)
      changes.push({ path, status: 'added', diff: limit(lines(now!).map((line) => `+ ${line}`)) });
    else if (now === undefined)
      changes.push({ path, status: 'removed', diff: limit(lines(old).map((line) => `- ${line}`)) });
    else changes.push({ path, status: 'changed', diff: lineDiff(old, now) });
  }
  return changes;
}

function lines(text: string): string[] {
  const split = text.split(/\r?\n/u);
  if (split.length > 1 && split[split.length - 1] === '') split.pop();
  return split;
}

/**
 * Every changed line is kept: the approval card must show all of what is approved, and a change
 * too large to show is refused there with its reason rather than shown cut short.
 */
function limit(output: string[]): string {
  return output.join('\n');
}

function lineDiff(before: string, after: string): string {
  const a = lines(before);
  const b = lines(after);
  if (a.length * b.length > MAX_LCS_CELLS)
    return limit([...a.map((line) => `- ${line}`), ...b.map((line) => `+ ${line}`)]);
  // Longest common subsequence over lines, then a walk that emits kept, removed and added lines.
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  const ops: { kind: ' ' | '-' | '+'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]! });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      ops.push({ kind: '-', line: a[i]! });
      i += 1;
    } else {
      ops.push({ kind: '+', line: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) ops.push({ kind: '-', line: a[i++]! });
  while (j < b.length) ops.push({ kind: '+', line: b[j++]! });
  // Only the changed lines and a little context around them.
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, index) => {
    if (op.kind === ' ') return;
    for (
      let k = Math.max(0, index - CONTEXT_LINES);
      k <= Math.min(ops.length - 1, index + CONTEXT_LINES);
      k += 1
    )
      keep[k] = true;
  });
  const output: string[] = [];
  let skipped = false;
  ops.forEach((op, index) => {
    if (!keep[index]) {
      skipped = true;
      return;
    }
    if (skipped && output.length > 0) output.push('…');
    skipped = false;
    output.push(`${op.kind} ${op.line}`);
  });
  return limit(output);
}
