import { beforeEach, describe, expect, it } from 'vitest';
import { applyFileEditFrame, clearFileEdits, readFileEdits } from './file-edit-buffer';

describe('file edit buffer multi-root identity', () => {
  beforeEach(() => clearFileEdits());

  it('does not collapse identical relative paths from different roots', () => {
    for (const [rootId, rootLabel, text] of [
      ['root-a', 'test1', 'from a'],
      ['root-b', 'test2', 'from b'],
    ] as const)
      applyFileEditFrame(
        {
          taskId: 'task-1',
          turnId: 'turn-1',
          rootId,
          rootLabel,
          path: 'src/index.ts',
          text,
          complete: true,
          source: 'disk',
          baseline: null,
        },
        'task-1',
      );

    expect(readFileEdits()).toMatchObject([
      { rootId: 'root-b', rootLabel: 'test2', text: 'from b' },
      { rootId: 'root-a', rootLabel: 'test1', text: 'from a' },
    ]);
  });

  it('drops frames of a background Task instead of wiping the selected Task', () => {
    const frame = (taskId: string, path: string) => ({
      taskId,
      turnId: `turn-${taskId}`,
      rootId: 'root',
      rootLabel: 'root',
      path,
      text: 'body',
      complete: false,
      source: 'stream' as const,
      baseline: null,
    });
    expect(applyFileEditFrame(frame('task-b', 'b.ts'), 'task-b')).toBe(true);
    expect(applyFileEditFrame(frame('task-a', 'a.ts'), 'task-b')).toBe(false);
    expect(applyFileEditFrame(frame('task-b', 'b2.ts'), 'task-b')).toBe(true);
    expect(readFileEdits().map((edit) => edit.path)).toEqual(['b2.ts', 'b.ts']);
  });
});
