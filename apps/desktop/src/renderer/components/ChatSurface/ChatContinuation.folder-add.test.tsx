// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FOLDER_ADD_REQUEST } from '../../../chat-continuation';
import { useAppStore } from '../../store/appStore';
import { ChatContinuation } from './ChatContinuation';

vi.mock('../ProjectEditorDialog', () => ({
  ProjectEditorDialog: ({ onSaved }: { onSaved: (project: unknown) => void }) => (
    <button type="button" onClick={() => onSaved({})}>
      保存（テスト）
    </button>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const initial = useAppStore.getState();
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function arrange(projectId: string | null) {
  useAppStore.setState({
    tasks: [{ id: 't', projectId, workspacePath: '/work/repo' }],
    projects: projectId === null ? [] : [{ id: projectId, name: 'repo', folderCount: 1 }],
    workspaceByTask: {},
    sendingByTask: {},
    messagesByTask: {
      t: [
        {
          id: 'm',
          author: 'assistant',
          turnId: 'turn',
          content: `.claude のSkillを読むにはフォルダーの追加が必要です。\n${FOLDER_ADD_REQUEST}`,
        },
      ],
    },
  } as unknown as Partial<ReturnType<typeof useAppStore.getState>>);
}

function mount(onResume = vi.fn()) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<ChatContinuation taskId="t" onResume={onResume} />));
  return { host, onResume };
}

function button(label: string) {
  return [...host!.querySelectorAll('button')].find((b) => b.textContent === label);
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  useAppStore.setState(initial, true);
});

describe('ChatContinuation folder-add request', () => {
  it('adds a folder through the Project editor, then offers to resume', () => {
    arrange('p');
    const { onResume } = mount();
    expect(button('追加したフォルダーで続ける')).toBeUndefined();
    act(() => button('フォルダーを追加する')!.click());
    act(() => button('保存（テスト）')!.click());
    act(() => button('追加したフォルダーで続ける')!.click());
    expect(onResume).toHaveBeenCalledWith(
      '追加したフォルダーで、先ほどの依頼を続けてください。',
      [],
    );
    act(() => button('フォルダーを追加する')!.click());
    expect(button('追加したフォルダーで続ける')).toBeUndefined();
  });

  it('explains that a Project is needed when the Task has none', () => {
    arrange(null);
    const { host } = mount();
    expect(host.textContent).toContain('このTaskをProjectに入れてください');
    expect(button('フォルダーを追加する')).toBeUndefined();
  });
});
