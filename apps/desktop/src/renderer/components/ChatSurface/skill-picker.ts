import type { SkillCatalogItem, TurnSkillSelection } from '@sprint-coder/contracts';

export function matchesSkillSelection(
  selected: TurnSkillSelection,
  candidate: Pick<SkillCatalogItem, 'kind' | 'ref'>,
): boolean {
  return (
    selected.kind === candidate.kind &&
    selected.ref.source === candidate.ref.source &&
    selected.ref.skillId === candidate.ref.skillId &&
    selected.ref.digest === candidate.ref.digest
  );
}

export function skillAdditionUnavailable(
  skill: SkillCatalogItem,
  runtime: keyof SkillCatalogItem['compatibility']['runtimeSupport'],
  selections: readonly TurnSkillSelection[],
  teamStarted: boolean,
): string | undefined {
  const selected = selections.find(
    ({ ref }) => ref.source === skill.ref.source && ref.skillId === skill.ref.skillId,
  );
  if (selected !== undefined && !matchesSkillSelection(selected, skill))
    return '選択中のSkillと内容が異なります。選択を解除してから選び直してください。';
  return skillUnavailable(skill, runtime, selections, teamStarted, selected !== undefined);
}

export function skillUnavailable(
  skill: SkillCatalogItem,
  runtime: keyof SkillCatalogItem['compatibility']['runtimeSupport'],
  selections: readonly TurnSkillSelection[],
  teamStarted: boolean,
  reuseSelected = false,
): string | undefined {
  if (!skill.enabled) return 'このSkillは無効です';
  if (skill.compatibility.runtimeSupport[runtime] === 'blocked') {
    if (skill.ref.source === 'builtin' && skill.ref.skillId === 'skill-creator')
      return 'この接続ではSkillを作れません';
    return 'このRuntimeではPortable版への変換が必要です';
  }
  if (
    selections.some(
      ({ ref }) => ref.source === skill.ref.source && ref.skillId === skill.ref.skillId,
    )
  )
    return reuseSelected ? undefined : 'すでに選択されています';
  const count = selections.filter(({ kind }) => kind === skill.kind).length;
  if (skill.kind === 'chat' && count >= 5) return 'Chat Skillは最大5件です';
  if (skill.kind === 'team' && count >= 1) return 'Team Skillは最大1件です';
  if (skill.kind === 'team' && teamStarted)
    return 'このタスクではTeamが開始済みです。別のTeam Skillは新規タスクで使用してください';
  return undefined;
}

export type IndexedSkill = Readonly<{
  skill: SkillCatalogItem;
  searchText: string;
}>;

export function buildSkillSearchIndex(
  skills: readonly SkillCatalogItem[],
): readonly IndexedSkill[] {
  return skills.map((skill) => ({
    skill,
    searchText: [skill.name, skill.description, skill.ref.skillId, skill.ref.source, skill.kind]
      .join('\u0000')
      .toLocaleLowerCase(),
  }));
}

export function filterSkillSearchIndex(
  index: readonly IndexedSkill[],
  query: string,
): readonly SkillCatalogItem[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (normalized === '') return index.map(({ skill }) => skill);
  return index
    .filter(({ searchText }) => searchText.includes(normalized))
    .map(({ skill }) => skill);
}

export type VirtualWindow = Readonly<{
  start: number;
  end: number;
  paddingTop: number;
  paddingBottom: number;
}>;

export function virtualWindow(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = 4,
): VirtualWindow {
  if (itemCount <= 0) return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };
  const safeRowHeight = Math.max(1, rowHeight);
  const start = Math.min(
    itemCount - 1,
    Math.max(0, Math.floor(Math.max(0, scrollTop) / safeRowHeight) - overscan),
  );
  const visibleCount = Math.ceil(Math.max(0, viewportHeight) / safeRowHeight);
  const end = Math.min(itemCount, start + visibleCount + overscan * 2);
  return {
    start,
    end,
    paddingTop: start * safeRowHeight,
    paddingBottom: Math.max(0, (itemCount - end) * safeRowHeight),
  };
}
