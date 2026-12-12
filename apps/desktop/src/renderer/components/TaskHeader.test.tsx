// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { TaskSummary } from '../types/sprint-coder';
import { useAppStore } from '../store/appStore';
import { TaskHeader } from './TaskHeader';

const task: TaskSummary = {
  id: 'task-1',
  projectId: null,
  title: 'UIを整える',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T00:00:00.000Z',
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Client rendering: a server render would read the store's initial state, not the Team set below.
function renderToStaticMarkup(element: ReactElement): string {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(element));
  const html = host.innerHTML;
  act(() => root.unmount());
  return html;
}

function withTeam(present: boolean, loadFailed = false) {
  useAppStore.setState({
    teamByTask: present ? ({ [task.id]: {} } as never) : {},
    teamLoadFailedByTask: loadFailed ? { [task.id]: true } : {},
  });
}

describe('TaskHeader Team button', () => {
  it('is not shown while the task has no Team (a Team starts from the conversation)', () => {
    withTeam(false);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('team-toggle');
  });

  it('stays shown when loading the Team failed, so opening it can reconnect', () => {
    withTeam(false, true);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).toContain('team-toggle');
  });

  it('shows only the Team label without an icon or Canvas subtitle', () => {
    withTeam(true);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    const button = html.match(/<button[^>]*data-testid="team-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0];

    expect(button).toBeDefined();
    expect(button).toContain('aria-label="Teamを開く"');
    expect(button).toContain('title="Teamを開く"');
    expect(button).toMatch(/>Team<\/button>$/);
    expect(button).not.toContain('Canvas');
    expect(button).not.toContain('<img');
    expect(button).not.toContain('<svg');
    expect(button).not.toContain('<small');
  });

  it('keeps reply graphs out of the header and shows work history only for a Team', () => {
    withTeam(false);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('graph-toggle');
    expect(html).not.toContain('グラフ');
    withTeam(true);
    const team = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(team).not.toContain('graph-toggle');
    expect(team).toContain('aria-label="Teamの作業グラフ"');
    const hidden = renderToStaticMarkup(<TaskHeader task={task} inert onToggleTeam={() => {}} />);
    expect(hidden).not.toContain('作業グラフ');
  });

  it('omits the placeholder overflow control', () => {
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('その他の操作');
    expect(html).not.toContain('今回のスコープ外です');
  });
});
