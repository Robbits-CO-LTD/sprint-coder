// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  localProviderTestConnection,
  LOCAL_PROVIDER_TEST_SELECTION as selection,
} from '../../../main/provider-connection-test-fixture';
import { useAppStore } from '../../store/appStore';
import { Composer } from './Composer';

const createdAt = '2026-11-01T00:00:00.000Z';
const task = {
  id: 'task',
  projectId: null,
  title: 'test',
  createdAt,
  updatedAt: createdAt,
  archived: false,
  pinned: false,
  workspacePath: null,
  goal: null,
  goalState: null,
  localOnly: false,
};
const initial = useAppStore.getInitialState();
const eligible = {
  eligible: true,
  reasonCode: 'eligible',
  reasonMessage: null,
  nextAction: null,
  endpointUrl: 'https://search.example/',
};
const eligibility = vi.fn(),
  start = vi.fn(),
  cancel = vi.fn(),
  ordinary = vi.fn(),
  listConnections = vi.fn();
const connection = {
  ...localProviderTestConnection(),
  computeLocation: 'local',
  toolCalling: false,
};
let container: HTMLDivElement;
let root: Root;
const button = (id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-testid="composer-${id}"]`)!;
const item = () => button('menu-web-search');
const checkbox = () => container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
const click = (element: HTMLElement) => act(async () => element.click());
const render = () => act(async () => root.render(<Composer taskId="task" />));
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  eligibility.mockResolvedValue(eligible);
  cancel.mockResolvedValue(undefined);
  listConnections.mockResolvedValue([connection]);
  vi.stubGlobal('sprintCoder', {
    providers: { listConnections },
    webSearch: { eligibility, start, cancel },
    modelSupplement: { start: vi.fn() },
    tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
    turns: { start: ordinary },
  });
  useAppStore.setState(
    {
      ...initial,
      tasks: [task],
      selectedTaskId: task.id,
      draftByTask: { task: '調べて' },
      modelPicker: { ...initial.modelPicker, taskId: task.id, selection },
    },
    true,
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});
it('checks the target and updates the reason on local-only and permission changes', async () => {
  const deny = (reasonCode: string, reasonMessage: string, nextAction: string) =>
    eligibility.mockResolvedValue({
      ...eligible,
      eligible: false,
      endpointUrl: null,
      reasonCode,
      reasonMessage,
      nextAction,
    });
  deny('endpoint_unconfigured', '未設定', '検索先を設定');
  await render();
  await click(button('plus'));
  expect(eligibility).toHaveBeenCalledWith({
    taskId: task.id,
    connectionId: connection.id,
    modelId: selection.requestedModel,
    generation: expect.any(Number),
    supplementSelected: false,
  });
  expect(item().textContent).toContain('未設定 検索先を設定');
  expect(item().getAttribute('aria-disabled')).toBe('true');
  await click(item());
  expect(container.textContent).not.toContain('今回のみ Web');
  deny('local_only', 'ローカル限定', '限定を解除');
  await act(async () => useAppStore.setState({ tasks: [{ ...task, localOnly: true }] }));
  expect(item().textContent).toContain('ローカル限定 限定を解除');
  deny('permission_denied', 'ネットワーク拒否', '権限を変更');
  await act(async () =>
    useAppStore.setState({ permissionByTask: { task: { preset: 'ask', policyEpoch: 2 } } }),
  );
  expect(item().textContent).toContain('ネットワーク拒否 権限を変更');
});
it('supports arrow navigation and removal, and excludes model ID in both directions', async () => {
  await render();
  await act(async () => {
    button('plus').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  });
  expect(document.activeElement).toBe(item());
  expect(item().textContent).toContain('Web検索');
  await click(item());
  expect(container.textContent).toContain('送信前に検索先と検索語を確認します');
  expect(checkbox().disabled).toBe(true);
  await click(container.querySelector('button[aria-label="Web検索を解除"]')!);
  expect(document.activeElement).toBe(container.querySelector('textarea'));
  expect(checkbox().disabled).toBe(false);
  await click(checkbox());
  await click(button('plus'));
  expect(eligibility).toHaveBeenLastCalledWith(
    expect.objectContaining({ supplementSelected: true }),
  );
  expect(item().getAttribute('aria-disabled')).toBe('true');
  expect(item().textContent).toContain('選択ID');
});
it('allows search on a new model after selecting the previous model ID', async () => {
  start.mockResolvedValue('search_only');
  await render();
  await click(checkbox());
  expect(checkbox().checked).toBe(true);
  await act(async () =>
    useAppStore.setState({
      modelPicker: {
        taskId: task.id,
        enabled: true,
        selection: { ...selection, requestedModel: 'other' },
      },
    }),
  );
  expect(checkbox().checked).toBe(false);
  await click(button('plus'));
  expect(eligibility).toHaveBeenLastCalledWith(
    expect.objectContaining({ modelId: 'other', supplementSelected: false }),
  );
  expect(item().getAttribute('aria-disabled')).not.toBe('true');
  await click(item());
  await click(button('send-button'));
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: 'other' }));
  expect(ordinary).not.toHaveBeenCalled();
});

it('sends once without tool calling or workspace and stops only that attempt', async () => {
  let finish!: (value: string) => void;
  start.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  await click(button('plus'));
  await click(item());
  await act(async () => {
    container
      .querySelector('textarea')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    text: '調べて',
    connectionId: connection.id,
    modelId: selection.requestedModel,
  });
  expect(button('send-button').classList.contains('stop')).toBe(true);
  await click(button('send-button'));
  expect(cancel).toHaveBeenCalledExactlyOnceWith({
    taskId: task.id,
    attempt: start.mock.calls[0]?.[0].attempt,
  });
  expect(button('send-button').disabled).toBe(true);
  await act(async () => finish('canceled'));
  expect(container.textContent).not.toContain('今回のみ Web');
  expect(button('send-button').classList.contains('stop')).toBe(false);
  expect(ordinary).not.toHaveBeenCalled();
});
it('ignores a late eligible reply after the permission check failed', async () => {
  let finish!: (value: typeof eligible) => void;
  eligibility
    .mockReturnValueOnce(
      new Promise<typeof eligible>((resolve) => {
        finish = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error());
  await render();
  await click(button('plus'));
  expect(item().textContent).toContain('確認中');
  expect(item().getAttribute('aria-disabled')).toBe('true');
  await act(async () =>
    useAppStore.setState({ permissionByTask: { task: { preset: 'ask', policyEpoch: 1 } } }),
  );
  await act(async () => finish(eligible));
  expect(item().textContent).toContain('確認できません');
  expect(item().getAttribute('aria-disabled')).toBe('true');
});
it.each(['skill', 'image'])('prevents a conflicting %s from being sent', async (kind) => {
  await render();
  await click(button('plus'));
  await click(item());
  await act(async () => {
    if (kind === 'image')
      useAppStore.setState({
        draftAttachmentsByTask: {
          task: [
            {
              id: 'image',
              fileName: 'test.png',
              mimeType: 'image/png',
              byteLength: 100,
              createdAt,
            },
          ],
        },
      });
    else
      useAppStore.setState({
        skillSelectionByTask: {
          task: [
            {
              kind: 'chat',
              ref: { source: 'builtin', skillId: 'skill-creator', digest: 'a'.repeat(64) },
            },
          ],
        },
      });
  });
  expect(container.querySelector('.composer-operation-error')?.textContent).toContain(
    '併用できません',
  );
  expect(button('send-button').disabled).toBe(true);
  await click(button('send-button'));
  expect(start).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});
it.each(['model', 'revision'])('blocks a changed %s without falling back', async (kind) => {
  await render();
  await click(button('plus'));
  await click(item());
  await act(async () => {
    if (kind === 'model')
      useAppStore.setState({
        modelPicker: {
          taskId: task.id,
          enabled: true,
          selection: { ...selection, requestedModel: 'other' },
        },
      });
    else {
      listConnections.mockResolvedValue([{ ...connection, updatedAt: createdAt }]);
      window.dispatchEvent(new Event('focus'));
    }
  });
  await click(button('send-button'));
  expect(container.querySelector('[role=alert]')?.textContent).toContain('選び直してください');
  expect(start).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});
