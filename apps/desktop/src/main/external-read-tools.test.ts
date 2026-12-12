import { afterEach, describe, expect, it, vi } from 'vitest';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ManagedCodingHarness,
  externalReadAuthorizationFacts,
  providerToolsFromSnapshot,
  providerTurnToolGuidance,
} from './provider-workspace-tools';
import { setSprintCoderUserDataPath } from './path-guard';
import { approvalFactsForTool } from './approval-coordinator';
import { externalReadGuidance, EXTERNAL_READ_GUIDANCE } from '../chat-continuation';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

async function fixture(
  revoked = false,
  externalRead = true,
  allowed: readonly string[] = ['external'],
) {
  const root = await mkdtemp(
    join(process.platform === 'win32' ? process.cwd() : tmpdir(), 'sprint-external-'),
  );
  roots.push(root);
  const authorizer = vi.fn<ConstructorParameters<typeof ManagedCodingHarness>[0]['authorizer']>(
    (request) => {
      const facts = approvalFactsForTool(request, 'filesystem.external.read');
      return facts.resource.kind === 'external-path' &&
        allowed.includes(facts.resource.classification)
        ? { decision: 'allow', reason: 'test', beforeExecute: () => true }
        : { decision: 'deny', reason: 'protected' };
    },
  );
  const harness = new ManagedCodingHarness({
    workspaceFor: () => null,
    rootIdentityFor: () => undefined,
    policyEpochFor: () => 1,
    revokedCapabilitiesFor: () => (revoked ? ['filesystem.external.read'] : []),
    authorizer,
  });
  const context = { taskId: 'task', turnId: 'turn', workspaceId: null, policyEpoch: 1 };
  const snapshot = harness.startTurn(context, 'codex', { externalRead });
  let ordinal = 0;
  const call = (providerName: string, input: unknown) =>
    harness.broker.dispatch({ ...context, providerName, input, callId: `call-${++ordinal}` });
  return { root, harness, snapshot, authorizer, call };
}

describe('external read tools', () => {
  it('reads ordinary files with line and byte ranges and lists directories without a Workspace', async () => {
    const f = await fixture();
    try {
      const path = join(f.root, 'notes.txt');
      await writeFile(path, 'first\nsecond\nthird');
      expect(providerToolsFromSnapshot(f.snapshot).map(({ name }) => name)).toEqual(
        expect.arrayContaining(['read_external_file', 'list_external_directory']),
      );
      await expect(
        f.call('read_external_file', { path, lineStart: 2, lineEnd: 2 }),
      ).resolves.toMatchObject({
        content: 'second',
        truncated: true,
        range: { unit: 'line', start: 2, end: 2 },
      });
      await expect(
        f.call('read_external_file', { path, byteStart: 0, byteEnd: 5 }),
      ).resolves.toMatchObject({ content: 'first' });
      await expect(f.call('list_external_directory', { path: f.root })).resolves.toMatchObject({
        entries: [{ name: 'notes.txt', type: 'file' }],
        truncated: false,
      });
      const request = f.authorizer.mock.calls[0]![0];
      expect(request.entry.risk).toBe('low');
      expect(request.entry.requiredCapabilities).toEqual(['filesystem.external.read']);
      expect(approvalFactsForTool(request, 'filesystem.external.read').resource).toMatchObject({
        kind: 'external-path',
        classification: 'external',
        canonicalPath: await realpath(path),
      });
      expect(externalReadAuthorizationFacts({ path })).toBeUndefined();
      await expect(f.call('read_external_file', { path: 'notes.txt' })).rejects.toThrow('absolute');
      await expect(
        f.call('read_external_file', { path, lineStart: 1, byteStart: 0 }),
      ).rejects.toThrow('mutually exclusive');
    } finally {
      await f.harness.dispose();
    }
  });

  it('resolves /tmp aliases and file symlinks, but classifies protected link targets before opening content', async () => {
    const f = await fixture();
    try {
      const home = join(f.root, 'home');
      vi.stubEnv('HOME', home);
      // os.homedir() reads USERPROFILE on Windows.
      vi.stubEnv('USERPROFILE', home);
      await mkdir(join(home, '.ssh'), { recursive: true });
      const protectedFile = join(home, '.ssh', 'config');
      await writeFile(protectedFile, 'not a secret, but a protected location');
      await writeFile(join(f.root, 'notes.txt'), 'ordinary text');
      await symlink(join(f.root, 'notes.txt'), join(f.root, 'alias.txt'));
      await symlink(protectedFile, join(f.root, 'protected.txt'));
      await symlink(join(home, '.ssh'), join(f.root, 'protected-dir'));
      const viaTmp =
        process.platform === 'darwin' ? f.root.replace(/^\/private\/tmp\//u, '/tmp/') : f.root;
      await expect(
        f.call('read_external_file', { path: join(viaTmp, 'alias.txt') }),
      ).resolves.toMatchObject({ content: 'ordinary text' });
      for (const path of [protectedFile, join(f.root, 'protected.txt')]) {
        await expect(f.call('read_external_file', { path })).rejects.toThrow();
        const request = f.authorizer.mock.calls.at(-1)![0];
        expect(approvalFactsForTool(request, 'filesystem.external.read').resource).toMatchObject({
          classification: 'credential',
        });
      }
      await expect(
        f.call('list_external_directory', { path: join(f.root, 'protected-dir') }),
      ).rejects.toThrow();
      for (const segments of [['.claude'], ['.docker'], ['.azure'], ['.config', 'gh']]) {
        await mkdir(join(home, ...segments), { recursive: true });
        const tokenStore = join(home, ...segments, 'settings.yml');
        await writeFile(tokenStore, 'ordinary looking text');
        await expect(f.call('read_external_file', { path: tokenStore })).rejects.toThrow();
        const request = f.authorizer.mock.calls.at(-1)![0];
        expect(approvalFactsForTool(request, 'filesystem.external.read').resource).toMatchObject({
          classification: 'credential',
        });
      }
      await writeFile(join(home, '.netrc'), 'ordinary looking text');
      await expect(f.call('read_external_file', { path: join(home, '.netrc') })).rejects.toThrow();
    } finally {
      await f.harness.dispose();
    }
  });

  it('refuses database, Maven and Subversion credential files in the home folder', async () => {
    const f = await fixture();
    try {
      const home = join(f.root, 'home');
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      await mkdir(join(home, '.m2'), { recursive: true });
      await mkdir(join(home, '.subversion', 'auth', 'svn.simple'), { recursive: true });
      const files = [
        join(home, '.pgpass'),
        join(home, '.m2', 'settings.xml'),
        join(home, '.subversion', 'auth', 'svn.simple', 'abc123'),
      ];
      for (const path of files) {
        await writeFile(path, 'host:5432:*:user:Hunter2pw');
        await expect(f.call('read_external_file', { path })).rejects.toThrow();
        const request = f.authorizer.mock.calls.at(-1)![0];
        expect(approvalFactsForTool(request, 'filesystem.external.read').resource).toMatchObject({
          classification: 'credential',
        });
      }
    } finally {
      await f.harness.dispose();
    }
  });

  it("never reads Sprint Coder's own data folder even when it is an ordinary path", async () => {
    const f = await fixture();
    try {
      const userData = join(f.root, 'user-data');
      await mkdir(userData, { recursive: true });
      await writeFile(join(userData, 'state.json'), 'plain looking text');
      vi.stubEnv('SPRINT_CODER_USER_DATA_DIR', userData);
      await expect(
        f.call('read_external_file', { path: join(userData, 'state.json') }),
      ).rejects.toThrow();
      await expect(f.call('list_external_directory', { path: userData })).rejects.toThrow();
    } finally {
      await f.harness.dispose();
    }
  });

  it("never reads the development build's data folder, which no environment variable names", async () => {
    const f = await fixture();
    try {
      const userData = join(f.root, '.vite-user-data');
      await mkdir(userData, { recursive: true });
      await writeFile(join(userData, 'state.json'), 'plain looking text');
      vi.stubEnv('SPRINT_CODER_USER_DATA_DIR', undefined);
      setSprintCoderUserDataPath(userData);
      const asked = f.authorizer.mock.calls.length;
      await expect(
        f.call('read_external_file', { path: join(userData, 'state.json') }),
      ).rejects.toThrow();
      await expect(f.call('list_external_directory', { path: userData })).rejects.toThrow();
      expect(f.authorizer.mock.calls.length).toBe(asked);
    } finally {
      setSprintCoderUserDataPath(null);
      await f.harness.dispose();
    }
  });

  it('reads app data such as ~/.codex once a person allows it, but never its sign-in file', async () => {
    // Stands in for the person allowing the card: the policy asks about app data (domain tests).
    const f = await fixture(false, true, ['external', 'app-private']);
    try {
      const skill = join(f.root, '.codex', 'skills', 'review');
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, 'SKILL.md'), '# Review\nCheck the diff.');
      await writeFile(join(f.root, '.codex', 'auth.json'), '{"note":"plain looking"}');
      await expect(
        f.call('read_external_file', { path: join(skill, 'SKILL.md') }),
      ).resolves.toMatchObject({ content: '# Review\nCheck the diff.' });
      expect(
        approvalFactsForTool(f.authorizer.mock.calls.at(-1)![0], 'filesystem.external.read')
          .resource,
      ).toMatchObject({ classification: 'app-private' });
      await expect(
        f.call('list_external_directory', { path: join(f.root, '.codex', 'skills') }),
      ).resolves.toMatchObject({ entries: [{ name: 'review', type: 'directory' }] });
      await expect(
        f.call('read_external_file', { path: join(f.root, '.codex', 'auth.json') }),
      ).rejects.toThrow();
      expect(
        approvalFactsForTool(f.authorizer.mock.calls.at(-1)![0], 'filesystem.external.read')
          .resource,
      ).toMatchObject({ classification: 'credential' });

      // Names judged as sign-in files only inside protected places: an ordinary folder's is read.
      const plain = join(f.root, 'fixtures');
      await mkdir(plain, { recursive: true });
      await writeFile(join(plain, 'auth.json'), '{"fixture":true}');
      await expect(
        f.call('read_external_file', { path: join(plain, 'auth.json') }),
      ).resolves.toMatchObject({ content: '{"fixture":true}' });
      expect(
        approvalFactsForTool(f.authorizer.mock.calls.at(-1)![0], 'filesystem.external.read')
          .resource,
      ).toMatchObject({ classification: 'external' });

      // Sprint Coder's own state is refused before any card, even where app data may be asked.
      const own = join(f.root, '.sprint-coder', 'state.json');
      await mkdir(join(f.root, '.sprint-coder'), { recursive: true });
      await writeFile(own, '{}');
      const calls = f.authorizer.mock.calls.length;
      await expect(f.call('read_external_file', { path: own })).rejects.toThrow(
        'Sprint Coder の内部データは読めません',
      );
      expect(f.authorizer.mock.calls.length).toBe(calls);
    } finally {
      await f.harness.dispose();
    }
  });

  it('refuses hard links, directories as files, secrets and uncertain content even outside the selected range', async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.root, 'hard.txt'), 'ordinary');
      await link(join(f.root, 'hard.txt'), join(f.root, 'hard2.txt'));
      await writeFile(
        join(f.root, 'notes.txt'),
        'ordinary\nOPENAI_API_KEY=sk-test-abcdefghijklmnopqrstuvwxyz123456789',
      );
      await writeFile(join(f.root, 'binary.txt'), Buffer.from([0, 255, 0]));
      for (const name of ['hard.txt', 'notes.txt', 'binary.txt'])
        await expect(
          f.call('read_external_file', { path: join(f.root, name), lineStart: 1, lineEnd: 1 }),
        ).rejects.toThrow();
      await expect(f.call('read_external_file', { path: f.root })).rejects.toThrow('single-link');
      expect(f.authorizer).not.toHaveBeenCalled();
    } finally {
      await f.harness.dispose();
    }
  });

  it('bounds directory lists and refuses oversized files', async () => {
    const f = await fixture();
    try {
      await Promise.all(
        Array.from({ length: 501 }, (_, i) => writeFile(join(f.root, `note-${i}.txt`), 'safe')),
      );
      await expect(f.call('list_external_directory', { path: f.root })).resolves.toMatchObject({
        entries: expect.any(Array),
        truncated: true,
      });
      const listed = (await f.call('list_external_directory', { path: f.root })) as {
        entries: unknown[];
      };
      expect(listed.entries).toHaveLength(500);
      const path = join(f.root, 'large.txt');
      await writeFile(path, 'a'.repeat(4 * 1024 * 1024 + 1));
      await expect(f.call('read_external_file', { path })).rejects.toThrow();
    } finally {
      await f.harness.dispose();
    }
  });

  it('rejects a symlink retargeted during authorization', async () => {
    const f = await fixture();
    try {
      const path = join(f.root, 'alias.txt');
      await writeFile(join(f.root, 'first.txt'), 'first');
      await writeFile(join(f.root, 'second.txt'), 'second');
      await symlink(join(f.root, 'first.txt'), path);
      f.authorizer.mockImplementationOnce(async () => {
        await rm(path);
        await symlink(join(f.root, 'second.txt'), path);
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      });
      await expect(f.call('read_external_file', { path })).rejects.toThrow();
    } finally {
      await f.harness.dispose();
    }
  });

  it.each([
    [true, true],
    [false, false],
  ])('omits tools when revoked=%s or primary opt-in=%s is absent', async (revoked, enabled) => {
    const f = await fixture(revoked, enabled);
    try {
      expect(providerToolsFromSnapshot(f.snapshot).map(({ name }) => name)).not.toContain(
        'read_external_file',
      );
      await expect(f.call('read_external_file', { path: f.root })).rejects.toThrow();
    } finally {
      await f.harness.dispose();
    }
  });

  it('bases Provider guidance on the actual catalog', () => {
    const tools = ['read_external_file', 'list_external_directory'].map((name) => ({ name }));
    expect(externalReadGuidance(tools)).toBe(EXTERNAL_READ_GUIDANCE);
    expect(
      providerTurnToolGuidance({ platform: process.platform, roots: [], toolCalling: true, tools }),
    ).toContain(EXTERNAL_READ_GUIDANCE);
    expect(externalReadGuidance([{ name: 'read_external_file' }])).toBeNull();
    expect(externalReadGuidance([])).toBeNull();
  });
});
