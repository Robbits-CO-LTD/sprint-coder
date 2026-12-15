import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applySkillUpdateWithPublicError,
  prepareSkillUpdateWithPublicError,
  SkillSettingsService,
} from './skill-settings-service';
import { SKILL_UPDATE_NOT_EDITABLE_MESSAGE } from './skill-update-diff';

// Issue #1637: an improvement of an installed Skill is worked out, shown as a diff, then applied.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function installed() {
  const root = await mkdtemp(join(tmpdir(), 'sprint-coder-skill-update-'));
  roots.push(root);
  const service = new SkillSettingsService({ homePath: root });
  const skill = await service.installSkill({
    kind: 'chat',
    skillId: 'review-helper',
    files: [
      {
        path: 'SKILL.md',
        content: '---\nname: review-helper\ndescription: Review changes.\n---\nCheck the tests.\n',
      },
      { path: 'references/checklist.md', content: '- naming\n' },
    ],
  });
  return { service, ref: skill.ref };
}

const improvedSkillMd =
  '---\nname: review-helper\ndescription: Review changes.\n---\nCheck the tests and the types.\n';

describe('Skill update', () => {
  it('keeps the files not named, shows only what changes, and applies the approved plan', async () => {
    const { service, ref } = await installed();

    const plan = await prepareSkillUpdateWithPublicError(service, ref, {
      skillId: 'review-helper',
      kind: 'chat',
      files: [{ path: 'SKILL.md', content: improvedSkillMd }],
    });

    expect(plan.expectedDigest).toBe(ref.digest);
    expect(plan.files.map(({ path }) => path).sort()).toEqual([
      'SKILL.md',
      'references/checklist.md',
    ]);
    expect(plan.changes).toEqual([
      {
        path: 'SKILL.md',
        status: 'changed',
        diff: expect.stringContaining('- Check the tests.\n+ Check the tests and the types.'),
      },
    ]);
    expect(Object.isFrozen(plan.files[0])).toBe(true);

    const updated = await applySkillUpdateWithPublicError(service, plan);
    expect(updated.ref).toEqual({
      source: 'created',
      skillId: 'review-helper',
      digest: plan.nextDigest,
    });
    expect((await service.listCatalog()).items.map((item) => item.ref.digest)).toEqual([
      plan.nextDigest,
    ]);
  });

  it('makes an on/off change sent during an update wait for it instead of being lost', async () => {
    const { service, ref } = await installed();
    const plan = await prepareSkillUpdateWithPublicError(service, ref, {
      skillId: 'review-helper',
      kind: 'chat',
      files: [{ path: 'SKILL.md', content: improvedSkillMd }],
    });

    const applying = applySkillUpdateWithPublicError(service, plan);
    const disabling = service.setCreatedEnabled(ref.skillId, ref.digest, false);
    await applying;

    // The change named the version the update replaced, so it is refused, not silently dropped.
    await expect(disabling).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const [item] = (await service.listCatalog()).items;
    expect(item?.ref.digest).toBe(plan.nextDigest);
    expect(item?.enabled).toBe(true);
  });

  it('removes a listed file, but never SKILL.md', async () => {
    const { service, ref } = await installed();
    const plan = await service.prepareSkillUpdate(ref, {
      skillId: 'review-helper',
      kind: 'chat',
      files: [],
      removeFiles: ['references/checklist.md'],
    });
    expect(plan.changes).toEqual([
      { path: 'references/checklist.md', status: 'removed', diff: '- - naming' },
    ]);
    await expect(
      service.prepareSkillUpdate(ref, {
        skillId: 'review-helper',
        kind: 'chat',
        files: [],
        removeFiles: ['SKILL.md'],
      }),
    ).rejects.toThrow('SKILL.mdは削除できません');
  });

  it('refuses a change that changes nothing, the Skill kind, or a Skill that is not created', async () => {
    const { service, ref } = await installed();
    await expect(
      service.prepareSkillUpdate(ref, {
        skillId: 'review-helper',
        kind: 'chat',
        files: [{ path: 'references/checklist.md', content: '- naming\n' }],
      }),
    ).rejects.toThrow('変更がありません');
    await expect(
      service.prepareSkillUpdate(ref, {
        skillId: 'review-helper',
        kind: 'team',
        files: [{ path: 'SKILL.md', content: improvedSkillMd }],
      }),
    ).rejects.toThrow('Skillの種類');
    await expect(
      service.prepareSkillUpdate(
        { source: 'builtin', skillId: 'skill-creator', digest: ref.digest },
        { skillId: 'skill-creator', kind: 'chat', files: [{ path: 'SKILL.md', content: 'x' }] },
      ),
    ).rejects.toThrow(SKILL_UPDATE_NOT_EDITABLE_MESSAGE);
  });

  it('does not apply a plan when the Skill changed after it was shown', async () => {
    const { service, ref } = await installed();
    const first = await service.prepareSkillUpdate(ref, {
      skillId: 'review-helper',
      kind: 'chat',
      files: [{ path: 'SKILL.md', content: improvedSkillMd }],
    });
    const second = await service.prepareSkillUpdate(ref, {
      skillId: 'review-helper',
      kind: 'chat',
      files: [{ path: 'references/checklist.md', content: '- naming\n- tests\n' }],
    });
    await service.applySkillUpdate(first);

    await expect(applySkillUpdateWithPublicError(service, second)).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
      message: expect.stringContaining('反映していません'),
    });
    expect((await service.listCatalog()).items[0]?.ref.digest).toBe(first.nextDigest);
  });
});
