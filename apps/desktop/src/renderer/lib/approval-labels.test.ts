import { describe, expect, it } from 'vitest';
import {
  toolCapabilitySchema,
  toolRiskSchema,
  toolSideEffectSchema,
} from '@sprint-coder/contracts';
import {
  approvalCapabilityLabel,
  approvalImpactLabel,
  approvalRiskLabel,
  approvalRiskLevel,
  approvalToolLabel,
  approvalToolLine,
} from './approval-labels';

// The product's own names (Skill, AI) aside, no English word is left.
const ASCII_WORD = /[a-z]{3,}/u;
const words = (label: string) => label.replace(/Skill|AI/gu, '');

describe('the approval card labels', () => {
  it('names every permission, side effect and risk Main can send in Japanese', () => {
    for (const capability of toolCapabilitySchema.options)
      expect(words(approvalCapabilityLabel(capability)), capability).not.toMatch(ASCII_WORD);
    for (const effect of toolSideEffectSchema.options)
      expect(words(approvalImpactLabel(effect)), effect).not.toMatch(ASCII_WORD);
    for (const risk of toolRiskSchema.options)
      expect(approvalRiskLabel(risk), risk).not.toMatch(ASCII_WORD);
  });

  it('keeps the three risk levels apart and never softens them', () => {
    expect(approvalRiskLabel('low')).toBe('危険度 低');
    expect(approvalRiskLabel('medium')).toBe('危険度 中');
    expect(approvalRiskLabel('high')).toBe('危険度 高');
    expect(new Set(toolRiskSchema.options.map(approvalRiskLevel)).size).toBe(3);
  });

  it('names the tools people meet on a card, and keeps the external-file wording', () => {
    expect(approvalToolLabel('exec_command')).toBe('コマンドを実行');
    expect(approvalToolLabel('run_command')).toBe('コマンドを実行');
    expect(approvalToolLabel('apply_patch')).toBe('ファイルを編集');
    expect(approvalToolLabel('read_external_file')).toBe('Project外のファイルを読む');
  });

  it('names the tool and the permission of a call, and only the tool of a question', () => {
    expect(approvalToolLine('exec_command', 'shell.execute')).toBe(
      'コマンドを実行 · コマンドの実行',
    );
    expect(approvalToolLine('some_new_tool', 'command.run')).toBe('some_new_tool · command.run');
    // Answering a question opens nothing, whatever permission Main filed it under.
    expect(approvalToolLine('request_user_input', 'external.open')).toBe('AIからの確認');
    // Any other tool on that permission still says so.
    expect(approvalToolLine('open_external', 'external.open')).toBe(
      'open_external · 外部のアプリで開く',
    );
  });

  it('shows a value it does not know as it came', () => {
    expect(approvalToolLabel('some_new_tool')).toBe('some_new_tool');
    expect(approvalCapabilityLabel('command.run')).toBe('command.run');
    expect(approvalImpactLabel('Writes one workspace file')).toBe('Writes one workspace file');
    expect(approvalRiskLabel('critical')).toBe('危険度 critical');
  });
});
