// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import { ChatSurface } from './ChatSurface';

vi.mock('./SurfaceHeader', () => ({ SurfaceHeader: () => null }));
vi.mock('./Timeline', () => ({ Timeline: () => null }));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./SettingsProposalCard', () => ({ SettingsProposalCard: () => null }));
vi.mock('./SurfaceFooter', () => ({ SurfaceFooter: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = {
  id: 'task-1',
  projectId: null,
  title: 'T',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T00:00:00.000Z',
};

describe('ChatSurface error banner', () => {
  let host: HTMLDivElement;
  beforeEach(() => {
    useAppStore.setState(useAppStore.getInitialState(), true);
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => host.remove());

  it('shows the store error as a dismissible alert', () => {
    useAppStore.setState({ error: 'モデルを変更できませんでした' });
    const root = createRoot(host);
    act(() => root.render(<ChatSurface task={task} />));
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('モデルを変更できませんでした');

    act(() => host.querySelector<HTMLButtonElement>('.surface-error-dismiss')!.click());
    expect(useAppStore.getState().error).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    act(() => root.unmount());
  });

  it('renders nothing when there is no error', () => {
    const root = createRoot(host);
    act(() => root.render(<ChatSurface task={task} />));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    act(() => root.unmount());
  });
});
