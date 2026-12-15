// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TurnEvent, TurnSnapshot } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, TeamDetail, TurnDiff } from '../../types/sprint-coder';
import { handleTurnEvent, useAppStore } from '../../store/appStore';
import { OPEN_PROVIDER_SETTINGS_EVENT } from '../../lib/settings-navigation';
import { Timeline } from './Timeline';

const initial = useAppStore.getState();

function message(overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id'>): ChatMessage {
  return {
    taskId: 'task-1',
    turnId: 'turn-1',
    author: 'user',
    content: '依頼',
    attachments: [],
    createdAt: '2026-10-18T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

// The store is read through useSyncExternalStore, whose server snapshot is the initial state, so
// the Timeline is mounted in jsdom rather than rendered to static markup.
async function render(
  interact?: (container: HTMLElement) => void | Promise<void>,
): Promise<string> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<Timeline taskId="task-1" />));
  try {
    await interact?.(container);
    return container.innerHTML;
  } finally {
    await act(async () => root.unmount());
  }
}

it('keeps the latest action outside the scrollport and only focusable while reading history', async () => {
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'first' })] },
  });
  await render(async (container) => {
    const scrollport = container.querySelector<HTMLElement>('[data-testid="timeline-scroll"]')!;
    const controls = scrollport.nextElementSibling!;
    const latest = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="timeline-jump-latest"]');
    expect(controls?.classList.contains('timeline-jump')).toBe(true);
    expect(latest()).toBeNull();

    let top = 600;
    Object.defineProperties(scrollport, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1000 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 600);
        },
      },
    });
    await act(async () => {
      scrollport.scrollTop = 100;
      scrollport.dispatchEvent(new Event('scroll'));
    });

    const button = latest()!;
    expect(button.parentElement).toBe(controls);
    expect(button.tabIndex).toBe(0);
    expect(scrollport.scrollTop).toBe(100);

    await act(async () => button.click());
    expect(scrollport.scrollTop).toBe(600);
    expect(scrollport.nextElementSibling).toBe(controls);
    expect(latest()).toBeNull();
  });
});

it('places fixed API and CLI failure guidance on the matching historical Turns', async () => {
  useAppStore.setState({
    messagesByTask: {
      'task-1': [
        message({ id: 'a', turnId: 'api' }),
        message({ id: 'ap', turnId: 'api', author: 'assistant', content: '途中の回答' }),
        message({ id: 'b', turnId: 'cli' }),
        message({ id: 'c', turnId: 'old' }),
      ],
    },
    turnFailuresByTask: { 'task-1': { api: 'api_credentials', cli: 'cli_missing' } },
  });
  const openSettings = vi.fn();
  window.addEventListener(OPEN_PROVIDER_SETTINGS_EVENT, openSettings, { once: true });
  let html: string;
  try {
    html = await render((container) => {
      const action = container.querySelector<HTMLButtonElement>(
        '[data-testid="turn-failure-marker"] button',
      );
      expect(action).not.toBeNull();
      action?.click();
    });
    expect(openSettings).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener(OPEN_PROVIDER_SETTINGS_EVENT, openSettings);
  }
  expect(html.match(/data-testid="turn-failure-marker"/gu)).toHaveLength(2);
  expect(html.indexOf('途中の回答')).toBeLessThan(html.indexOf('APIキーを確認できませんでした'));
  expect(html.match(/接続設定を開く/gu)).toHaveLength(1);
  expect(html).toContain('CLIをインストールして');
});

it('loads the diagnostic for each failed CLI turn only when its details are opened', async () => {
  const getFailureDiagnostic = vi.fn(async ({ turnId }: { turnId: string }) =>
    turnId === 'first' ? JSON.stringify({ providerCode: 'request_timeout' }) : null,
  );
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: {
      'task-1': [message({ id: 'a', turnId: 'first' }), message({ id: 'b', turnId: 'retry' })],
    },
    turnFailuresByTask: { 'task-1': { first: 'cli_failed', retry: 'cli_failed' } },
  });
  await render(async (container) => {
    const details = container.querySelectorAll('details.turn-failure-diagnostic');
    expect(details).toHaveLength(2);
    expect(getFailureDiagnostic).not.toHaveBeenCalled();
    for (const [index, item] of Array.from(details).entries()) {
      await act(async () => {
        item.setAttribute('open', '');
        await vi.waitFor(() => expect(getFailureDiagnostic).toHaveBeenCalledTimes(index + 1));
      });
    }
    expect(getFailureDiagnostic.mock.calls).toEqual([
      [{ taskId: 'task-1', turnId: 'first' }],
      [{ taskId: 'task-1', turnId: 'retry' }],
    ]);
    expect(details[0]!.textContent).toContain('CLIが制限時間内に応答しませんでした');
    expect(details[1]!.textContent).toContain('この実行には保存された失敗診断がありません');
  });
});

describe('Timeline history (issue #842)', () => {
  it('shows the tools-disabled resend notice only for the affected request', async () => {
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1', turnId: 'turn-1', content: '先の依頼' }),
          message({ id: 'u2', turnId: 'turn-2', content: '再送した依頼' }),
          message({ id: 'a2', turnId: 'turn-2', author: 'assistant', content: '回答' }),
        ],
      },
      toolsDisabledTurnIdsByTask: { 'task-1': ['turn-2'] },
    });
    const html = await render();
    const notices = html.match(/ツールなしで再送しました/gu) ?? [];
    expect(notices).toHaveLength(1);
    expect(html.indexOf('ツールなしで再送しました')).toBeGreaterThan(html.indexOf('再送した依頼'));
  });
  it('marks a Turn a restart interrupted under its partial reply, and leaves finished Turns alone', async () => {
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1', turnId: 'turn-1', content: '最初の依頼' }),
          message({ id: 'a1', turnId: 'turn-1', author: 'assistant', content: '完了した回答' }),
          message({ id: 'u2', turnId: 'turn-2', content: '次の依頼' }),
          message({
            id: 'a2',
            turnId: 'turn-2',
            author: 'assistant',
            content: '…完了まで待機します。',
          }),
          message({ id: 'u3', turnId: 'turn-3', content: '書く前に止まった依頼' }),
        ],
      },
      interruptedTurnIdsByTask: { 'task-1': ['turn-2', 'turn-3'] },
    });
    const html = await render();
    const markers = html.match(/data-testid="turn-interrupted-marker"/gu) ?? [];
    expect(markers).toHaveLength(2);
    expect(html).toContain('role="note"');
    // The reply of turn-2 carries the marker right after it; turn-1 has none.
    const partial = html.indexOf('…完了まで待機します。');
    const replyMarker = html.indexOf('この回答は完了していません。');
    expect(partial).toBeGreaterThan(-1);
    expect(replyMarker).toBeGreaterThan(partial);
    expect(html.indexOf('完了した回答')).toBeLessThan(html.indexOf('turn-interrupted-marker'));
    // turn-3 wrote nothing, so the marker sits under the request.
    expect(html.indexOf('回答の前に止まりました。')).toBeGreaterThan(
      html.indexOf('書く前に止まった依頼'),
    );
  });

  it('marks a steered Turn once, under its last request or its last reply', async () => {
    // steerTurn adds a further user message with the same Turn id.
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1', turnId: 'turn-1', content: '最初の依頼' }),
          message({ id: 'u1b', turnId: 'turn-1', content: '途中での修正指示' }),
          message({ id: 'u2', turnId: 'turn-2', content: '次の依頼' }),
          message({ id: 'u2b', turnId: 'turn-2', content: '次の修正指示' }),
          message({ id: 'a2', turnId: 'turn-2', author: 'assistant', content: '途中の回答' }),
        ],
      },
      interruptedTurnIdsByTask: { 'task-1': ['turn-1', 'turn-2'] },
    });
    const html = await render();
    expect(html.match(/data-testid="turn-interrupted-marker"/gu) ?? []).toHaveLength(2);
    expect(html.match(/回答の前に止まりました。/gu) ?? []).toHaveLength(1);
    expect(html.indexOf('回答の前に止まりました。')).toBeGreaterThan(
      html.indexOf('途中での修正指示'),
    );
    expect(html.indexOf('回答の前に止まりました。')).toBeLessThan(html.indexOf('次の依頼'));
    expect(html.match(/この回答は完了していません。/gu) ?? []).toHaveLength(1);
    expect(html.indexOf('この回答は完了していません。')).toBeGreaterThan(
      html.indexOf('途中の回答'),
    );
  });

  it('drops the old stop reason once the step was resumed and waits to be admitted', async () => {
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1' }),
          message({ id: 'a1', author: 'assistant', content: '回答' }),
        ],
      },
      turnDiffByTask: {
        'task-1': {
          turnId: 'turn-1',
          entries: [
            {
              ordinal: 1,
              kind: 'update',
              path: 'src/client.ts',
              destination: null,
              preHash: null,
              postHash: null,
              provenance: 'agent_edit',
              status: 'applied',
              actualHash: null,
            },
          ],
        },
      },
      teamByTask: {
        'task-1': {
          workers: [{ id: 'w1', role: 'implementer', state: 'waiting' }],
          executions: [
            {
              id: 'e1',
              assigneeAgentId: 'w1',
              state: 'waiting_resume',
              terminalReason: 'worker_reported_failure',
              updatedAt: '2026-10-18T00:00:01.000Z',
            },
          ],
          activities: [],
          missions: [
            {
              id: 'm1',
              state: 'running',
              steps: [
                { executionId: 'e1', state: 'waiting_resume', graph: { stepResumePending: true } },
              ],
            },
          ],
        } as unknown as TeamDetail,
      },
    });
    const html = await render();
    expect(html).toContain('<span>implementer</span><span>再開済み</span>');
    expect(html).not.toContain('Workerが失敗を報告');
  });

  it('renders no marker when nothing was interrupted', async () => {
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1' }),
          message({ id: 'a1', author: 'assistant', content: '回答' }),
        ],
      },
    });
    expect(await render()).not.toContain('turn-interrupted-marker');
  });

  it('says why a Worker whose step failed waits for a resume, instead of 待機中', async () => {
    const diff: TurnDiff = {
      turnId: 'turn-1',
      entries: [
        {
          ordinal: 1,
          kind: 'update',
          path: 'src/client.ts',
          destination: null,
          preHash: null,
          postHash: null,
          provenance: 'agent_edit',
          status: 'applied',
          actualHash: null,
        },
      ],
    };
    useAppStore.setState({
      messagesByTask: {
        'task-1': [
          message({ id: 'u1' }),
          message({ id: 'a1', author: 'assistant', content: '回答' }),
        ],
      },
      turnDiffByTask: { 'task-1': diff },
      teamByTask: {
        'task-1': {
          workers: [
            { id: 'w1', role: 'implementer', state: 'waiting' },
            { id: 'w2', role: 'reviewer', state: 'waiting' },
            { id: 'w3', role: 'writer', state: 'done' },
          ],
          executions: [
            {
              id: 'e1',
              assigneeAgentId: 'w1',
              state: 'waiting_resume',
              terminalReason: 'worker_reported_failure',
              updatedAt: '2026-10-18T00:00:01.000Z',
            },
            // A failed execution is terminal history: a Worker that has done other work since keeps
            // the label of its own state, not an old 「失敗」.
            {
              id: 'e3',
              assigneeAgentId: 'w3',
              state: 'failed',
              terminalReason: 'worker_reported_failure',
              updatedAt: '2026-10-18T00:00:00.500Z',
            },
          ],
          activities: [],
          missions: [],
        } as unknown as TeamDetail,
      },
    });
    const html = await render();
    expect(html).toContain('Team内訳');
    expect(html).toContain('再開待ち: Workerが失敗を報告');
    // A Worker that is merely idle keeps its existing wording.
    expect(html).toContain('<span>reviewer</span><span>待機中</span>');
    expect(html).toContain('<span>writer</span><span>完了</span>');
    expect(html).not.toContain('<span>writer</span><span>失敗');
  });
});

it('keeps a stop notice committed while the selected Task snapshot is pending', async () => {
  const notice = 'GitHubから結果を確認できませんでした。再送する前に送信先を確認してください。';
  let finishSnapshot!: (snapshot: TurnSnapshot) => void;
  const pendingSnapshot = new Promise<TurnSnapshot>((resolve) => {
    finishSnapshot = resolve;
  });
  let storedMessages = [message({ id: 'request' })];
  const readMessages = vi.fn(async () => storedMessages);
  const subscribe = vi.fn(() => () => undefined);
  vi.stubGlobal('sprintCoder', {
    tasks: { messages: readMessages },
    turns: { snapshot: () => pendingSnapshot, subscribe },
  });

  const selection = useAppStore.getState().selectTask('task-1');
  const readsBeforeStop = readMessages.mock.calls.length;
  storedMessages = [
    ...storedMessages,
    message({ id: 'notice', author: 'assistant', content: notice }),
  ];
  finishSnapshot({
    lastSeq: 2,
    activeTurn: null,
    queued: [],
    contextUsage: { usedTokens: 0, hardCapTokens: 100, projectTokens: 0, fragments: [] },
    pendingApprovals: [],
    activatedSkills: [],
    latestTurnDiff: null,
    interruptedTurnIds: [],
    canceledTurnIds: [],
    autoDecisions: [],
    autoDecisionCounts: [],
  });
  await selection;

  const html = await render();
  expect(html.split(notice)).toHaveLength(2);
  expect(readsBeforeStop).toBe(0);
  expect(readMessages).toHaveBeenCalledOnce();
  expect(subscribe).toHaveBeenCalledWith('task-1', expect.any(Function), { afterSeq: 2 });
});

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  it.each(['live', 'during-open', 'replayed'] as const)(
    'shows one persisted GitHub stop notice through Timeline (%s)',
    async (timing) => {
      const { SqlitePersistenceClient } = await import('../../../main/persistence');
      const folder = mkdtempSync(join(tmpdir(), 'sc-stop-notice-renderer-'));
      const database = join(folder, 'sprint-coder.sqlite3');
      let persistence = new SqlitePersistenceClient(database);
      try {
        const target = persistence.createTask('GitHub Stop fixture');
        const other = persistence.createTask('Other fixture');
        const started = persistence.startTurn(target.id, 'Synthetic request');
        const notice =
          'GitHubから結果を確認できませんでした。二重投稿を避けるため、再送する前にリポジトリのIssue一覧を確認してください。';
        let deliver = (_event: TurnEvent): void => undefined;
        let stopped = false;
        let replayed = false;
        function stop() {
          stopped = true;
          const { event } = persistence.cancelTurnAndFinishGoal(target.id, started.turnId, notice);
          if (!event) throw new Error('Missing synthetic completion');
          return event;
        }
        vi.stubGlobal('sprintCoder', {
          tasks: {
            messages: async (taskId: string) => {
              if (taskId === target.id && !stopped && timing === 'replayed') stop();
              return persistence.listMessages(taskId);
            },
          },
          turns: {
            snapshot: async (taskId: string) => {
              if (taskId === target.id && !stopped && timing === 'during-open') stop();
              return persistence.snapshot(taskId);
            },
            subscribe: (
              taskId: string,
              handler: (event: TurnEvent) => void,
              options?: { afterSeq: number },
            ) => {
              deliver = handler;
              for (const event of persistence.listEventsAfter(taskId, options?.afterSeq ?? 0)) {
                if (event.type === 'turn.completed' && event.state === 'canceled') replayed = true;
                handler(event);
              }
              return () => undefined;
            },
          },
        });
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        const container = document.createElement('div');
        const root = createRoot(container);
        try {
          await act(async () => {
            await useAppStore.getState().selectTask(target.id);
            root.render(<Timeline taskId={target.id} />);
          });
          if (timing === 'live') await act(async () => deliver(stop()));
          expect(replayed).toBe(timing === 'replayed');
          const verify = () => {
            expect(container.textContent?.split(notice)).toHaveLength(2);
            expect(container.querySelector('[data-testid="approval-canceled-row"]')).toBeNull();
          };
          verify();
          expect(
            container.querySelectorAll('[data-testid="run-card"][data-run-status="canceled"]'),
          ).toHaveLength(timing === 'during-open' ? 0 : 1);
          persistence.close();
          persistence = new SqlitePersistenceClient(database);
          await act(async () => {
            await useAppStore.getState().selectTask(other.id);
            await useAppStore.getState().selectTask(target.id);
          });
          verify();
          expect(container.querySelector('[data-testid="run-card"]')).toBeNull();
        } finally {
          await act(async () => root.unmount());
        }
      } finally {
        persistence.close();
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

function commandCard(id: string) {
  return {
    command: {
      id,
      taskId: 'task-1',
      turnId: 'turn-1',
      callId: id,
      specDigest: 'a'.repeat(64),
      executable: id,
      argv: [],
      cwd: '/',
      envDelta: {},
      purpose: id,
      risk: 'low' as const,
      state: 'canceled' as const,
      pid: null,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt: '2026-10-18T00:00:00.000Z',
      startedAt: null,
      finishedAt: null,
    },
    tail: { lines: [], lastOutputSeq: 0 },
  };
}

it('renders each legacy command once even after steering the same Turn', async () => {
  useAppStore.setState({
    messagesByTask: {
      'task-1': [
        message({ id: 'u' }),
        message({ id: 'v', content: '追加' }),
        message({ id: 'a', author: 'assistant', content: '旧本文' }),
      ],
    },
    commandsByTask: { 'task-1': [commandCard('one'), commandCard('two')] },
  });
  await render((container) => {
    expect(container.querySelectorAll('[data-testid="command-card"]')).toHaveLength(2);
    expect(container.textContent).toMatch(/追加.*旧本文/s);
  });
});

function visible(container: HTMLElement) {
  return Array.from(container.querySelectorAll('.msg-assistant,.command-card__purpose'), (node) =>
    node.textContent?.trim(),
  );
}

it.each(['', '- '])(
  'keeps explanations, starts and repeated answer ordered through cancellation and reselect (prefix %j)',
  async (prefix) => {
    const taskId = 'task-1',
      turnId = 'turn-1',
      messageId = 'a';
    const userMessage = message({ id: 'u' });
    const one = commandCard('one'),
      two = commandCard('two');
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    const delta = (seq: number, value: string) =>
      send({ type: 'message.delta', seq, taskId, turnId, messageId, delta: value });
    send({ type: 'turn.accepted', seq: 1, taskId, turnId, userMessage });
    delta(2, prefix + '説明');
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq: 3,
      command: { ...one.command, state: 'running' },
    });
    const extra = message({ id: 'u2', content: '追加' });
    useAppStore.setState({ messagesByTask: { [taskId]: [userMessage, extra] } });
    await render((container) => {
      expect(visible(container)).toEqual(['説明', 'one']);
    });
    delta(4, '\n\n' + prefix + '同文');
    await render((container) => {
      expect(visible(container)).toEqual(['説明', 'one', '同文']);
    });
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq: 5,
      command: { ...two.command, state: 'running' },
    });
    const expected = ['説明', 'one', '同文', 'two'];
    await render(async (container) => {
      expect(visible(container)).toEqual(expected);
      const before = container.querySelectorAll('.command-card')[1];
      await act(async () => {
        send({
          type: 'command.output',
          taskId,
          turnId,
          seq: 6,
          commandId: 'two',
          outputSeq: 1,
          stream: 'stdout',
          text: 'out',
          byteLength: 3,
        });
        send({ type: 'command.completed', taskId, turnId, seq: 7, command: two.command });
        send({
          type: 'command.completed',
          taskId,
          turnId,
          seq: 8,
          command: { ...one.command, state: 'exited', exitCode: 0 },
        });
      });
      expect(container.querySelectorAll('.command-card')[1]).toBe(before);
      expect(before?.classList.contains('command-card--canceled')).toBe(true);
      expect(visible(container)).toEqual(expected);
      await act(async () => delta(9, '\n\n' + prefix + '同文'));
      expect(visible(container)).toEqual([...expected, '同文']);
      const answer = message({
        id: 'a',
        author: 'assistant',
        content: prefix + '同文',
        workContent: prefix + '説明\n\n' + prefix + '同文',
      });
      await act(async () =>
        send({
          type: 'turn.completed',
          taskId,
          turnId,
          seq: 10,
          state: 'completed',
          diff: [],
          message: answer,
        }),
      );
      expect(visible(container)).toEqual([...expected, '同文']);
      await act(async () =>
        useAppStore.setState({
          turnByTask: {},
          commandsByTask: { [taskId]: [two, one] },
          messagesByTask: {
            [taskId]: [
              userMessage,
              answer,
              extra,
              message({ id: 'another', author: 'assistant', content: '別の返信' }),
            ],
          },
        }),
      );
      expect(visible(container)).toEqual([...expected, '同文', '別の返信']);
      expect(container.querySelectorAll('[data-testid="user-message"]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="team-work-transcript"]')).toBeNull();
    });
  },
);

it('does not split a Markdown fence or borrow a command from another Task', async () => {
  const first = '\u0060\u0060\u0060text\ninside';
  const content = first + ' block\n\u0060\u0060\u0060\n\n結果';
  const foreign = commandCard('foreign');
  foreign.command.taskId = 'other';
  useAppStore.setState({
    messagesByTask: {
      'task-1': [message({ id: 'u' }), message({ id: 'a', author: 'assistant', content })],
    },
    commandsByTask: { 'task-1': [foreign, commandCard('one')] },
    displayOrdersByTask: {
      'task-1': new Map([
        [
          'turn-1',
          {
            taskId: 'task-1',
            turnId: 'turn-1',
            throughSeq: 3,
            parts: [
              { kind: 'text', seq: 1, messageId: 'a', length: first.length },
              { kind: 'command', seq: 2, commandId: 'one' },
              { kind: 'text', seq: 3, messageId: 'a', length: content.length - first.length },
            ],
          },
        ],
      ]),
    },
  });
  await render((container) => {
    expect(container.querySelectorAll('pre')).toHaveLength(1);
    expect(container.querySelector('pre')?.textContent).toContain('inside block');
    expect(visible(container).slice(1)).toEqual(['one', '結果']);
  });
});
