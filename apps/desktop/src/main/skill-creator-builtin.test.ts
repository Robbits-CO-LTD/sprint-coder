import { describe, expect, it } from 'vitest';
import {
  bindBuiltinSkillCreatorForTurn,
  bindSkillCreatorForImprovement,
  BUILTIN_SKILL_CREATOR_CONTENT,
  BUILTIN_SKILL_CREATOR_DIGEST,
} from './skill-creator-builtin';

// Issue #1637: a request to improve a picked Skill brings the Creator, and with it skill_update.
describe('Skill Creator for improving a picked Skill', () => {
  const picked = {
    kind: 'chat' as const,
    ref: { source: 'created' as const, skillId: 'release-notes', digest: 'a'.repeat(64) },
  };
  const creator = {
    kind: 'chat',
    ref: { source: 'builtin', skillId: 'skill-creator', digest: BUILTIN_SKILL_CREATOR_DIGEST },
  };

  it.each([
    'このSkillを改善して',
    'スキルの説明をもっと分かりやすく直して',
    'このスキルを最新の手順に更新してください',
    'Please improve this skill so it lists breaking changes first.',
  ])('adds the Creator for %s', (text) => {
    expect(bindSkillCreatorForImprovement(text, [picked])).toEqual([picked, creator]);
  });

  it.each([
    'このPRの修正点をレビューして',
    'リリースノートを更新して',
    'Use this skill to fix the build.',
  ])('leaves the selection alone for a request that uses the Skill: %s', (text) => {
    expect(bindSkillCreatorForImprovement(text, [picked])).toEqual([picked]);
  });

  it('needs a created chat Skill and adds the Creator only once', () => {
    const text = 'このSkillを改善して';
    expect(bindSkillCreatorForImprovement(text, [])).toEqual([]);
    const builtinOnly = [{ ...picked, ref: { ...picked.ref, source: 'builtin' as const } }];
    expect(bindSkillCreatorForImprovement(text, builtinOnly)).toEqual(builtinOnly);
    const team = [{ ...picked, kind: 'team' as const }];
    expect(bindSkillCreatorForImprovement(text, team)).toEqual(team);
    const both = [picked, creator] as const;
    expect(bindSkillCreatorForImprovement(text, both as never)).toEqual(both);
  });

  it('tells the model to improve with skill_update instead of reinstalling', () => {
    expect(BUILTIN_SKILL_CREATOR_CONTENT).toContain('skill_update へ skillId、kind');
    expect(BUILTIN_SKILL_CREATOR_CONTENT).toContain('skill_install で同名のSkillを作り直したり');
  });
});

describe('automatic Skill Creator selection', () => {
  it.each([
    '新しいSkillを作ってください',
    'この手順をスキルにして',
    '`rapid-commander` を Sprint Coder用に作って入れてください',
    'Please create a review skill for Sprint Coder.',
  ])('uses the built-in authoring workflow for %s', (text) => {
    const bound = bindBuiltinSkillCreatorForTurn(text, []);
    expect(bound).toEqual([
      {
        kind: 'chat',
        ref: { source: 'builtin', skillId: 'skill-creator', digest: BUILTIN_SKILL_CREATOR_DIGEST },
      },
    ]);
    expect(bindBuiltinSkillCreatorForTurn(text, bound)).toEqual(bound);
  });

  it.each([
    'このリポジトリから実装系Skillを入れて',
    '入れてください',
    '新しいSkillを作ってもらえますか？',
    '「Skillを作ってください」',
    'Skill Creatorの使い方を教えて',
  ])('does not attach the Creator to %s', (text) => {
    expect(bindBuiltinSkillCreatorForTurn(text, [])).toEqual([]);
  });
});
