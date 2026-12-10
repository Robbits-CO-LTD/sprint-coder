import type { TurnSkillSelection } from '@sprint-coder/contracts';

/**
 * The store keeps one entry per Turn that activated a Skill, so a Skill used in three Turns
 * appears three times. The composer shows each Skill once, in the order it first fired.
 */
export function uniqueActivatedSkillNames(
  activated: readonly { ref: TurnSkillSelection['ref']; name: string }[],
): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const { ref, name } of activated) {
    const key = `${ref.source}/${ref.skillId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}
