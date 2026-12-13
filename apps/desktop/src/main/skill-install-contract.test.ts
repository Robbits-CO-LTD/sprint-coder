import { describe, expect, it, vi } from 'vitest';
import { SKILL_INSTALL_INPUT_JSON_SCHEMA } from '@sprint-coder/contracts';
import { SKILL_INSTALL_TOOL } from './provider-workspace-tools';
import { BUILTIN_SKILL_CREATOR_CONTENT } from './skill-creator-builtin';
import { installSkillWithPublicError, skillSettingsPublicError } from './skill-settings-service';
import { containsSkillCredential, SkillStore, SkillStoreError } from './skill-store';

const skillFile = {
  path: 'SKILL.md',
  content:
    '---\nname: skill-install-contract\ndescription: Validate Skill package contracts.\n---\n',
} as const;

describe('Skill package public contract', () => {
  it('publishes the actual required input fields to Provider runtimes', () => {
    expect(SKILL_INSTALL_TOOL.inputSchema).toEqual(SKILL_INSTALL_INPUT_JSON_SCHEMA);
    expect(SKILL_INSTALL_TOOL.inputSchema).toMatchObject({
      required: ['kind', 'skillId', 'files'],
      properties: {
        kind: expect.any(Object),
        skillId: expect.any(Object),
        files: expect.any(Object),
      },
    });
  });

  it('preserves the invalid Team Blueprint path in the public error', () => {
    const store = Object.create(SkillStore.prototype) as SkillStore;
    const blueprint = {
      version: 1,
      kind: 'team',
      policy: {
        maxAgentDepth: 1,
        maxConcurrentExecutions: 1,
        allowWorkerDirectMessages: false,
        budgetMode: 'bounded',
      },
      leaderInstructions: 'Lead.',
      roles: [
        {
          key: 'reviewer',
          title: 'Reviewer',
          parentKey: 'missing-parent',
          responsibility: 'Review.',
          scope: [],
          nonGoals: [],
          doneCriteria: ['Reviewed.'],
          required: true,
          canDelegate: false,
        },
      ],
    };

    let publicError: Error | undefined;
    try {
      store.validateCreatedSkill('skill-install-contract', [
        skillFile,
        { path: 'team/blueprint.json', content: JSON.stringify(blueprint) },
      ]);
    } catch (error) {
      publicError = skillSettingsPublicError(error);
    }

    expect(publicError?.message).toContain('roles[0].parentKey');
    expect(publicError?.message).toContain('親Roleが存在しません');
  });

  it('reports malformed Blueprint JSON without echoing its content', () => {
    const store = Object.create(SkillStore.prototype) as SkillStore;
    let publicError: Error | undefined;
    try {
      store.validateCreatedSkill('skill-install-contract', [
        skillFile,
        { path: 'team/blueprint.json', content: '{"label":"PRIVATE_MARKER_VALUE",}' },
      ]);
    } catch (error) {
      publicError = skillSettingsPublicError(error);
    }

    expect(publicError?.message).toContain('team/blueprint.json がJSONとして不正です');
    expect(publicError?.message).not.toContain('PRIVATE_MARKER_VALUE');
  });

  it.each([
    [{ skillId: 'valid', files: [skillFile] }, 'kind'],
    [{ kind: 'chat', skillId: '-invalid', files: [skillFile] }, 'skillId'],
  ])('formats a %s install input violation before calling the service', async (input, path) => {
    const installSkill = vi.fn();
    await expect(installSkillWithPublicError({ installSkill }, input)).rejects.toMatchObject({
      code: 'INVALID_SKILL',
      message: expect.stringContaining(path),
    });
    expect(installSkill).not.toHaveBeenCalled();
  });

  it('keeps non-Blueprint SkillStore details redacted', () => {
    const result = skillSettingsPublicError(
      new SkillStoreError('INVALID_SKILL', 'Skill file is too large: private/path.md'),
    );
    expect(result.message).toBe('Skillを安全に読み込めません');
    expect(result.message).not.toContain('private/path.md');
  });

  it.each([
    ['# No metadata PRIVATE_MARKER_VALUE', 'frontmatter'],
    ['---\nname: broken\ndescription: [PRIVATE_MARKER_VALUE\n---\n', 'YAML'],
    ['---\ndescription: PRIVATE_MARKER_VALUE\n---\n', 'nameを文字列'],
    [
      '---\nname: test\ndescription: Test\n---\nAuthorization: Bearer PRIVATE_MARKER_VALUE',
      'files[0].contentに認証情報',
    ],
    [
      `---\nname: test\ndescription: Test\n---\nPRIVATE_MARKER_VALUE${'x'.repeat(1024 * 1024)}`,
      '1 MiB以下',
    ],
  ])('gives AI a safe correction for invalid Skill content (%#)', (content, reason) => {
    const store = Object.create(SkillStore.prototype) as SkillStore;
    let publicError: Error | undefined;
    try {
      store.validateCreatedSkill('skill-install-contract', [{ ...skillFile, content }]);
    } catch (error) {
      publicError = skillSettingsPublicError(error);
    }
    expect(publicError?.message).toContain(reason);
    expect(publicError?.message).not.toContain('PRIVATE_MARKER_VALUE');
  });

  it('accepts illustrative Bearer environment references while rejecting credentials', () => {
    expect(containsSkillCredential('Authorization: Bearer $TOKEN')).toBe(false);
    expect(
      containsSkillCredential('curl -H "Authorization: Bearer ${TOKEN}" https://example.invalid'),
    ).toBe(false);
    expect(containsSkillCredential('Authorization: Bearer ${TOKEN:-literal-value}')).toBe(true);
    expect(containsSkillCredential('Authorization: Basic $TOKEN')).toBe(true);
    expect(containsSkillCredential('Authorization: Bearer actual-value')).toBe(true);
    expect(
      containsSkillCredential('Authorization: Bearer $TOKEN\nCookie: session=actual-value'),
    ).toBe(true);
  });

  it('teaches the built-in creator to confirm the installed', () => {
    expect(BUILTIN_SKILL_CREATOR_CONTENT).toContain('kind、skillId、files');
    expect(BUILTIN_SKILL_CREATOR_CONTENT).toContain('installed');
    expect(BUILTIN_SKILL_CREATOR_CONTENT).toContain('team/blueprint.json');
  });
});
