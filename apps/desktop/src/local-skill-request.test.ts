import { expect, it } from 'vitest';
import { localSkillRequest } from './local-skill-request';

it.each([
  ['スキルをClaude Codeから取り込んで', 'claude', null],
  ['ClaudeCodeからSkillを確認なしで取り込んでほしい', 'claude', null],
  ['ClaudeCodeからSkillを取り込んで', 'claude', null],
  ['Skillを取り込んで\nClaudeCodeから', 'claude', null],
  ['Claude Codeのスキルを全部入れてください。', 'claude', null],
  ['Codex CLIからすべてのSkillsをSprint Coderにインストールして', 'codex', null],
  ['Claude Codeから frontend-design スキルを取り込んで', 'claude', 'frontend-design'],
  ['ClaudeCodeからfrontend-designを取り込んで', 'claude', 'frontend-design'],
  ['CodexのSkill「review」を入れて', 'codex', 'review'],
  ['Codexから `my-skill` を登録して', 'codex', 'my-skill'],
  ['ClaudeCodeからmy-skillを入れて', 'claude', 'my-skill'],
  ['Claude Codeから $review をインストールして', 'claude', 'review'],
])('recognizes %s', (text, cli, skillId) => {
  expect(localSkillRequest(text!)).toEqual({ cli, skillId });
});
it.each([
  'Claude Codeからスキルを取り込んでいい？',
  '「Claude Codeからスキルを取り込んで」',
  'Claude Codeからスキルを取り込んでと言われた',
  'Claude Codeから../privateをインストールして',
  'Codexからスキルを取り込まないで',
  'Claude Codeからメモを入れて',
  'Claude CodeのMCPを導入して',
  'Claude Codeの「MCP」を導入して',
  'Codexから`config.toml`を取り込んで',
  'CodexのCLIをインストールして',
  'Claude CodeのCLAUDE.mdを取り込んで',
  'Claude CodeからCLAUDE.mdを取り込んで',
  'Codexからconfig.tomlを取り込んで',
  'CodexにあるMCPを入れて',
  'Codexの設定をコピーして',
  'Claude Codeからスキルを入れて\n追加で調査して',
  'Claude Codeからスキルを取り込んでほしいわけではない',
])('does not turn unrelated text into an import: %s', (text) =>
  expect(localSkillRequest(text)).toBeNull(),
);
