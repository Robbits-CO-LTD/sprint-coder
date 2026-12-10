import type { TurnSkillSelection } from '@sprint-coder/contracts';

/**
 * The store keeps one entry per Turn that activated a Skill, so a Skill used in three Turns
 * appears three times. The composer shows each Skill once, in the order it first fired. Two
 * different Skills that share a name get their source added (`review（builtin）`) so they can be
 * told apart.
 */
export function uniqueActivatedSkillNames(
  activated: readonly { ref: TurnSkillSelection['ref']; name: string }[],
): string[] {
  const seen = new Set<string>();
  const skills: { source: string; name: string }[] = [];
  for (const { ref, name } of activated) {
    const key = `${ref.source}/${ref.skillId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    skills.push({ source: ref.source, name });
  }
  const uses = new Map<string, number>();
  for (const { name } of skills) uses.set(name, (uses.get(name) ?? 0) + 1);
  return skills.map(({ source, name }) =>
    (uses.get(name) ?? 0) > 1 ? `${name}（${source}）` : name,
  );
}
