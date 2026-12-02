// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectReferenceFolderPickResult, TurnSkillSelection } from '@sprint-coder/contracts';
import { FOLDER_ADD_REQUEST } from '../../../chat-continuation';
import { useAppStore } from '../../store/appStore';
import { ChatContinuation } from './ChatContinuation';

const initial = useAppStore.getInitialState();
const pin: TurnSkillSelection = {
  kind: 'chat',
  ref: { source: 'builtin', skillId: 'review', digest: 'a'.repeat(64) },
};
const reference = { id: 'ref-1', label: 'Reference notes' };
const picked = { added: [reference], alreadyRegistered: 0, skipped: 0, canceled: false };
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let pick: ReturnType<typeof vi.fn>;
let list: ReturnType<typeof vi.fn>;
let available: ReturnType<typeof vi.fn>;
let replaceRoots: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  pick = vi.fn().mockResolvedValue(picked);
  list = vi.fn().mockResolvedValue([reference]);
  available = vi.fn().mockResolvedValue(true);
  replaceRoots = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      projects: { referenceFolders: { pick, list, available }, folders: { replace: replaceRoots } },
    },
  });
});

function arrange(projectId: string | null) {
  useAppStore.setState({
    selectedTaskId: 't',
    tasks: [{ id: 't', projectId, workspacePath: null }],
    projects: projectId === null ? [] : [{ id: projectId, name: 'repo', folderCount: 0 }],
    workspaceByTask: {},
    sendingByTask: {},
    skillSelectionByTask: { t: [pin] },
    messagesByTask: {
      t: [
        {
          id: 'm',
          author: 'assistant',
          turnId: 'turn',
          content: `調査に参照資料が必要です。\n${FOLDER_ADD_REQUEST}`,
        },
      ],
    },
  } as unknown as Partial<ReturnType<typeof useAppStore.getState>>);
}

async function mount(onResume = vi.fn()) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ChatContinuation taskId="t" onResume={onResume} />));
  return { host, onResume };
}

const pickLabel = '参照フォルダーを選ぶ';
const resumeLabel = '参照フォルダーを使って続ける';

function button(label: string) {
  return [...host!.querySelectorAll('button')].find((b) => b.textContent === label);
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  useAppStore.setState(initial, true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

describe('ChatContinuation reference folder request', () => {
  it('uses the separate read-only picker even without work roots and continues with existing Skill pins', async () => {
    arrange('p');
    pick.mockResolvedValueOnce({ ...picked, alreadyRegistered: 2, skipped: 1 });
    const { host, onResume } = await mount();
    expect(host.textContent).toContain('読み取り専用');
    expect(available).toHaveBeenCalledExactlyOnceWith('t');
    expect(pick).not.toHaveBeenCalled();
    expect(button(resumeLabel)).toBeUndefined();
    await act(async () => button(pickLabel)!.click());
    expect(pick).toHaveBeenCalledExactlyOnceWith('p');
    expect(host.textContent).toContain('1件追加');
    expect(host.textContent).toContain('2件は登録済み');
    expect(host.textContent).toContain('1件を追加できませんでした');
    expect(host.textContent).toContain(reference.label);
    expect(onResume).not.toHaveBeenCalled();
    await act(async () => button(resumeLabel)!.click());
    expect(available).toHaveBeenLastCalledWith('t', [reference.id]);
    expect(list).not.toHaveBeenCalled();
    expect(onResume).toHaveBeenCalledExactlyOnceWith(
      '追加した参照フォルダーを使って、先ほどの依頼を続けてください。',
      [pin],
    );
    expect(replaceRoots).not.toHaveBeenCalled();
  });

  it.each<{ result: ProjectReferenceFolderPickResult; note: string }>([
    { result: { ...picked, added: [], canceled: true }, note: '選択を取り消しました' },
    { result: { ...picked, added: [], alreadyRegistered: 1 }, note: '1件は登録済み' },
    { result: { ...picked, added: [], skipped: 1 }, note: '1件を追加できませんでした' },
  ])('does not offer continuation when $note', async ({ result, note }) => {
    arrange('p');
    pick.mockResolvedValueOnce(result);
    const { host, onResume } = await mount();
    await act(async () => button(pickLabel)!.click());
    expect(host.textContent).toContain(note);
    expect(button(resumeLabel)).toBeUndefined();
    expect(onResume).not.toHaveBeenCalled();
  });

  it('does not continue when the grant is revoked or points to a changed root', async () => {
    arrange('p');
    const { host, onResume } = await mount();
    await act(async () => button(pickLabel)!.click());
    available.mockResolvedValueOnce(false);
    await act(async () => button(resumeLabel)!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('状態を確認');
    expect(available).toHaveBeenCalledWith('t', [reference.id]);
    expect(onResume).not.toHaveBeenCalled();
  });

  it('does not continue if the Task moves to another project while checking the grant', async () => {
    arrange('p');
    const { onResume } = await mount();
    await act(async () => button(pickLabel)!.click());
    let deliver!: (value: boolean) => void;
    available.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        deliver = resolve;
      }),
    );
    await act(async () => button(resumeLabel)!.click());
    await act(async () => arrange('new-project'));
    await act(async () => deliver(true));
    expect(button(resumeLabel)).toBeUndefined();
    expect(onResume).not.toHaveBeenCalled();
  });

  it('checks the new model and does not offer the picker while unsupported', async () => {
    arrange('p');
    const { host } = await mount();
    expect(button(pickLabel)).toBeDefined();
    let deliver!: (value: boolean) => void;
    available.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        deliver = resolve;
      }),
    );
    await act(async () =>
      useAppStore.setState((state) => ({ runtime: { ...state.runtime, model: 'no-tools' } })),
    );
    expect(host.textContent).toContain('対応しているか確認中');
    expect(button(pickLabel)).toBeUndefined();
    await act(async () => deliver(false));
    expect(host.textContent).toContain('参照フォルダーを利用できません');
    expect(button(pickLabel)).toBeUndefined();
    expect(pick).not.toHaveBeenCalled();
  });

  it('rechecks availability on picker activation and refuses an obsolete model state', async () => {
    arrange('p');
    const { host } = await mount();
    available.mockResolvedValueOnce(false);
    await act(async () => button(pickLabel)!.click());
    expect(host.textContent).toContain('参照フォルダーを利用できません');
    expect(pick).not.toHaveBeenCalled();
  });

  it('rechecks after Main confirms a model selection with unchanged optimistic values', async () => {
    arrange('p');
    const { host } = await mount();
    expect(button(pickLabel)).toBeDefined();
    available.mockResolvedValueOnce(false);
    await act(async () =>
      useAppStore.setState((state) => ({ modelPicker: { ...state.modelPicker } })),
    );
    expect(host.textContent).toContain('参照フォルダーを利用できません');
    expect(button(pickLabel)).toBeUndefined();
  });

  it('checks current model support again after picking before continuing', async () => {
    arrange('p');
    const { host, onResume } = await mount();
    await act(async () => button(pickLabel)!.click());
    available.mockResolvedValue(false);
    await act(async () => button(resumeLabel)!.click());
    expect(host.textContent).toContain('参照フォルダーを利用できません');
    expect(button(resumeLabel)).toBeUndefined();
    expect(onResume).not.toHaveBeenCalled();
  });

  it('explains when the Task does not have a project', async () => {
    arrange(null);
    const { host } = await mount();
    expect(host.textContent).toContain('このタスクをプロジェクトに入れてください');
    expect(button(pickLabel)).toBeUndefined();
    expect(available).not.toHaveBeenCalled();
  });
});
