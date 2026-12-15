import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillStore } from './skill-store';

// Issue #1637: an installed (created) Skill is improved in place, atomically, keeping its settings.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function openStore(): Promise<{ store: SkillStore; rootPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sprint-coder-skill-replace-'));
  roots.push(root);
  const rootPath = join(root, 'store');
  return { store: await SkillStore.open({ rootPath }), rootPath };
}

const original = [
  {
    path: 'SKILL.md',
    content: '---\nname: release-notes\ndescription: Write release notes\n---\n\nList changes.',
  },
  { path: 'references/style.md', content: 'Use short bullets.\n' },
];
const improved = [
  {
    path: 'SKILL.md',
    content:
      '---\nname: release-notes\ndescription: Write release notes\n---\n\nList changes by area.',
  },
  { path: 'references/style.md', content: 'Use short bullets.\n' },
];

describe('replaceCreatedSkill', () => {
  it('swaps in the new package, keeps on/off and auto-selection, and survives a reopen', async () => {
    const { store, rootPath } = await openStore();
    const installed = await store.installCreatedSkill('release-notes', original);
    await store.setActivationPolicy('created', 'release-notes', installed.digest, 'auto-allowed');
    await store.setCreatedEnabled('release-notes', installed.digest, false);

    const updated = await store.replaceCreatedSkill('release-notes', installed.digest, improved);

    expect(updated.digest).not.toBe(installed.digest);
    expect(updated.enabled).toBe(false);
    expect(updated.activationPolicy).toBe('auto-allowed');
    const reopened = await SkillStore.open({ rootPath });
    const [listed] = await reopened.listSelectable();
    expect(listed).toMatchObject({
      skillId: 'release-notes',
      digest: updated.digest,
      enabled: false,
      activationPolicy: 'auto-allowed',
    });
    expect(
      await readFile(join(rootPath, 'created', 'release-notes', 'SKILL.md'), 'utf8'),
    ).toContain('List changes by area.');
    // The version a sealed Turn pinned stays readable.
    await reopened.setCreatedEnabled('release-notes', updated.digest, true);
    expect(
      await readFile(
        join(rootPath, 'revisions', 'created', 'release-notes', installed.digest, 'SKILL.md'),
        'utf8',
      ),
    ).toContain('List changes.');
    // Nothing temporary is left beside the Skill.
    expect((await readdir(join(rootPath, 'created'))).sort()).toEqual(['release-notes']);
  });

  it('refuses when the Skill is no longer the version the change was made against', async () => {
    const { store, rootPath } = await openStore();
    const installed = await store.installCreatedSkill('release-notes', original);
    await expect(
      store.replaceCreatedSkill('release-notes', 'f'.repeat(64), improved),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(
      await readFile(join(rootPath, 'created', 'release-notes', 'SKILL.md'), 'utf8'),
    ).toContain('List changes.');
    expect((await store.listSelectable())[0]?.digest).toBe(installed.digest);
  });

  it('writes nothing when the last check before the swap refuses', async () => {
    const { store, rootPath } = await openStore();
    const installed = await store.installCreatedSkill('release-notes', original);
    await expect(
      store.replaceCreatedSkill('release-notes', installed.digest, improved, () => {
        throw new Error('turn ended');
      }),
    ).rejects.toThrow('turn ended');
    expect((await store.listSelectable())[0]?.digest).toBe(installed.digest);
    expect((await readdir(join(rootPath, 'created'))).sort()).toEqual(['release-notes']);
  });

  it('keeps the current Skill when a Stop lands after the settings were copied', async () => {
    const { store, rootPath } = await openStore();
    const installed = await store.installCreatedSkill('release-notes', original);
    await store.setCreatedEnabled('release-notes', installed.digest, false);
    let checks = 0;
    await expect(
      store.replaceCreatedSkill('release-notes', installed.digest, improved, () => {
        checks += 1;
        // The last check sits after the settings and journal are written, right before the swap.
        if (checks === 3) throw new Error('turn ended');
      }),
    ).rejects.toThrow('turn ended');
    expect(checks).toBe(3);
    expect((await store.listSelectable())[0]).toMatchObject({
      digest: installed.digest,
      enabled: false,
    });
    expect((await readdir(join(rootPath, 'created'))).sort()).toEqual(['release-notes']);
  });

  it('refuses a Skill that does not exist', async () => {
    const { store } = await openStore();
    await expect(
      store.replaceCreatedSkill('missing-skill', 'f'.repeat(64), improved),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('puts the old version back on open when a crash left only the moved-aside copy', async () => {
    const { store, rootPath } = await openStore();
    await store.installCreatedSkill('release-notes', original);
    const createdRoot = join(rootPath, 'created');
    const id = randomUUID();
    await writeFile(
      join(createdRoot, `.replace-${id}.json`),
      JSON.stringify({ version: 1, skillId: 'release-notes', backup: `.backup-${id}` }),
    );
    await rename(join(createdRoot, 'release-notes'), join(createdRoot, `.backup-${id}`));

    const reopened = await SkillStore.open({ rootPath });

    expect((await readdir(createdRoot)).sort()).toEqual(['release-notes']);
    expect((await reopened.listSelectable())[0]?.skillId).toBe('release-notes');
  });

  it('keeps the new version and drops the old copy on open when the swap had finished', async () => {
    const { store, rootPath } = await openStore();
    const installed = await store.installCreatedSkill('release-notes', original);
    const createdRoot = join(rootPath, 'created');
    const id = randomUUID();
    const backup = `.backup-${id}`;
    await writeFile(
      join(createdRoot, `.replace-${id}.json`),
      JSON.stringify({ version: 1, skillId: 'release-notes', backup }),
    );
    // A copy of the old version beside the live one, as a crash after the swap leaves it.
    await rename(join(createdRoot, 'release-notes'), join(createdRoot, backup));
    await store.installCreatedSkill('release-notes', improved);

    const reopened = await SkillStore.open({ rootPath });

    expect((await readdir(createdRoot)).sort()).toEqual(['release-notes']);
    expect((await reopened.listSelectable())[0]?.digest).not.toBe(installed.digest);
  });
});
