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

it.each([
  'Codex から実装系スキルを導入してきて',
  'CodexのSkillフォルダーから実装系のSkillを全部取り込んで',
  'Codexの実装系のSkillを入れておいて',
  'Codex CLIにある実装向けのスキルをSprint Coderに取り込んでください',
  'Codexから実装系のskillを選んでインストールして',
])('recognizes an implementation category without treating it as a folder: %s', (text) => {
  expect(localSkillRequest(text)).toEqual({ cli: 'codex', purpose: '実装' });
});

it('accepts a counted list only when the count matches', () => {
  expect(localSkillRequest('Codexからreview、lint、testの3件を入れて')).toEqual({
    cli: 'codex',
    skillIds: ['review', 'lint', 'test'],
  });
  expect(localSkillRequest('Codexからreview、lintの3件を入れて')).toBeNull();
});

it('extracts only the explicitly named Skills in a list', () => {
  expect(
    localSkillRequest('Claude Codeから「review」、`testing`、release のスキルを取り込んで'),
  ).toEqual({
    cli: 'claude',
    skillIds: ['review', 'testing', 'release'],
  });
});

it.each([
  'Codexから実装系スキルを導入してきていい？',
  'Codexから実装系Skillを導入しないで',
  'Codexから実装系Skillを導入してきてと伝えて',
  'Codexから実装系SkillをClaude Codeに入れて',
  'Codexからreview、../privateを取り込んで',
  'CodexからMCP、CLIを導入して',
])('leaves non-commands and invalid batches alone: %s', (text) =>
  expect(localSkillRequest(text)).toBeNull(),
);
