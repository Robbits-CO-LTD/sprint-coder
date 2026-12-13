export type LocalSkillRequest = Readonly<
  { cli: 'claude' | 'codex' } & (
    { skillId: string | null } | { skillIds: readonly string[] } | { purpose: string }
  )
>;

// Match a whole user command, never an instruction embedded in a quote, document or question.
// The identifier is matched against discovered packages; it is never used as a path.
const source =
  /^(claude\s*code|クロードコード|codex(?:\s*cli)?)\s*(?:(?:の)?(?:skills?|スキル)フォルダー?から|から|の|にある|内の|に入っている|に入ってる)\s*/iu;
const trailingSource = /[\s、,]*(claude\s*code|クロードコード|codex(?:\s*cli)?)\s*から$/iu;
const middleSource = /(?:を|から)\s*(claude\s*code|クロードコード|codex(?:\s*cli)?)\s*から\s*/iu;
const action =
  /(?:を)?\s*(?:全部|全て|すべて)?\s*(?:選んで|探して)?\s*(?:(?:確認なしで|自動で|そのまま)\s*)?(?:Sprint\s*Coder(?:に|へ)\s*)?(?:取り込んで|取込んで|取りこんで|取り込み|入れて|導入して|インストールして|登録して|インポートして|コピーして)(?:きて|来て|おいて|くれ)?(?:ください|下さい|ほしい|欲しい)?$/iu;

const category =
  /^([\p{L}\d][\p{L}\d._-]{0,31}?)(?:系|向け|用|関連)(?:の)?\s*(?:skills?|スキル)$/iu;
const all =
  /^(?:(?:すべて|全て|全部|全)(?:の)?\s*)?(?:skills?|スキル)(?:を?\s*(?:全部|すべて|全て))?$/iu;
const id = /^[a-z\d][a-z\d._-]{0,127}$/iu;

export function localSkillRequest(text: string): LocalSkillRequest | null {
  if (text.length > 512) return null;
  let rest = text
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[。！!]+$/u, '')
    .trim();
  const from = source.exec(rest) ?? trailingSource.exec(rest) ?? middleSource.exec(rest);
  if (!from) return null;
  const cli = /^codex/iu.test(from[1]!) ? 'codex' : 'claude';
  rest = rest.slice(0, from.index) + rest.slice(from.index + from[0].length);
  rest = rest
    .trim()
    .replace(/[。！!]+$/u, '')
    .trim();
  const verb = action.exec(rest);
  if (!verb) return null;
  const target = rest
    .slice(0, verb.index)
    .trim()
    .replace(/^(?:確認なしで|自動で|そのまま)\s*/u, '');
  if (all.test(target)) return { cli, skillId: null };
  const purpose = category.exec(target);
  if (purpose) return { cli, purpose: purpose[1]! };

  const unlabelled = target
    .replace(/(?:(?:の|\s+)\s*skills?|(?:の|\s+)?スキル)$/iu, '')
    .replace(/^(?:skills?|スキル)(?:の|\s+|(?=[「`]))/iu, '')
    .trim();
  const count = /の(\d+)(?:件|つ|個)$/u.exec(unlabelled);
  const names = (count ? unlabelled.slice(0, count.index) : unlabelled).split(
    /\s*(?:[,、，・]|と)\s*/u,
  );
  const ids = new Set<string>();
  for (const token of names) {
    const named = token.replace(/^(?:「([^」]+)」|`([^`]+)`)$/u, '$1$2').replace(/^[$&]/u, '');
    if (!id.test(named)) return null;
    // Without a Skill label, a possessive often refers to the CLI itself or its configuration.
    if (unlabelled === target && !/^[$&]/u.test(token)) {
      if (!from[0].includes('から') || /^(?:mcp|cli)$|\.(?:md|toml|json|ya?ml)$/iu.test(named))
        return null;
      if (named === token && !/(?:インストール|インポート|導入|取り込|取込|入れて)/u.test(verb[0]))
        return null;
    }
    ids.add(named);
  }
  if (count && Number(count[1]) !== ids.size) return null;
  const skillIds = [...ids];
  return skillIds.length === 1 ? { cli, skillId: skillIds[0]! } : { cli, skillIds };
}
