// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SettingsProposalView } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';
import { ChatSurface } from './ChatSurface';

vi.mock('./SurfaceHeader', () => ({ SurfaceHeader: () => null }));
vi.mock('./Timeline', () => ({ Timeline: () => null }));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./SurfaceFooter', () => ({ SurfaceFooter: () => null }));

const initial = useAppStore.getInitialState();
const selection: SettingsProposalView = {
  taskId: 'task-a',
  turnId: 'turn-a',
  id: 'proposal-a',
  revision: 1,
  action: 'check_github_login',
  phase: 'selection',
  projectLabel: '確認用プロジェクト',
  target: '',
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

let host: HTMLDivElement;
let root: Root;
let current: Map<string, SettingsProposalView>;
let subscribers: Set<(view: SettingsProposalView) => void>;
let clearedSubscribers: Set<(cleared: { taskId: string; id: string }) => void>;
let dismiss: ReturnType<typeof vi.fn>;
let get: ReturnType<typeof vi.fn>;
let decide: ReturnType<typeof vi.fn>;
let unsubscribed: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ selectedTaskId: 'task-a' });
  current = new Map();
  subscribers = new Set();
  clearedSubscribers = new Set();
  dismiss = vi.fn().mockResolvedValue(undefined);
  get = vi.fn(async (taskId: string) => current.get(taskId) ?? null);
  decide = vi.fn().mockResolvedValue(undefined);
  unsubscribed = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      settingsProposals: {
        get,
        decide,
        dismiss,
        subscribeCleared(listener: (cleared: { taskId: string; id: string }) => void) {
          clearedSubscribers.add(listener);
          return () => clearedSubscribers.delete(listener);
        },
        subscribe(listener: (view: SettingsProposalView) => void) {
          subscribers.add(listener);
          return () => {
            subscribers.delete(listener);
            unsubscribed();
          };
        },
      },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, 'sprintCoder');
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

function mount(taskId = 'task-a') {
  return act(async () =>
    root.render(
      <ChatSurface
        task={{
          id: taskId,
          title: `タスク名 ${taskId}`,
          projectId: null,
          pinned: false,
          archived: false,
          goal: null,
          goalState: null,
          workspacePath: null,
          localOnly: true,
          createdAt: '2026-10-27T00:00:00.000Z',
          updatedAt: '2026-10-27T00:00:00.000Z',
        }}
      />,
    ),
  );
}

function publish(proposal: SettingsProposalView): void {
  current.set(proposal.taskId, proposal);
  for (const listener of subscribers) listener(proposal);
}

it('removes the previous task’s completed proposal from the chat when switching tasks', async () => {
  current.set(selection.taskId, {
    ...selection,
    phase: 'finished',
    outcome: 'github_login_present',
  });
  await mount();
  expect(host.textContent).toContain('github.comのローカル認証情報があります');
  await mount('task-b');
  expect(host.querySelector('.settings-proposal-card')).toBeNull();
  await mount();
  expect(host.querySelectorAll('.settings-proposal-card')).toHaveLength(1);
});

function button(label: string) {
  return [...host.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
}

it('preserves an update received before get finishes and ignores other tasks or older revisions', async () => {
  const delayed = deferred<SettingsProposalView>();
  get.mockReturnValueOnce(delayed.promise);
  await mount();
  const latest = {
    ...selection,
    revision: 2,
    phase: 'approval',
    target: 'Selected directory',
  } as const;
  await act(async () => {
    publish(latest);
    publish({ ...selection, taskId: 'other-task', projectLabel: 'Other Project' });
  });
  await act(async () => delayed.resolve(selection));
  await act(async () => {
    for (const listener of subscribers) listener(selection);
  });
  expect(host.textContent).toContain('Selected directory');
  expect(host.textContent).not.toContain('Other Project');
  expect(button('ログイン状態を確認')).toBeDefined();
  expect(button('対象を選ぶ')).toBeUndefined();
  expect(document.activeElement).toBe(host.querySelector('section'));
  expect(decide).not.toHaveBeenCalled();
});

it('selects a target once, requests separate approval and removes target details on completion', async () => {
  current.set(selection.taskId, selection);
  await mount();
  expect(host.textContent).toContain('github.comのローカル認証状態を確認します');
  expect(host.textContent).toContain('タスク名 task-a');
  expect(host.textContent).toContain(selection.projectLabel);
  expect(decide).not.toHaveBeenCalled();
  const picking = deferred<void>();
  decide.mockReturnValueOnce(picking.promise);
  await act(async () => {
    button('対象を選ぶ')!.click();
    button('対象を選ぶ')!.click();
    publish({ ...selection, revision: 2, phase: 'picking' });
  });
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 1,
    decision: 'select',
  });
  expect(host.textContent).toContain('対象の選択を待っています');
  expect(button('ログイン状態を確認')).toBeUndefined();
  await act(async () => {
    publish({
      ...selection,
      revision: 3,
      phase: 'approval',
      target: 'Selected directory',
      details: 'Physical location shown for confirmation',
    });
    picking.resolve(undefined);
  });
  expect(host.textContent).toContain('Selected directory');
  expect(host.textContent).toContain('Physical location shown for confirmation');
  const applying = deferred<void>();
  decide.mockReturnValueOnce(applying.promise);
  await act(async () => {
    button('ログイン状態を確認')!.click();
    publish({ ...selection, revision: 4, phase: 'applying', target: 'Selected directory' });
  });
  expect(decide).toHaveBeenLastCalledWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 3,
    decision: 'approve',
  });
  expect(host.textContent).toContain('承認した操作を処理中');
  expect(host.textContent).not.toContain('認証情報があります');
  await act(async () => {
    publish({
      ...selection,
      revision: 5,
      phase: 'finished',
      outcome: 'github_login_present',
      target: 'Selected directory',
      details: 'Physical location shown for confirmation',
    });
    applying.resolve(undefined);
  });
  expect(host.textContent).toContain('github.comのローカル認証情報があります');
  expect(host.textContent).not.toContain('Selected directory');
  expect(host.textContent).not.toContain('Physical location shown for confirmation');
  expect(button('ログイン状態を確認')).toBeUndefined();
});

it('requires an explicit Skill choice and a separate review of the current draft before installing', async () => {
  const skillSelection: SettingsProposalView = {
    ...selection,
    action: 'install_skill_draft',
    choices: [
      { id: 'choice-1', label: 'Imported draft' },
      { id: 'choice-2', label: 'Other draft' },
      { id: 'choice-3', label: 'Legacy draft', requiresConversion: true },
    ],
  };
  const loadSkills = vi.fn().mockResolvedValue(undefined);
  useAppStore.setState({ loadSkills });
  current.set(selection.taskId, skillSelection);
  await mount();
  const chooseButton = 'Skillの下書きを選ぶ';
  expect(button(chooseButton)?.disabled).toBe(true);
  expect([...host.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    '下書きを選択',
    'Imported draft',
    'Other draft',
    'Legacy draft（変換が必要）',
  ]);
  expect(host.querySelector<HTMLOptionElement>('option[value="choice-3"]')?.disabled).toBe(true);
  expect(host.textContent).toContain('設定のSkillで理由を確認できます');
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = 'choice-3';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(button(chooseButton)?.disabled).toBe(true);
  expect(decide).not.toHaveBeenCalled();

  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = 'choice-1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(button(chooseButton)?.disabled).toBe(false);

  await act(async () => publish({ ...skillSelection, revision: 2 }));
  expect(button(chooseButton)?.disabled).toBe(true);
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = 'choice-2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => button(chooseButton)!.click());
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 2,
    decision: 'select',
    choiceId: 'choice-2',
  });

  const preview: SettingsProposalView = {
    ...skillSelection,
    revision: 3,
    phase: 'approval',
    target: 'Other draft',
    files: [{ path: 'SKILL.md', content: '<b>literal</b>\nValue \u202Etext' }],
  };
  await act(async () => publish(preview));
  expect(host.querySelector('select')).toBeNull();
  expect(button('インストール')?.disabled).toBe(true);
  expect(host.querySelector('li code')?.textContent).toBe('SKILL.md');
  expect(host.querySelector('pre')?.textContent).toBe('<b>literal</b>\nValue \\u{202e}text');
  expect(host.querySelector('pre b')).toBeNull();
  const openReview = () => {
    const details = host.querySelector('details')!;
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  };
  await act(async () => openReview());
  expect(button('インストール')?.disabled).toBe(false);

  await act(async () => publish({ ...preview, revision: 4 }));
  expect(host.querySelector('details')?.open).toBe(false);
  expect(button('インストール')?.disabled).toBe(true);
  await act(async () => openReview());
  await act(async () => button('インストール')!.click());
  expect(decide).toHaveBeenCalledTimes(2);
  expect(decide).toHaveBeenLastCalledWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 4,
    decision: 'approve',
  });
  await act(async () => {
    publish({ ...preview, revision: 5, phase: 'applying' });
  });
  expect(host.querySelector('pre')?.textContent).toContain('<b>literal</b>');
  expect(button('インストール')).toBeUndefined();
  expect(loadSkills).not.toHaveBeenCalled();
  await act(async () => {
    publish({ ...preview, revision: 6, phase: 'finished', outcome: 'skill_installed' });
  });
  expect(loadSkills).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Skillをインストールしました');
  expect(host.querySelector('details')).toBeNull();
  expect(host.textContent).not.toContain('Other draft');
});

it('shows that a name conflict prevented Skill installation', async () => {
  current.set(selection.taskId, {
    ...selection,
    action: 'install_skill_draft',
    phase: 'finished',
    outcome: 'skill_name_conflict',
  });
  await mount();
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    'Skillをインストールできませんでした。同名のSkillが既に存在します。',
  );
  expect(button('インストール')).toBeUndefined();
});

it('keeps Skill installation disabled when Main has supplied no files to review', async () => {
  current.set(selection.taskId, {
    ...selection,
    action: 'install_skill_draft',
    phase: 'approval',
    target: 'Draft',
  });
  await mount();
  expect(host.textContent).toContain('確認できるSkillのファイルがありません。');
  expect(button('インストール')?.disabled).toBe(true);
  await act(async () => button('インストール')!.click());
  expect(decide).not.toHaveBeenCalled();
  expect(button('拒否')?.disabled).toBe(false);
});

it('does not replay a decision whose response was lost and can recheck before declining', async () => {
  current.set(selection.taskId, selection);
  await mount();
  decide.mockRejectedValueOnce(new Error('Synthetic transport detail'));
  await act(async () => button('対象を選ぶ')!.click());
  expect(host.textContent).toContain('操作結果を確認できませんでした');
  expect(host.textContent).not.toContain('Synthetic transport detail');
  expect(button('対象を選ぶ')).toBeUndefined();
  await act(async () => button('状態を再確認')!.click());
  expect(decide).toHaveBeenCalledOnce();
  await act(async () => {
    button('拒否')!.click();
    publish({ ...selection, revision: 2, phase: 'finished', outcome: 'declined' });
  });
  expect(decide).toHaveBeenLastCalledWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 1,
    decision: 'decline',
  });
  expect(host.textContent).toContain('提案を拒否しました');
});

it('does not show a stale update when switching tasks during an outstanding read', async () => {
  const previous = deferred<SettingsProposalView>();
  get.mockReturnValueOnce(previous.promise);
  await mount();
  const oldListener = [...subscribers][0]!;
  useAppStore.setState({ selectedTaskId: 'task-b' });
  current.set('task-b', {
    ...selection,
    id: 'proposal-b',
    taskId: 'task-b',
    action: 'check_github_login',
    phase: 'finished',
    outcome: 'github_cli_missing',
    projectLabel: 'Second Project',
  });
  await mount('task-b');
  expect(unsubscribed).toHaveBeenCalledOnce();
  await act(async () => {
    previous.resolve(selection);
    oldListener(selection);
  });
  expect(host.textContent).toContain('GitHub CLIが見つかりません');
  expect(host.textContent).not.toContain(selection.projectLabel);
  expect(decide).not.toHaveBeenCalled();
});

it.each([
  {
    outcome: 'github_cli_missing' as const,
    firstStep: 'https://cli.github.com/',
  },
  {
    outcome: 'github_login_unavailable' as const,
    firstStep: 'gh auth status --hostname github.com',
  },
])('shows a manual recovery path for $outcome', async ({ outcome, firstStep }) => {
  current.set(selection.taskId, {
    ...selection,
    action: 'check_github_login',
    phase: 'finished',
    outcome,
  });
  await mount();
  expect(host.textContent).toContain(firstStep);
  expect(host.textContent).toContain('gh auth login --hostname github.com');
  expect(decide).not.toHaveBeenCalled();
});

it('moves focus to the result card when the pressed button disappears, so Escape closes it', async () => {
  current.set(selection.taskId, {
    ...selection,
    revision: 2,
    phase: 'approval',
    target: 'github.com',
  });
  await mount();
  const approve = host.querySelector<HTMLButtonElement>('.settings-proposal-card button')!;
  approve.focus();
  expect(document.activeElement).toBe(approve);
  await act(async () => {
    publish({ ...selection, revision: 3, phase: 'finished', outcome: 'github_login_present' });
  });
  const result = host.querySelector<HTMLElement>('.settings-proposal-card[data-phase="finished"]')!;
  expect(document.activeElement).toBe(result);
  await act(async () =>
    result.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(dismiss).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 3,
  });
});

it('closes a finished result with its button or Escape and tells Main which revision closed', async () => {
  current.set(selection.taskId, {
    ...selection,
    revision: 4,
    phase: 'finished',
    outcome: 'github_login_present',
  });
  await mount();
  const card = host.querySelector<HTMLElement>('.settings-proposal-card')!;
  expect(card.dataset.tone).toBe('settled');
  expect(host.textContent).not.toContain('拒否');
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="この結果を閉じる"]')!.click(),
  );
  expect(dismiss).toHaveBeenCalledExactlyOnceWith({
    taskId: 'task-a',
    id: 'proposal-a',
    revision: 4,
  });
  expect(host.querySelector('.settings-proposal-card')).toBeNull();

  await act(async () =>
    publish({ ...selection, id: 'proposal-b', revision: 1, phase: 'finished', outcome: 'failed' }),
  );
  const next = host.querySelector<HTMLElement>('.settings-proposal-card')!;
  expect(next.dataset.tone).toBe('attention');
  await act(async () =>
    next.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(dismiss).toHaveBeenLastCalledWith({ taskId: 'task-a', id: 'proposal-b', revision: 1 });
  expect(host.querySelector('.settings-proposal-card')).toBeNull();
});

it('drops a result Main cleared but keeps a newer proposal for the same Task', async () => {
  current.set(selection.taskId, { ...selection, phase: 'finished', outcome: 'declined' });
  await mount();
  expect(host.querySelector('.settings-proposal-card')).not.toBeNull();
  await act(async () => {
    for (const listener of clearedSubscribers) listener({ taskId: 'other-task', id: 'proposal-a' });
  });
  expect(host.querySelector('.settings-proposal-card')).not.toBeNull();
  await act(async () => {
    for (const listener of clearedSubscribers) listener({ taskId: 'task-a', id: 'proposal-a' });
  });
  expect(host.querySelector('.settings-proposal-card')).toBeNull();

  await act(async () => publish({ ...selection, id: 'proposal-c' }));
  await act(async () => {
    for (const listener of clearedSubscribers) listener({ taskId: 'task-a', id: 'proposal-a' });
  });
  expect(button('対象を選ぶ')).toBeDefined();
});
