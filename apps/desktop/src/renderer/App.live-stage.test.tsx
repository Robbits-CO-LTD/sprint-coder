// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from './store/appStore';
import { resetStagePreferenceForTest, stageChoice } from './lib/live-stage-preference';
import { SETUP_COMPLETE_KEY } from './lib/setup-preference';
import type { ApprovalSummary, TeamDetail } from './types/sprint-coder';

// The app with its own conversation (the real Composer in the real SurfaceLayer) and the live stage
// over it. What stands around them is stubbed: these tests are about where the keys go when Team
// work brings the stage up by itself.
vi.mock('./components/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('./components/GraphPanel', () => ({ GraphPanel: () => null }));
vi.mock('./components/TeamCanvas/TeamCanvas', () => ({ TeamCanvas: () => null }));
vi.mock('./components/TeamListView', () => ({ TeamListView: () => null }));
vi.mock('./components/SettingsDialog', () => ({ SettingsDialog: () => null }));
vi.mock('./components/AppTitlebar', () => ({ AppTitlebar: () => null }));
vi.mock('./components/SidebarResizer', () => ({ SidebarResizer: () => null }));

import App from './App';

const taskId = 'task';
const started = Date.UTC(2026, 9, 20, 1, 0, 0);
const iso = (minute: number) => new Date(started + minute * 60_000).toISOString();

const team = {
  team: {
    id: 'team',
    taskId,
    state: 'active',
    leaderAgentId: 'lead',
    budget: {},
    policy: {
      maxAgentDepth: 4,
      maxConcurrentExecutions: 50,
      allowWorkerDirectMessages: true,
      budgetMode: 'bounded',
    },
    revision: 1,
    createdAt: iso(0),
    updatedAt: iso(0),
  },
  workers: [
    { id: 'lead', kind: 'leader', role: 'leader', state: 'ready', parentAgentId: null },
    { id: 'a', kind: 'worker', role: '画面', state: 'busy', parentAgentId: 'lead' },
  ].map((agent) => ({
    teamId: 'team',
    threadId: `thread-${agent.id}`,
    taskId,
    objective: null,
    writeCapable: true,
    currentActivity: null,
    engine: 'codex',
    connectionId: null,
    requestedProvider: null,
    requestedModel: null,
    depth: 1,
    canDelegate: false,
    managerPolicy: null,
    liveOutput: '',
    reasoningActive: false,
    usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
    createdAt: iso(1),
    updatedAt: iso(1),
    ...agent,
  })),
  messages: [],
  executions: [],
  missions: [],
  activities: [],
  budgets: [],
} as unknown as TeamDetail;

const approval = {
  id: 'approval-1',
  taskId,
  turnId: 'turn-1',
  callId: 'call-1',
  toolName: 'run_command',
  state: 'pending',
  decision: null,
  revision: 0,
  policyEpoch: 1,
  risk: 'medium',
  impact: 'workspace',
  capability: 'command.run',
  challenge: 'challenge',
  reason: '部品を入れます',
  target: 'npm install',
  execution: 'npm install',
  createdAt: iso(5),
  expiresAt: new Date(started + 24 * 60 * 60_000).toISOString(),
} as unknown as ApprovalSummary;

let container: HTMLDivElement;
let root: Root;
const initial = useAppStore.getState();
const cancelActiveTurn = vi.fn(async () => true);
const stopAllTeamWorkers = vi.fn(async () => undefined);
const resolveApproval = vi.fn(async () => undefined);

const q = <T extends HTMLElement = HTMLElement>(testId: string) =>
  container.querySelector<T>(`[data-testid="${testId}"]`);
const composer = () => q<HTMLTextAreaElement>('composer-textarea')!;
const anchor = () => container.querySelector<HTMLElement>('.surface-anchor')!;
const set = (state: Partial<ReturnType<typeof useAppStore.getState>>) =>
  act(async () => useAppStore.setState(state));
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** What a key press does to the focused field: the browser writes, then tells the page. */
async function write(text: string, inputType = 'insertText') {
  const field = document.activeElement as HTMLTextAreaElement;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setValue.call(field, text);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
  });
}
async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => document.activeElement!.dispatchEvent(event));
  return event;
}
async function compose(type: 'compositionstart' | 'compositionend', data = '') {
  await act(async () =>
    document.activeElement!.dispatchEvent(new CompositionEvent(type, { bubbles: true, data })),
  );
}

/** Sends from the input as the store does it: the field is disabled until the Turn is accepted. */
async function send(text: string) {
  composer().focus();
  await write(text);
  await press('Enter');
  expect(startTurn).toHaveBeenCalled();
  // A browser lets go of a disabled field.
  await set({ sendingByTask: { [taskId]: true }, draftByTask: { [taskId]: '' } });
  act(() => composer().blur());
  await set({
    sendingByTask: { [taskId]: false },
    turnByTask: {
      [taskId]: {
        turnId: 'turn-1',
        stage: 'executing',
        runtimeStarting: false,
        reachedStageIndex: 2,
        status: 'running',
        startedAt: started,
        streamingMessageId: null,
        streamingContent: '',
      },
    },
  });
  expect(document.activeElement).toBe(composer());
}
const startTurn = vi.fn(async () => null);

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: started + 10 * 60_000 });
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  window.localStorage.clear();
  window.localStorage.setItem(SETUP_COMPLETE_KEY, '1');
  resetStagePreferenceForTest();
  for (const mock of [cancelActiveTurn, stopAllTeamWorkers, resolveApproval, startTurn])
    mock.mockClear();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { tasks: {}, turns: { start: vi.fn() }, teams: {}, settings: {} },
  });
  useAppStore.setState({
    init: vi.fn(),
    initialized: true,
    sprintCoderAvailable: true,
    tasks: [{ id: taskId, title: '集計', archived: false, createdAt: 0, updatedAt: 0 }] as never,
    selectedTaskId: taskId,
    teamViewOpen: false,
    startTurn,
    cancelActiveTurn,
    stopAllTeamWorkers,
    resolveApproval,
  } as unknown as Partial<ReturnType<typeof useAppStore.getState>>);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(initial, true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('opens the side chat from the header and restores the main input on shortcut and Escape', async () => {
  const toggle = q<HTMLButtonElement>('side-chat-toggle')!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  expect(q('side-chat-panel')?.contains(document.activeElement)).toBe(true);
  await press(';', { ctrlKey: true });
  expect(q('side-chat-panel')).toBeNull();
  expect(document.activeElement).toBe(composer());
  await press(';', { ctrlKey: true });
  expect(q('side-chat-panel')).not.toBeNull();
  await press('Escape');
  expect(document.activeElement).toBe(composer());
  expect(cancelActiveTurn).not.toHaveBeenCalled();
});

describe('the stage that Team work brings up by itself', () => {
  it('opens after a request is sent from the input, which has the focus back and nothing in it', async () => {
    await send('集計を作って');
    await wait(10_000);
    expect(q('live-stage')).toBeNull();
    await set({ teamByTask: { [taskId]: team } });
    expect(q('live-stage')).not.toBeNull();
    // The keys still go where the person left them, not to the stage and its buttons.
    expect(document.activeElement).toBe(composer());
    expect(anchor().hasAttribute('inert')).toBe(false);
  });

  it('gives way to the first letter, which is in the input with those after it', async () => {
    await send('集計を作って');
    await wait(10_000);
    await set({ teamByTask: { [taskId]: team }, approvalsByTask: { [taskId]: [approval] } });
    expect(q('live-stage')).not.toBeNull();
    expect(container.querySelector('.live-stage [data-testid="approval-card"]')).not.toBeNull();
    // The card of the open approval does not take the focus from the input either.
    expect(document.activeElement).toBe(composer());
    // Keys that write nothing reach neither the answers nor the stop.
    await press('Enter');
    expect(q('live-stage')).not.toBeNull();

    await press('つ');
    await write('つ');
    expect(q('live-stage')).toBeNull();
    expect(document.activeElement).toBe(composer());
    await write('つづき');
    expect(useAppStore.getState().draftByTask[taskId]).toBe('つづき');
    for (const action of [resolveApproval, stopAllTeamWorkers, cancelActiveTurn])
      expect(action).not.toHaveBeenCalled();
    // Making room for writing is no choice against the stage.
    expect(stageChoice(taskId)).toBeUndefined();
    expect(q('stage-entry')).not.toBeNull();
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
  });

  it('gives way to an IME before it has written anything, and stays away while it composes', async () => {
    await send('集計を作って');
    await wait(10_000);
    await set({ teamByTask: { [taskId]: team } });
    await compose('compositionstart');
    expect(q('live-stage')).toBeNull();
    expect(document.activeElement).toBe(composer());
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
    await write('つづ', 'insertCompositionText');
    await compose('compositionend', 'つづ');
    expect(useAppStore.getState().draftByTask[taskId]).toBe('つづ');
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
  });

  it('stays away while there is text, wherever the focus is, and while an IME is composing', async () => {
    await send('集計を作って');
    await write('追加で');
    await set({ teamByTask: { [taskId]: team } });
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
    act(() => composer().blur());
    await wait(60_000);
    expect(q('live-stage')).toBeNull();

    act(() => composer().focus());
    await write('');
    await compose('compositionstart');
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
    expect(q('stage-entry')).not.toBeNull();
  });

  it('comes once what was written is sent, and after a pause once it is erased', async () => {
    await send('集計を作って');
    await write('追加で');
    await set({ teamByTask: { [taskId]: team } });
    await wait(10_000);
    // Erased: the person may be about to write it another way.
    await write('');
    await wait(2_000);
    expect(q('live-stage')).toBeNull();
    await write('あ');
    await write('');
    await wait(2_000);
    expect(q('live-stage')).toBeNull();
    await wait(2_000);
    expect(q('live-stage')).not.toBeNull();
    expect(document.activeElement).toBe(composer());

    // Written over the stage, and sent: the stage comes back.
    await write('つづき');
    expect(q('live-stage')).toBeNull();
    await wait(10_000);
    await set({ sendingByTask: { [taskId]: true }, draftByTask: { [taskId]: '' } });
    act(() => composer().blur());
    await wait(10_000);
    expect(q('live-stage')).toBeNull();
    await set({ sendingByTask: { [taskId]: false } });
    await wait(10);
    expect(q('live-stage')).not.toBeNull();
    expect(document.activeElement).toBe(composer());
    expect(anchor().hasAttribute('inert')).toBe(false);
  });

  it('is left for good by the person, and does not come back after the next message', async () => {
    await send('集計を作って');
    await wait(10_000);
    await set({ teamByTask: { [taskId]: team } });
    // Escape is the stage's own, also from the input under it.
    expect((await press('Escape')).defaultPrevented).toBe(true);
    expect(q('live-stage')).toBeNull();
    expect(document.activeElement).toBe(composer());
    expect(stageChoice(taskId)).toBe('closed');
    await write('つづき');
    await write('');
    await wait(60_000);
    expect(q('live-stage')).toBeNull();
  });

  it('covers the conversation from the keyboard as soon as the focus leaves the input', async () => {
    await send('集計を作って');
    await wait(10_000);
    await set({ teamByTask: { [taskId]: team } });
    expect((await press('Tab')).defaultPrevented).toBe(true);
    expect(q('live-stage')!.contains(document.activeElement)).toBe(true);
    expect(anchor().hasAttribute('inert')).toBe(true);
    // From the stage the stop is reached as ever, and it stays a stop.
    act(() => q('live-stage-stop')!.focus());
    act(() => q('live-stage-stop')!.click());
    expect(stopAllTeamWorkers).toHaveBeenCalledWith(taskId);
  });

  it('takes the focus as before where the input does not have it', async () => {
    await send('集計を作って');
    await wait(10_000);
    act(() => composer().blur());
    await set({ teamByTask: { [taskId]: team } });
    expect(document.activeElement).toBe(q('live-stage'));
    expect(anchor().hasAttribute('inert')).toBe(true);
  });

  it('leaves other fields alone, and comes when they are left', async () => {
    await send('集計を作って');
    await wait(10_000);
    const search = document.createElement('input');
    document.body.append(search);
    try {
      act(() => search.focus());
      await set({ teamByTask: { [taskId]: team } });
      await wait(60_000);
      expect(q('live-stage')).toBeNull();
      act(() => search.blur());
      await wait(100);
      expect(q('live-stage')).not.toBeNull();
    } finally {
      search.remove();
    }
  });
});
