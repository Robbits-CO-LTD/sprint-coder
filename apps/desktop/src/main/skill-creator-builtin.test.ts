import { describe, expect, it } from 'vitest';
import {
  bindBuiltinSkillCreatorForTurn,
  BUILTIN_SKILL_CREATOR_DIGEST,
} from './skill-creator-builtin';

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
