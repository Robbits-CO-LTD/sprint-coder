import type { TurnSkillSelection, TurnSnapshot } from '@sprint-coder/contracts';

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
  return disambiguateNames(skills);
}

type ActivatedSkill = NonNullable<TurnSnapshot['activatedSkills']>[number];
type TurnSkillDisplay = Omit<ActivatedSkill, 'turnId'> & { label: string };

/** Projects only saved activations. A delayed record stays with its own Turn. */
export function groupActivatedSkillsByTurn(
  activated: readonly ActivatedSkill[],
): ReadonlyMap<string, readonly TurnSkillDisplay[]> {
  const activationsByTurn = new Map<string, Map<string, ActivatedSkill>>();
  for (const entry of activated) {
    const { turnId, ref } = entry;
    let skills = activationsByTurn.get(turnId);
    if (skills === undefined) {
      skills = new Map();
      activationsByTurn.set(turnId, skills);
    }
    const key = JSON.stringify([ref.source, ref.skillId, ref.digest]);
    if (!skills.has(key)) skills.set(key, entry);
  }

  const displayByTurn = new Map<string, readonly TurnSkillDisplay[]>();
  for (const [turnId, skills] of activationsByTurn) {
    const entries = [...skills.values()];
    const labels = disambiguateNames(
      entries.map(({ ref, name }) => ({ source: ref.source, name })),
    );
    displayByTurn.set(
      turnId,
      entries.map(({ ref, name }, index) => ({ ref, name, label: labels[index]! })),
    );
  }
  return displayByTurn;
}

function disambiguateNames(skills: readonly { source: string; name: string }[]): string[] {
  const uses = new Map<string, number>();
  for (const { name } of skills) uses.set(name, (uses.get(name) ?? 0) + 1);
  return skills.map(({ source, name }) =>
    (uses.get(name) ?? 0) > 1 ? `${name}（${source}）` : name,
  );
}
