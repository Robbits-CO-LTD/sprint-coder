// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { PermissionSettings, TurnSkillSelection } from '@sprint-coder/contracts';
import { Composer } from './Composer';
import { PERMISSION_CHANGE_PENDING_MESSAGE, useAppStore } from '../../store/appStore';
import { OPEN_PROVIDER_SETTINGS_EVENT } from '../../lib/settings-navigation';
import {
  GITHUB_ISSUE_INPUT_EXAMPLE,
  GITHUB_INPUT_EXAMPLES,
  GITHUB_PUSH_INPUT_EXAMPLE,
} from '../../../github-issue-request';

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'sprintCoder');
});

it('keeps an unconnected draft editable, blocks sending and opens connection settings', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const start = vi.fn();
  const open = vi.fn();
  const taskId = 'unconnected';
  Object.defineProperty(window, 'sprintCoder', { configurable: true, value: { turns: { start } } });
  const initial = useAppStore.getInitialState();
  useAppStore.setState({
    ...initial,
    selectedTaskId: taskId,
    runtime: { ...initial.runtime, aiConnectionRequired: true },
    draftByTask: { [taskId]: '下書き' },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  window.addEventListener(OPEN_PROVIDER_SETTINGS_EVENT, open);
  try {
    await act(async () => root.render(<Composer taskId={taskId} />));
    const notice = container.querySelector('.composer-ai-connection')!;
    expect(notice.textContent).toContain('AI がつながっていません');
    const send = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-send-button"]',
    )!;
    const textarea = container.querySelector('textarea')!;
    expect(send.disabled).toBe(true);
    expect(textarea.disabled).toBe(false);
    await act(async () => {
      send.click();
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      notice.querySelector('button')!.click();
    });
    expect(start).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
    expect(textarea.value).toBe('下書き');
    await act(async () => useAppStore.setState({ runtime: initial.runtime }));
    expect(container.querySelector('.composer-ai-connection')).toBeNull();
    expect(send.disabled).toBe(false);
  } finally {
    window.removeEventListener(OPEN_PROVIDER_SETTINGS_EVENT, open);
    await act(async () => root.unmount());
    container.remove();
  }
});

it('sends an offline local Skill import immediately and leaves pinned Skills out of the request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const start = vi.fn().mockResolvedValue({ turnId: 'local' });
  const taskId = 'import-local';
  const text = 'ClaudeCodeからSkillを取り込んで';
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { tasks: {}, turns: { start } },
  });
  const initial = useAppStore.getInitialState();
  useAppStore.setState({
    ...initial,
    selectedTaskId: taskId,
    runtime: { ...initial.runtime, aiConnectionRequired: true },
    draftByTask: { [taskId]: text },
    skillSelectionByTask: {
      [taskId]: [
        {
          kind: 'chat',
          ref: { source: 'builtin', skillId: 'skill-creator', digest: 'a'.repeat(64) },
        },
      ],
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Composer taskId={taskId} />));
    expect(container.querySelector('.composer-ai-connection')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!.click(),
    );
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text, skills: [] }));
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    useAppStore.setState(initial, true);
  }
});

it.each([
  ['GitHubにIssueを起票して', GITHUB_ISSUE_INPUT_EXAMPLE],
  ['GitHubにpushして', GITHUB_PUSH_INPUT_EXAMPLE],
] as const)(
  'offers the correct example for %s and accepts the request without an AI connection',
  async (short, example) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const taskId = 'github-issue';
    const start = vi.fn().mockResolvedValue({ turnId: 'turn-issue' });
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: { tasks: {}, turns: { start } },
    });
    const initial = useAppStore.getInitialState();
    useAppStore.setState({
      ...initial,
      selectedTaskId: taskId,
      runtime: { ...initial.runtime, aiConnectionRequired: true },
      draftByTask: { [taskId]: short },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Composer taskId={taskId} />));
      const hint = container.querySelector('.composer-ai-connection')!;
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')
          ?.disabled,
      ).toBe(false);
      await act(async () => hint.querySelector('button')!.click());
      expect(container.querySelector('textarea')?.value).toBe(example);
      expect(start).not.toHaveBeenCalled();
      const text = example
        .replace('<所有者>/<リポジトリ>', 'team/repo')
        .replace('<40文字のコミットSHA>', 'a'.repeat(40));
      await act(async () => useAppStore.setState({ draftByTask: { [taskId]: text } }));
      const send = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-send-button"]',
      )!;
      await act(async () =>
        useAppStore.setState({
          draftAttachmentsByTask: {
            [taskId]: [
              {
                id: 'image-one',
                fileName: 'one.png',
                mimeType: 'image/png',
                byteLength: 100,
                createdAt: '2026-10-27T00:00:00.000Z',
              },
            ],
          },
        }),
      );
      expect(send.disabled).toBe(true);
      expect(container.querySelector('.composer-ai-connection')?.textContent).toContain(
        '画像やSkillを外してください',
      );
      await act(async () => useAppStore.setState({ draftAttachmentsByTask: {} }));
      expect(send.disabled).toBe(false);
      await act(async () => send.click());
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text }));
    } finally {
      await act(async () => root.unmount());
      container.remove();
      useAppStore.setState(initial, true);
    }
  },
);

it('opens approval for a complete GitHub issue without using or clearing the pinned Skill', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const taskId = 'issue-with-skill';
  const selectedSkill: TurnSkillSelection = {
    kind: 'chat',
    ref: { source: 'builtin', skillId: 'skill-creator', digest: 'a'.repeat(64) },
  };
  const start = vi.fn().mockResolvedValue({ turnId: 'turn-issue' });
  const setDraftSelection = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { tasks: {}, turns: { start }, skills: { setDraftSelection } },
  });
  const initial = useAppStore.getInitialState();
  useAppStore.setState({
    ...initial,
    selectedTaskId: taskId,
    skillSelectionByTask: { [taskId]: [selectedSkill] },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const approvalButton = () =>
    [...container.querySelectorAll('button')].find((button) => button.textContent === '起票に進む');
  const updateText = (text: string) => useAppStore.setState({ draftByTask: { [taskId]: text } });
  const issue = GITHUB_ISSUE_INPUT_EXAMPLE.replace('<所有者>/<リポジトリ>', 'team/repo');

  try {
    await act(async () => root.render(<Composer taskId={taskId} />));
    for (const other of [
      'GitHubにIssueを起票して',
      GITHUB_ISSUE_INPUT_EXAMPLE,
      GITHUB_INPUT_EXAMPLES.comment.replace('<所有者>/<リポジトリ>', 'team/repo'),
      GITHUB_INPUT_EXAMPLES.pull.replace('<所有者>/<リポジトリ>', 'team/repo'),
      GITHUB_PUSH_INPUT_EXAMPLE.replace('<所有者>/<リポジトリ>', 'team/repo').replace(
        '<40文字のコミットSHA>',
        'a'.repeat(40),
      ),
    ]) {
      await act(async () => updateText(other));
      expect(approvalButton()).toBeUndefined();
    }
    await act(async () => updateText(issue));
    expect(approvalButton()?.disabled).toBe(false);
    expect(container.querySelector('.composer-ai-connection')?.textContent).toContain(
      '選択したSkillはこのタスクに残ります。',
    );
    const send = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-send-button"]',
    )!;
    expect(send.disabled).toBe(true);
    await act(async () => {
      const textarea = container.querySelector('textarea')!;
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(start).not.toHaveBeenCalled();

    await act(async () => {
      useAppStore.setState({
        draftAttachmentsByTask: {
          [taskId]: [
            {
              id: 'image-one',
              fileName: 'one.png',
              mimeType: 'image/png',
              byteLength: 100,
              createdAt: '2026-10-27T00:00:00.000Z',
            },
          ],
        },
      });
      approvalButton()?.click();
    });
    expect(approvalButton()).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    await act(async () =>
      useAppStore.setState({
        draftAttachmentsByTask: {},
        permissionChangeByTask: { [taskId]: 'full' },
      }),
    );
    expect(approvalButton()?.disabled).toBe(true);
    await act(async () => useAppStore.setState({ permissionChangeByTask: {} }));

    await act(async () => {
      const previous = approvalButton()!;
      updateText(issue.replace('設定を開くと画面が固まる', '修正後のタイトル'));
      previous.click();
    });
    expect(start).not.toHaveBeenCalled();
    await act(async () => updateText(issue));
    await act(async () => approvalButton()!.click());
    expect(start).toHaveBeenCalledExactlyOnceWith({
      taskId,
      text: issue,
      skills: [],
      attachmentIds: [],
      attachmentSelectionIdentity: null,
    });
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([selectedSkill]);
    expect(setDraftSelection).not.toHaveBeenCalled();

    await act(async () =>
      useAppStore.setState({
        draftByTask: { [taskId]: 'この作業を続けてください。' },
        sendingByTask: {},
      }),
    );
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    expect(start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'この作業を続けてください。',
        skills: [selectedSkill],
      }),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useAppStore.setState(initial, true);
  }
});

it('shows confirmation pending with the actual preset, preserves input, blocks Enter, and restores controls on cancel', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const taskId = 'permission-ui';
  const permission = { preset: 'ask' as const, policyEpoch: 0 };
  let cancel!: (error: Error) => void;
  const setPermission = vi.fn(
    () =>
      new Promise<PermissionSettings>((_resolve, reject) => {
        cancel = reject;
      }),
  );
  const start = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      permissions: { set: setPermission, get: vi.fn().mockResolvedValue(permission) },
      turns: { start, queue: vi.fn(), stopAndSend: vi.fn(), cancel: vi.fn() },
    },
  });
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    selectedTaskId: taskId,
    permissionByTask: { [taskId]: permission },
    draftByTask: { [taskId]: '下書き\n続き' },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let changing: Promise<void> | undefined;
  try {
    await act(async () => root.render(<Composer taskId={taskId} />));
    await act(async () => {
      changing = useAppStore.getState().setAccessPreset(taskId, 'full');
    });
    const selector = container.querySelector<HTMLButtonElement>('[data-testid="access-selector"]')!;
    const send = container.querySelector<HTMLButtonElement>(
      '[data-testid="composer-send-button"]',
    )!;
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(selector.textContent).toBe('確認待ち');
    expect(selector.title).toContain('変更前の権限: 確認する');
    expect(selector.getAttribute('data-access-preset')).toBe('ask');
    expect(selector.getAttribute('aria-busy')).toBe('true');
    expect(selector.disabled).toBe(true);
    expect(send.disabled).toBe(true);
    expect(container.querySelector('.composer-permission-pending')?.textContent).toBe(
      PERMISSION_CHANGE_PENDING_MESSAGE,
    );
    expect(textarea.disabled).toBe(false);
    expect(textarea.value).toBe('下書き\n続き');
    await act(async () =>
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      ),
    );
    expect(start).not.toHaveBeenCalled();
    expect(useAppStore.getState().draftByTask[taskId]).toBe('下書き\n続き');
    for (const options of [{ shiftKey: true }, { isComposing: true }]) {
      const key = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...options,
      });
      await act(async () => {
        textarea.dispatchEvent(key);
      });
      expect(key.defaultPrevented).toBe(false);
    }
    await act(async () => {
      cancel(Object.assign(new Error('cancelled'), { code: 'USER_CANCELED' }));
      await changing;
    });
    expect(selector.getAttribute('data-access-preset')).toBe('ask');
    expect(selector.textContent).toBe('確認する');
    expect(selector.disabled).toBe(false);
    expect(send.disabled).toBe(false);
    expect(container.querySelector('.composer-permission-pending')).toBeNull();

    await act(async () =>
      useAppStore.setState({
        permissionChangeByTask: { [taskId]: 'full' },
        draftByTask: { [taskId]: '' },
        turnByTask: {
          [taskId]: {
            turnId: 'running',
            stage: 'executing',
            reachedStageIndex: 2,
            status: 'running',
            startedAt: 1,
            streamingMessageId: null,
            streamingContent: '',
            runtimeStarting: false,
          },
        },
      }),
    );
    expect(send.getAttribute('aria-label')).toBe('実行を停止');
    expect(send.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
