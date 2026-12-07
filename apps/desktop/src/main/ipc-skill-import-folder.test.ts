import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import { expect, it, vi } from 'vitest';
import { IpcRouter, TaskMailbox } from './ipc';
import { SkillSettingsService } from './skill-settings-service';
import { UpdateInstallMutationGate } from './update-install-mutation-gate';

const electron = vi.hoisted(() => ({ handle: vi.fn(), showOpenDialog: vi.fn() }));
vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: { handle: electron.handle, on: vi.fn() },
  MessageChannelMain: class {},
  BrowserWindow: class {},
  nativeImage: {},
  shell: {},
  utilityProcess: {},
  session: {},
  safeStorage: {},
  screen: {},
  globalShortcut: {},
}));

function skillImportRouter(homePath: string) {
  electron.handle.mockClear();
  electron.showOpenDialog.mockReset();
  const origin = 'http://localhost:5173';
  const window = { webContents: { id: 9, once: vi.fn() } };
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  Object.assign(router, {
    window,
    trustedRendererOrigin: origin,
    skillSettings: new SkillSettingsService({ homePath }),
    mailbox: new TaskMailbox(),
    updateInstallMutationGate: new UpdateInstallMutationGate(),
  });
  router.register();

  const frame = {
    url: `${origin}/`,
    get top() {
      return this;
    },
  };
  const sender = { sender: window.webContents, senderFrame: frame };
  const invoke = (channel: string) => {
    const registration = electron.handle.mock.calls.find(([name]) => name === channel);
    if (!registration) throw new Error(`Handler missing for ${channel}`);
    const callback = registration[1] as (event: unknown, raw: unknown) => Promise<unknown>;
    return callback(sender, { requestId: randomUUID(), operationId: randomUUID(), payload: {} });
  };
  return { invoke, window };
}

it.each([
  {
    outcome: 'portable',
    canceled: false,
    body: 'Review using the guide.',
    requiresConversion: false,
  },
  {
    outcome: 'Claude conversion',
    canceled: false,
    body: 'Review using @guide.md.',
    requiresConversion: true,
  },
  {
    outcome: 'canceled',
    canceled: true,
    body: 'Review using the guide.',
    requiresConversion: false,
  },
])(
  'handles a $outcome native selection through the real Skill Draft IPC',
  async ({ canceled, body, requiresConversion }) => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-skill-import-ipc-'));
    const homePath = join(root, 'home');
    const folder = join(root, 'review-guide');
    const manifest = `---\nname: Review Guide\ndescription: Review changes.\n---\n${body}`;
    try {
      await mkdir(homePath);
      await mkdir(folder);
      await writeFile(join(folder, 'SKILL.md'), manifest);
      await writeFile(join(folder, 'guide.md'), 'Check the tests.');
      const { invoke, window } = skillImportRouter(homePath);
      electron.showOpenDialog.mockResolvedValueOnce({ canceled, filePaths: [folder] });

      const result = await invoke(IPC_CHANNELS.skillsImportFolder);
      expect(electron.showOpenDialog).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({
          properties: ['openDirectory'],
        }),
      );
      const reopened = new SkillSettingsService({ homePath });
      const drafts = await reopened.listDrafts();
      expect((await reopened.listCatalog()).items).toEqual([]);
      if (canceled) {
        expect(result).toMatchObject({ ok: true, value: null });
        expect(drafts).toEqual([]);
      } else {
        expect(drafts).toEqual([
          expect.objectContaining({
            name: 'Review Guide',
            files: expect.arrayContaining([
              { path: 'SKILL.md', content: manifest },
              { path: 'guide.md', content: 'Check the tests.' },
            ]),
            compatibility: expect.objectContaining({ requiresConversion }),
          }),
        ]);
        if (requiresConversion)
          expect(drafts[0]?.compatibility?.features).toContain('claude:file-reference');
        expect(result).toMatchObject({ ok: true, value: drafts[0] });
      }
      expect(await invoke(IPC_CHANNELS.skillsListDrafts)).toMatchObject({
        ok: true,
        value: drafts,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
