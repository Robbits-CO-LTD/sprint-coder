import { expect, it } from 'vitest';
import { uniqueActivatedSkillNames } from './activated-skill-names';

const ref = (source: 'builtin' | 'user', skillId: string) =>
  ({ source, skillId, digest: `${skillId}-digest` }) as never;

it('lists a Skill activated in several Turns once, in first-activation order', () => {
  expect(
    uniqueActivatedSkillNames([
      { ref: ref('builtin', 'skill-creator'), name: 'skill-creator' },
      { ref: ref('user', 'review'), name: 'review' },
      { ref: ref('builtin', 'skill-creator'), name: 'skill-creator' },
      { ref: ref('builtin', 'skill-creator'), name: 'skill-creator' },
    ]),
  ).toEqual(['skill-creator', 'review']);
});

it('keeps two Skills that share a name but come from different sources', () => {
  expect(
    uniqueActivatedSkillNames([
      { ref: ref('builtin', 'review'), name: 'review' },
      { ref: ref('user', 'review'), name: 'review' },
    ]),
  ).toEqual(['review', 'review']);
});
