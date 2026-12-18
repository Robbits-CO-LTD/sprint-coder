import type { SkillCatalogItem, TurnSkillSelection } from '@sprint-coder/contracts';
import { expect, expectTypeOf, it } from 'vitest';
import { groupActivatedSkillsByTurn, uniqueActivatedSkillNames } from './activated-skill-names';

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

it('labels two Skills that share a name with their source so they can be told apart', () => {
  const names = uniqueActivatedSkillNames([
    { ref: ref('builtin', 'review'), name: 'review' },
    { ref: ref('user', 'review'), name: 'review' },
    { ref: ref('builtin', 'review'), name: 'review' },
    { ref: ref('user', 'lint'), name: 'lint' },
  ]);
  expect(names).toEqual(['review（builtin）', 'review（user）', 'lint']);
  expect(new Set(names).size).toBe(names.length);
});

const alpha = {
  ref: { source: 'created', skillId: 'alpha', digest: 'a'.repeat(64) },
  name: 'Alpha',
} as const;
const beta = {
  ref: { source: 'builtin', skillId: 'beta', digest: 'b'.repeat(64) },
  name: 'Beta',
} as const;

function activation(turnId: string, skill: { ref: TurnSkillSelection['ref']; name: string }) {
  return { turnId, ...skill };
}

it('keeps A/B/A usage by Turn when an earlier Turn arrives after the latest one', () => {
  const byTurn = groupActivatedSkillsByTurn([
    activation('turn-1', alpha),
    activation('turn-3', alpha),
    activation('turn-2', beta),
  ]);

  expect(byTurn.get('turn-1')).toEqual([{ ...alpha, label: 'Alpha' }]);
  expect(byTurn.get('turn-2')).toEqual([{ ...beta, label: 'Beta' }]);
  expect(byTurn.get('turn-3')).toEqual([{ ...alpha, label: 'Alpha' }]);
  expect(byTurn.has('another-turn')).toBe(false);
});

it('deduplicates the complete ref while retaining saved names and distinct revisions', () => {
  const oldAlpha = { ...alpha, name: 'Alpha at activation' };
  const newAlpha = { ...alpha, ref: { ...alpha.ref, digest: 'c'.repeat(64) } };
  const byTurn = groupActivatedSkillsByTurn([
    activation('turn-1', oldAlpha),
    activation('turn-1', newAlpha),
    activation('turn-1', { ...oldAlpha, ref: { ...oldAlpha.ref } }),
  ]);

  expect(byTurn.get('turn-1')).toEqual([
    { ...oldAlpha, label: 'Alpha at activation' },
    { ...newAlpha, label: 'Alpha' },
  ]);
  expect(uniqueActivatedSkillNames([oldAlpha, newAlpha])).toEqual(['Alpha at activation']);
});

it('adds source labels only when names match within the same Turn', () => {
  const sameNameFromBuiltin = { ...beta, name: alpha.name };
  const byTurn = groupActivatedSkillsByTurn([
    activation('turn-1', alpha),
    activation('turn-1', sameNameFromBuiltin),
    activation('turn-2', alpha),
  ]);

  expect(byTurn.get('turn-1')).toEqual([
    { ...alpha, label: 'Alpha（created）' },
    { ...sameNameFromBuiltin, label: 'Alpha（builtin）' },
  ]);
  expect(byTurn.get('turn-2')).toEqual([{ ...alpha, label: 'Alpha' }]);
});

it('does not derive history from manual selections or catalog candidates', () => {
  type Activation = Parameters<typeof groupActivatedSkillsByTurn>[0][number];
  expectTypeOf<TurnSkillSelection>().not.toExtend<Activation>();
  expectTypeOf<SkillCatalogItem>().not.toExtend<Activation>();
  expect(groupActivatedSkillsByTurn([]).size).toBe(0);
});
