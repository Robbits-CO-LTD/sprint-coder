import { describe, expect, it } from 'vitest';
import { skillFileChanges } from './skill-update-diff';

describe('skillFileChanges', () => {
  it('lists added, changed and removed files, SKILL.md first, and skips unchanged ones', () => {
    const changes = skillFileChanges(
      [
        { path: 'references/old.md', content: 'gone\n' },
        { path: 'SKILL.md', content: 'a\nb\nc\nd\ne\nf\ng\n' },
        { path: 'references/same.md', content: 'same\n' },
      ],
      [
        { path: 'SKILL.md', content: 'a\nb\nc\nD\ne\nf\ng\n' },
        { path: 'references/same.md', content: 'same\n' },
        { path: 'references/new.md', content: 'fresh\n' },
      ],
    );

    expect(changes).toEqual([
      { path: 'SKILL.md', status: 'changed', diff: '  b\n  c\n- d\n+ D\n  e\n  f' },
      { path: 'references/new.md', status: 'added', diff: '+ fresh' },
      { path: 'references/old.md', status: 'removed', diff: '- gone' },
    ]);
  });

  it('marks the lines skipped between two distant changes', () => {
    const before = Array.from({ length: 12 }, (_, index) => `line ${index}`).join('\n');
    const after = before.replace('line 1', 'LINE 1').replace('line 10', 'LINE 10');
    const [change] = skillFileChanges(
      [{ path: 'SKILL.md', content: before }],
      [{ path: 'SKILL.md', content: after }],
    );
    expect(change?.diff.split('\n')).toContain('…');
    expect(change?.diff).toContain('- line 1\n+ LINE 1');
    expect(change?.diff).toContain('- line 10\n+ LINE 10');
  });
});
