// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatGraphInlineMarker,
  turnSnapshotSchema,
  type TurnEvent,
  type TurnSnapshot,
} from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, TeamDetail, TurnDiff } from '../../types/sprint-coder';
import { handleTurnEvent, useAppStore } from '../../store/appStore';
import { OPEN_PROVIDER_SETTINGS_EVENT } from '../../lib/settings-navigation';
import { Timeline } from './Timeline';
import { Composer } from './Composer';
import { timelineOrder } from './Timeline.order';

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
  withComposer = false,
  variant: 'main' | 'node' = 'main',
  taskId = 'task-1',
): Promise<string> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <Timeline taskId={taskId} variant={variant} />
        {withComposer && <Composer taskId={taskId} />}
      </>,
    ),
  );
  try {
    await interact?.(container);
    return container.innerHTML;
  } finally {
    await act(async () => root.unmount());
  }
}

it('places only this Turn’s shown images, once, and leaves other Markdown sources inert', async () => {
  const taskId = 'task-1';
  const turnId = 'turn-1';
  const image = (id: string, turn = turnId) => ({
    taskId,
    turnId: turn,
    id,
    caption: id,
    byteLength: 3,
    createdAt: '2026-10-18T00:00:00.000Z',
  });
  const readShown = vi.fn(async ({ imageId }: { imageId: string }) => ({
    id: imageId,
    mimeType: 'image/png',
    base64: 'AAAA',
  }));
  vi.stubGlobal('sprintCoder', { images: { readShown } });
  useAppStore.setState({
    messagesByTask: {
      [taskId]: [
        message({ id: 'question' }),
        message({
          id: 'answer',
          author: 'assistant',
          content: [
            '前 ![図](sprint-image:here) 後',
            '![再掲](sprint-image:here) ![不明](sprint-image:unknown) ![別](sprint-image:other)',
            '![外部](https://example.test/a) ![平文](http://example.test/b) ![ローカル](file:///a) ![直接](data:image/png;base64,AAAA)',
            '`![例](sprint-image:after)` 最後',
          ].join('\n\n'),
        }),
      ],
    },
    shownImagesByTask: { [taskId]: [image('other', 'turn-2'), image('after')] },
  });
  const event = { type: 'image.shown' as const, taskId, turnId, seq: 1, image: image('here') };
  for (let i = 0; i < 2; i++) handleTurnEvent(taskId, event, useAppStore.setState);
  expect(useAppStore.getState().shownImagesByTask[taskId]).toHaveLength(3);
  await render((container) => {
    expect([...container.querySelectorAll('img')].map((img) => img.alt)).toEqual([
      'AI の説明「here」',
      'AI の説明「after」',
    ]);
    expect(container.textContent).toContain('前 AI の説明「here」 後');
    expect(container.textContent).toContain('最後AI の説明「after」');
    expect(
      [...container.querySelectorAll('.md-image-plain')].map((node) => node.textContent),
    ).toEqual(['不明', '別', '外部', '平文', 'ローカル', '直接']);
    expect(container.querySelectorAll('img[src="data:image/png;base64,AAAA"]')).toHaveLength(2);
  });
  expect(readShown.mock.calls.map(([input]) => input)).toEqual([
    { taskId, imageId: 'here' },
    { taskId, imageId: 'after' },
  ]);
});

it('shows sent attachments and keeps the name and reason for missing bytes', async () => {
  const taskId = 'task-1';
  const readMessage = vi.fn(async ({ attachmentId }: { attachmentId: string }) => {
    if (attachmentId === 'old') throw new Error('missing');
    return { id: attachmentId, mimeType: 'image/webp', base64: 'AAAA' };
  });
  vi.stubGlobal('sprintCoder', { attachments: { readMessage } });
  const attachments = ['sent', 'old'].map((id) => ({
    id,
    fileName: id + '.webp',
    mimeType: 'image/webp' as const,
    byteLength: 3,
    createdAt: '2026-10-18T00:00:00.000Z',
  }));
  useAppStore.setState({
    messagesByTask: { [taskId]: [message({ id: 'question', attachments })] },
  });
  await render((container) => {
    expect(container.querySelector('.msg-user img')?.getAttribute('src')).toBe(
      'data:image/webp;base64,AAAA',
    );
    expect(container.textContent).toContain('old.webp');
    expect(container.textContent).toContain('添付画像のデータが見つからないか、壊れています。');
    expect(readMessage).toHaveBeenCalledWith({ taskId, attachmentId: 'sent' });
  });
});

it('shows saved Skill use once beside its own Turn, not in the Composer', async () => {
  const activation = (turnId: string, name: string) => ({
    turnId,
    name,
    ref: { source: 'builtin' as const, skillId: name, digest: 'a'.repeat(64) },
  });
  useAppStore.setState({
    messagesByTask: {
      'task-1': [
        message({ id: 'request-a', turnId: 'a', content: 'A request' }),
        message({ id: 'steer-a', turnId: 'a', content: 'A follow-up' }),
        message({ id: 'reply-a', turnId: 'a', author: 'assistant', content: 'A answer' }),
        message({ id: 'request-b', turnId: 'b', content: 'B request without an answer' }),
        message({ id: 'request-c', turnId: 'c', content: 'C request' }),
        message({ id: 'reply-c', turnId: 'c', author: 'assistant', content: 'C answer' }),
      ],
    },
    activatedSkillsByTask: {
      'task-1': [
        activation('a', 'Alpha'),
        activation('a', 'Alpha'),
        activation('b', 'Beta'),
        activation('c', 'Alpha'),
        activation('unknown', 'Unmatched'),
      ],
      other: [activation('a', 'Other task Skill')],
    },
  });
  await render((container) => {
    const markers = [...container.querySelectorAll('[data-testid="turn-skill-activations"]')];
    expect(markers.map((marker) => marker.textContent)).toEqual([
      '自動で読み込んだSkill：Alpha',
      '自動で読み込んだSkill：Beta',
      '自動で読み込んだSkill：Alpha',
    ]);
    expect(markers.map((marker) => marker.previousElementSibling?.textContent)).toEqual([
      'A answer',
      'B request without an answer',
      'C answer',
    ]);
    expect(container.querySelector('.composer-skill-status')?.textContent ?? '').not.toContain(
      'Alpha',
    );
    expect(container.textContent).not.toContain('Other task Skill');
    expect(container.textContent).not.toContain('Unmatched');
  }, true);
});

it('moves the Skill note from the request to the streaming and settled answer without duplication', async () => {
  const taskId = 'task-1';
  const turnId = 'turn-1';
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  send({
    type: 'turn.accepted',
    taskId,
    turnId,
    seq: 1,
    userMessage: message({ id: 'u', content: 'My request' }),
  });
  useAppStore.setState({
    activatedSkillsByTask: {
      [taskId]: [
        {
          turnId,
          name: 'Alpha',
          ref: { source: 'builtin', skillId: 'alpha', digest: 'a'.repeat(64) },
        },
      ],
    },
  });
  await render(async (container) => {
    const checkNote = (neighbor: string) => {
      const notes = container.querySelectorAll('[data-testid="turn-skill-activations"]');
      expect(notes).toHaveLength(1);
      expect(notes[0]?.previousElementSibling?.textContent).toContain(neighbor);
    };
    checkNote('My request');
    await act(async () =>
      send({
        type: 'message.delta',
        taskId,
        turnId,
        seq: 2,
        messageId: 'a',
        delta: 'Streaming answer',
      }),
    );
    checkNote('Streaming answer');
    await act(async () =>
      send({
        type: 'turn.completed',
        taskId,
        turnId,
        seq: 3,
        state: 'completed',
        diff: [],
        message: message({ id: 'a', author: 'assistant', content: 'Streaming answer' }),
      }),
    );
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('completed');
    checkNote('Streaming answer');
  });
});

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

it('shows the Team stop stage and a next action without blaming the CLI', async () => {
  const getFailureDiagnostic = vi.fn(async () =>
    JSON.stringify({
      source: 'main',
      stage: 'team_completion',
      reasonCode: 'team_workers_missing',
    }),
  );
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'a', turnId: 'first' })] },
    turnFailuresByTask: { 'task-1': { first: 'team_workers_missing' } },
  });
  await render(async (container) => {
    const details = container.querySelector('details.turn-failure-diagnostic');
    expect(details).not.toBeNull();
    await act(async () => {
      details!.setAttribute('open', '');
      await vi.waitFor(() => expect(getFailureDiagnostic).toHaveBeenCalledOnce());
    });
    expect(container.textContent).toContain('Teamの担当が作成されませんでした。');
    expect(container.textContent).toContain('割り当て');
    expect(container.textContent).not.toContain('CLIの動作');
  });
});

it('names the 担当 when checking the workspace stopped its creation', async () => {
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'a', turnId: 'first' })] },
    turnFailuresByTask: { 'task-1': { first: 'team_workspace_unavailable' } },
  });
  expect(await render()).toContain('作業フォルダーの確認で担当の作成が止まりました。');
});

it('distinguishes a recorded failure with unknown cause from a missing record', async () => {
  const getFailureDiagnostic = vi.fn(async () =>
    JSON.stringify({
      source: 'main',
      stage: 'runtime_unknown',
      reasonCode: 'runtime_failed_unknown',
    }),
  );
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'a', turnId: 'first' })] },
    turnFailuresByTask: { 'task-1': { first: 'cli_failed' } },
  });
  await render(async (container) => {
    await act(async () => {
      container.querySelector('details.turn-failure-diagnostic')!.setAttribute('open', '');
      await vi.waitFor(() => expect(getFailureDiagnostic).toHaveBeenCalledOnce());
    });
    expect(container.textContent).toContain('停止した工程と原因は不明');
    expect(container.textContent).not.toContain('保存された失敗診断がありません');
  });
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
    expect(html).not.toContain('担当が失敗を報告');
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
    expect(html).toContain('再開待ち: 担当が失敗を報告');
    // A Worker that is merely idle keeps its existing wording.
    expect(html).toContain('<span>reviewer</span><span>待機中</span>');
    expect(html).toContain('<span>writer</span><span>完了</span>');
    expect(html).not.toContain('<span>writer</span><span>失敗');
  });
});

it('reads shown images after the snapshot and de-duplicates replay on reopening a Task', async () => {
  const taskId = 'task-1';
  const image = {
    taskId,
    turnId: 'turn-1',
    id: 'saved',
    caption: '保存済み',
    byteLength: 3,
    createdAt: '2026-10-18T00:00:00.000Z',
  };
  let finish!: (snapshot: TurnSnapshot) => void;
  const pending = new Promise<TurnSnapshot>((resolve) => {
    finish = resolve;
  });
  const listShown = vi.fn(async () => [image]);
  const readShown = vi.fn(async () => ({ id: image.id, mimeType: 'image/png', base64: 'AAAA' }));
  vi.stubGlobal('sprintCoder', {
    tasks: {
      messages: async () => [
        message({ id: 'user' }),
        message({ id: 'answer', author: 'assistant', content: '![図](sprint-image:saved)' }),
      ],
    },
    images: { listShown, readShown },
    turns: { snapshot: () => pending, subscribe: () => () => undefined },
  });
  const selected = useAppStore.getState().selectTask(taskId);
  expect(listShown).not.toHaveBeenCalled();
  finish(
    turnSnapshotSchema.parse({
      lastSeq: 2,
      activeTurn: null,
      queued: [],
      contextUsage: { usedTokens: 0, hardCapTokens: 100, projectTokens: 0, fragments: [] },
    }),
  );
  await selected;
  expect(listShown).toHaveBeenCalledWith(taskId);
  expect(useAppStore.getState().shownImagesByTask[taskId]).toEqual([image]);
  handleTurnEvent(
    taskId,
    { type: 'image.shown', taskId, turnId: image.turnId, seq: 3, image },
    useAppStore.setState,
  );
  await render((container) => {
    expect(container.querySelectorAll('.shown-image img')).toHaveLength(1);
  });
  expect(readShown).toHaveBeenCalledOnce();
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

function orderedReply(first: string, second: string, last: string, split = false) {
  const taskId = 'task-1',
    turnId = 'turn-1';
  const part = (seq: number, content: string) => ({
    kind: 'text' as const,
    messageId: 'a',
    seq,
    length: content.length,
  });
  const answer = message({
    id: 'a',
    author: 'assistant',
    ...(split
      ? { workContent: first + second, content: last }
      : { content: first + second + last }),
  });
  useAppStore.setState({
    selectedTaskId: taskId,
    draftByTask: { [taskId]: '' },
    messagesByTask: { [taskId]: [message({ id: 'u' }), answer] },
    terminalTurnsByTask: { [taskId]: new Map([[turnId, answer]]) },
    commandsByTask: { [taskId]: [commandCard('one'), commandCard('two')] },
    displayOrdersByTask: {
      [taskId]: new Map([
        [
          turnId,
          {
            taskId,
            turnId,
            throughSeq: 5,
            parts: [
              part(1, first),
              { kind: 'command', commandId: 'one', seq: 2 },
              part(3, second),
              { kind: 'command', commandId: 'two', seq: 4 },
              part(5, last),
            ],
          },
        ],
      ]),
    },
  });
}

it.each([true, false])(
  'orders two commands between repeated footnotes (middle %s)',
  async (middle) => {
    const taskId = 'task-1',
      turnId = 'turn-1';
    const first = '説明A[^1]\n\n',
      second = middle ? '説明B[^1]\n\n' : '説明B\n\n';
    const last = (middle ? '結果' : '結果[^1]') + '\n\n[^1]: 補足本文';
    const user = message({ id: 'u' });
    const answer = message({ id: 'a', author: 'assistant', content: first + second + last });
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    const delta = (seq: number, value: string) =>
      send({ type: 'message.delta', taskId, turnId, seq, messageId: 'a', delta: value });
    const cards = [commandCard('one').command, commandCard('two').command];
    send({ type: 'turn.accepted', seq: 1, taskId, turnId, userMessage: user });
    delta(2, first);
    send({
      type: 'command.started',
      seq: 3,
      taskId,
      turnId,
      command: { ...cards[0]!, state: 'running' },
    });
    delta(4, second);
    send({
      type: 'command.started',
      seq: 5,
      taskId,
      turnId,
      command: { ...cards[1]!, state: 'running' },
    });
    delta(6, last);
    const check = (root: HTMLElement) => {
      expect(visible(root)).toEqual([
        expect.stringContaining('説明A'),
        'one',
        expect.stringContaining('説明B'),
        'two',
        expect.stringContaining('結果'),
      ]);
      // GFM also uses sup for the second back-reference in the generated footer.
      const refs = Array.from(root.querySelectorAll('.md-body > p sup'));
      expect(refs.map((ref) => ref.textContent)).toEqual(['1', '1']);
      expect(refs.map((ref) => ref.parentElement?.textContent)).toEqual([
        '説明A1',
        middle ? '説明B1' : '結果1',
      ]);
      expect(root.querySelectorAll('[data-footnotes]')).toHaveLength(1);
      expect(root.textContent?.split('補足本文')).toHaveLength(2);
    };
    await render(async (root) => {
      check(root);
      await act(async () => {
        send({ type: 'command.completed', seq: 7, taskId, turnId, command: cards[0]! });
        send({ type: 'command.completed', seq: 8, taskId, turnId, command: cards[1]! });
        send({
          type: 'turn.completed',
          seq: 9,
          taskId,
          turnId,
          state: 'completed',
          diff: [],
          message: answer,
        });
      });
      check(root);
    });
    const order = useAppStore.getState().displayOrdersByTask[taskId]!.get(turnId)!;
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async (id: string) => (id === taskId ? [user, answer] : []) },
      commands: {
        list: async (id: string) => (id === taskId ? cards : []),
        outputTail: async () => ({ items: [] }),
      },
      turns: {
        snapshot: async (id: string) => ({
          lastSeq: 9,
          activeTurn: null,
          queued: [],
          displayOrders: id === taskId ? [order] : [],
          knownTurnIds: id === taskId ? [turnId] : [],
        }),
        subscribe: () => () => undefined,
      },
    });
    await useAppStore.getState().selectTask('other');
    await useAppStore.getState().selectTask(taskId);
    await render(check);
    useAppStore.setState(initial, true);
    await useAppStore.getState().selectTask(taskId);
    await render(check);
  },
);

const draftSource =
  'https://github.com/team/repo に Issue を起票して\n\nタイトル: 配色ボタン\n\n本文: [参照][guide]';

const fence = '\u0060\u0060\u0060';
it('keeps the command-only row mounted if the turn ends without text', async () => {
  const taskId = 'task-1',
    turnId = 'turn-1';
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
  send({
    type: 'command.started',
    taskId,
    turnId,
    seq: 2,
    command: { ...commandCard('one').command, state: 'running' },
  });
  await render(async (root) => {
    const original = root.querySelector('.command-card');
    expect(original).not.toBeNull();
    await act(async () =>
      send({ type: 'turn.completed', taskId, turnId, seq: 3, state: 'canceled', diff: [] }),
    );
    expect(root.querySelectorAll('.command-card')).toHaveLength(1);
    expect(root.querySelector('.command-card')).toBe(original);
  });
});

function draftRow(kind: string, content = draftSource) {
  orderedReply('説明A\n\n', '説明B\n\n', content, kind === 'split');
  if (kind !== 'normal' && kind !== 'legacy') return;
  const answer = message({ id: 'a', author: 'assistant', content });
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'u' }), answer] },
    terminalTurnsByTask: { 'task-1': new Map([['turn-1', answer]]) },
    displayOrdersByTask: {},
    ...(kind === 'normal' && { commandsByTask: {} }),
  });
}

describe.each(['normal', 'legacy', 'ordered', 'split'])('bound draft %s', (kind) => {
  it.each([
    'team/__private__',
    '\nteam/__private__',
    '  \n \t\nteam/__private__',
    'team/_x_',
    'a-b/.github',
    'A9/R-1.2_x',
    'team/a__b',
    'team/__x__.y_',
    'team/project.',
    'team/-_-',
    'https://github.com/team/__private__/',
    '[https://github.com/team/__private__](https://github.com/team/__private__)',
    'a'.repeat(39) + '/' + 'b'.repeat(100),
  ])('shows the parsed repository %s alongside the original actions', async (target) => {
    const repo = target
      .trimStart()
      .replace(/^\[?https:\/\/github.com\//, '')
      .split(']')[0]!
      .replace(/\/$/, '');
    const value =
      draftSource.replace('https://github.com/team/repo', target) + ' 参照[^1]\n\n[^1]: 補足';
    draftRow(kind, value);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      const wrap = root.querySelector('.md-pre-wrap')!;
      expect(wrap.textContent).toContain(repo);
      expect(wrap.textContent).not.toContain('team/private');
      expect(root.querySelectorAll('[data-footnotes] li')).toHaveLength(1);
      await act(async () => wrap.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
      await act(async () => transfer(root)!.click());
      expect(root.querySelector('textarea')?.value).toBe(value);
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-pre-wrap')).toBeNull();
      const displayed = Array.from(
        root.querySelectorAll('.msg-assistant'),
        (row) => row.textContent,
      ).join('');
      expect(displayed).toContain(repo);
      expect(displayed).not.toContain('team/private');
      expect(root.querySelectorAll('[data-footnotes] li')).toHaveLength(1);
    }, true);
  });

  it.each(['', '\n\n[internal]: https://example.org/private'])(
    'shows the complete actionable body with suffix %s',
    async (suffix) => {
      const raw = draftSource.replace('[参照][guide]', '確認') + suffix;
      draftRow(kind, raw);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      await render(async (root) => {
        const wrap = root.querySelector('.md-pre-wrap')!;
        expect(wrap.textContent).toContain('team/repo');
        expect(wrap.textContent).toContain('配色ボタン');
        expect(wrap.textContent).toContain('確認');
        expect.soft(wrap.textContent).toContain('確認' + suffix);
        await act(async () => wrap.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
        expect(writeText).toHaveBeenCalledExactlyOnceWith(raw);
        await act(async () => transfer(root)!.click());
        expect(root.querySelector('textarea')?.value).toBe(raw);
      }, true);
    },
  );

  it('shows the unused definition before either draft action', async () => {
    const raw = draftSource + '\n\n[internal]: https://example.org/private';
    draftRow(kind, raw);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      expect(root.querySelector('pre code')?.textContent).toBe(raw);
      expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
      expect(root.textContent?.split('個別の承認')).toHaveLength(2);
      await toggleDraft(root, 'プレビューを表示');
      expect(root.textContent).not.toContain('個別の承認');
      expect(root.textContent).not.toContain('[internal]');
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-copy-btn')).toBeNull();
      await toggleDraft(root, '起票案の原文を表示');
      expect(root.textContent?.split('個別の承認')).toHaveLength(2);
      expect(writeText).not.toHaveBeenCalled();
      expect(root.querySelector('textarea')?.value).toBe('');
      await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
      await act(async () => transfer(root)!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(raw);
      expect(root.querySelector('textarea')?.value).toBe(raw);
    }, true);
  });

  it('keeps both proposals visible without a combined action', async () => {
    draftRow(kind, draftSource + '\n' + draftSource);
    await render((root) => {
      expect(root.textContent?.split('配色ボタン')).toHaveLength(3);
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-copy-btn')).toBeNull();
    });
  });

  it.each(['switch', 'typed', 'unread', 'lost', 'generation', 'answer'])(
    'invalidates both actions before render: %s',
    async (change) => {
      draftRow(kind);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      await render(async (root) => {
        const copy = root.querySelector<HTMLButtonElement>('.md-copy-btn')!;
        const apply = transfer(root)!;
        expect(copy).toBeTruthy();
        expect(apply).toBeTruthy();
        const state = useAppStore.getState();
        await act(async () => {
          if (change === 'typed') useAppStore.setState({ draftByTask: { 'task-1': '既入力' } });
          if (change === 'unread') useAppStore.setState({ draftByTask: {} });
          if (change === 'switch') useAppStore.setState({ selectedTaskId: 'other' });
          if (change === 'lost') useAppStore.setState({ terminalTurnsByTask: {} });
          if (change === 'generation')
            useAppStore.setState({
              terminalTurnsByTask: { 'task-1': new Map(state.terminalTurnsByTask['task-1']) },
            });
          if (change === 'answer') useAppStore.setState({ messagesByTask: { 'task-1': [] } });
          copy.click();
          apply.click();
        });
        expect(writeText).not.toHaveBeenCalled();
        const draft = useAppStore.getState().draftByTask['task-1'];
        if (change === 'unread') expect(draft).toBeUndefined();
        else expect(draft).toBe(change === 'typed' ? '既入力' : '');
        expect(root.textContent).not.toContain('コピーしました');
      }, true);
    },
  );

  it('keeps title examples in the body and copies source rather than displayed text', async () => {
    const value = draftSource + '\nタイトル: 本文の例\n\\[^escape]';
    draftRow(kind, value);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      const copy = root.querySelector<HTMLButtonElement>('.md-copy-btn')!;
      expect(transfer(root)).toBeDefined();
      await act(async () => copy.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
      expect(copy.textContent).toBe('コピーしました');
      await act(async () => transfer(root)!.click());
      expect(root.querySelector('textarea')?.value).toBe(value);
    }, true);
  });
});

it.each([true, false])('bound draft resolves its own note once (shared %s)', async (shared) => {
  const value = draftSource + ' 参照[^1]\n\n[^1]: 固有補足';
  orderedReply(shared ? '説明A[^1]\n\n' : '説明A\n\n', '説明B\n\n', value, shared);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    await toggleDraft(root, 'プレビューを表示');
    const refs = Array.from(root.querySelectorAll('.md-body > p sup'));
    const tail = '本文: [参照][guide] 参照1';
    expect(refs.map((n) => n.parentElement?.textContent)).toEqual(
      shared ? ['説明A1', tail] : [tail],
    );
    expect(refs.map((n) => n.textContent)).toEqual(shared ? ['1', '1'] : ['1']);
    expect(root.querySelectorAll('[data-footnotes] li')).toHaveLength(1);
    expect(root.textContent?.split('固有補足')).toHaveLength(2);
    expect(transfer(root)).toBeUndefined();
    await toggleDraft(root, '起票案の原文を表示');
    expect(root.querySelector('pre code')?.textContent).toBe(value);
    await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
    await act(async () => transfer(root)!.click());
    expect(root.querySelector('textarea')?.value).toBe(value);
  }, true);
});

it.each(['reject', 'missing', 'late'])('bound draft never confirms a %s copy', async (mode) => {
  draftRow('legacy');
  let finish = () => {};
  const writeText = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        if (mode === 'reject') reject(new Error('denied'));
        finish = resolve;
      }),
  );
  vi.stubGlobal('navigator', mode === 'missing' ? {} : { clipboard: { writeText } });
  await render(async (root) => {
    const copy = root.querySelector<HTMLButtonElement>('.md-copy-btn')!;
    await act(async () => copy.click());
    if (mode === 'late')
      await act(async () => {
        useAppStore.setState({ selectedTaskId: 'other' });
        finish();
      });
    expect(root.textContent).not.toContain('コピーしました');
    expect(root.textContent).toContain('配色ボタン');
    expect(useAppStore.getState().draftByTask['task-1']).toBe('');
  });
});

it('rejects both actions if the visible source has changed', async () => {
  draftRow('normal');
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    root.querySelector('pre code')!.textContent = '表示だけ変更';
    await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
    await act(async () => transfer(root)!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(useAppStore.getState().draftByTask['task-1']).toBe('');
  });
});

it('keeps both ordinary code blocks without choosing one mixed fence', async () => {
  draftRow('normal', '~~~text\n例\n~~~\n\n' + fencedDraft);
  await render((root) => {
    expect(transfer(root)).toBeUndefined();
    expect(root.querySelectorAll('pre')).toHaveLength(2);
    expect(root.querySelectorAll('.md-copy-btn')).toHaveLength(2);
  });
});

it('keeps the document footer when the final draft is displayed verbatim', async () => {
  orderedReply('説明A[^1]\n\n', '説明B[^1]\n\n[^1]: 補足本文\n\n', draftSource);
  await render((root) => {
    expect(root.querySelector('pre')?.textContent).toBe(draftSource);
    expect(root.querySelector('[data-footnotes]')?.textContent).toContain('補足本文');
  });
});

it('withholds the action while the projected tail is streaming', async () => {
  const taskId = 'task-1',
    turnId = 'turn-1';
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
  send({
    type: 'command.started',
    taskId,
    turnId,
    seq: 2,
    command: { ...commandCard('one').command, state: 'running' },
  });
  send({ type: 'message.delta', taskId, turnId, seq: 3, messageId: 'a', delta: draftSource });
  await render((root) => {
    expect(root.querySelector('.msg-assistant')?.textContent).toContain('配色ボタン');
    expect(transfer(root)).toBeUndefined();
  });
});
it.each(['', '通知', '通知\n\n[送信先](https://example.org)'])(
  'keeps the same card after cancellation (%s)',
  async (notice) => {
    const taskId = 'task-1',
      turnId = 'turn-1';
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    useAppStore.setState({ selectedTaskId: taskId });
    send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
    send({ type: 'message.delta', taskId, turnId, seq: 2, messageId: 'a', delta: '説明通知' });
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq: 3,
      command: { ...commandCard('one').command, state: 'running' },
    });
    send({
      type: 'command.completed',
      taskId,
      turnId,
      seq: 4,
      command: { ...commandCard('one').command, state: 'exited', exitCode: 0 },
    });
    await render(async (root) => {
      const card = root.querySelector('.command-card')!;
      expect(card).toBeTruthy();
      await act(async () =>
        card.querySelector<HTMLButtonElement>('footer button:last-child')!.click(),
      );
      const log = card.querySelector<HTMLElement>('[role=log]')!;
      log.scrollTop = 12;
      await act(async () => {
        send({
          type: 'turn.completed',
          taskId,
          turnId,
          seq: 5,
          state: 'canceled',
          diff: [],
          message: message({
            id: 'a',
            author: 'assistant',
            content: '説明通知' + (notice ? '\n\n' + notice : ''),
          }),
        });
      });
      expect(root.querySelectorAll('.command-card')).toHaveLength(1);
      const current = root.querySelector('.command-card')!;
      expect.soft(current === card).toBe(true);
      expect.soft(current.querySelector('[role=log]') === log).toBe(true);
      expect.soft(current.querySelector<HTMLElement>('[role=log]')?.scrollTop).toBe(12);
      const rows = Array.from(root.querySelectorAll('.msg-assistant,.command-card'));
      expect(rows.map((row) => (row === current ? 'card' : row.textContent))).toEqual(
        notice
          ? ['説明通知', 'card', notice === '通知' ? '通知' : '通知送信先']
          : ['説明通知', 'card'],
      );
      if (notice.includes('[送信先]')) {
        expect(rows[2]?.querySelector('a')?.textContent).toBe('送信先');
      }
      expect(transfer(root)).toBeUndefined();
    });
  },
);

const fencedDraft = [fence + 'text', draftSource, fence].join('\n');
async function toggleDraft(root: HTMLElement, label: string) {
  const button = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function transfer(root: HTMLElement) {
  return Array.from(root.querySelectorAll('button')).find(
    (button) => button.textContent === '起票案を入力欄に入れる',
  );
}

function mockCanceledHistory() {
  const taskId = 'task-1';
  const turnId = 'turn-1';
  const base = {
    activeTurn: null,
    queued: [],
    contextUsage: { usedTokens: 0, hardCapTokens: 100, fragments: [] },
  };
  vi.stubGlobal('crypto', webcrypto);

  const prefix = '前置き説明\n\n~~~text\n記録\n~~~';
  const notice =
    'GitHubから結果を確認できませんでした。二重投稿を避けるため、再送する前にリポジトリのIssue一覧を確認してください。';
  const content = prefix + '\n\n' + notice;
  const card = commandCard('one').command;
  const replyRows = [message({ id: 'u' }), message({ id: 'a', author: 'assistant', content })];
  const finished = {
    ...card,
    state: 'exited',
    exitCode: 0,
    startedAt: card.createdAt,
    finishedAt: card.createdAt,
  };
  const order = {
    taskId,
    turnId,
    throughSeq: 3,
    parts: [
      { kind: 'text', seq: 2, messageId: 'a', length: prefix.length },
      { kind: 'command', seq: 3, commandId: card.id },
    ],
    conclusion: {
      kind: 'cancel',
      messageId: 'a',
      seq: 5,
      contentSha256: createHash('sha256').update(content, 'utf16le').digest('hex'),
    },
  };
  const saved = {
    ...base,
    lastSeq: 5,
    knownTurnIds: [turnId],
    displayOrders: [order],
    terminalTurns: [],
  };
  const snapshot = vi.fn(async (id: string): Promise<TurnSnapshot | null> =>
    turnSnapshotSchema.parse(id === taskId ? saved : { ...base, lastSeq: 0 }),
  );
  const messages = vi.fn(async (id: string) =>
    id === taskId ? replyRows.map((row) => ({ ...row })) : [],
  );
  const list = vi.fn(async (id: string) => (id === taskId ? [{ ...finished }] : []));
  const subscribe = vi.fn((_id: string, _listener: (event: TurnEvent) => void) => () => undefined);
  vi.stubGlobal('sprintCoder', {
    turns: { snapshot, subscribe },
    tasks: { messages, getDraft: async () => '' },
    commands: {
      list,
      outputTail: async () => ({ items: [] }),
      outputPage: async () => ({
        items: [{ seq: 1, stream: 'stdout', text: '出力\n'.repeat(40) }],
        nextAfterSeq: 1,
        eof: true,
      }),
    },
  });
  return { base, saved, order, notice, replyRows, snapshot, messages, list, subscribe };
}

function canceledRows(root: HTMLElement) {
  return Array.from(
    root.querySelectorAll('.msg-assistant p, .msg-assistant pre, .command-card__purpose'),
    (node) => node.textContent,
  );
}

it('keeps an expanded cancellation card in place across a sequence gap', async () => {
  const { saved, order, notice, snapshot, subscribe } = mockCanceledHistory();
  const { taskId } = order;
  await useAppStore.getState().selectTask(taskId);
  let finishSnapshot!: (value: TurnSnapshot) => void;
  snapshot.mockReturnValueOnce(
    new Promise((resolve) => {
      finishSnapshot = resolve;
    }),
  );
  await render(async (root) => {
    const card = root.querySelector('.command-card')!;
    await act(async () =>
      card.querySelector<HTMLButtonElement>('footer button:last-child')!.click(),
    );
    const expanded = () => root.querySelector<HTMLElement>('.command-card__expanded [role=log]');
    const log = expanded()!;
    expect(log.textContent).toContain('出力');
    log.scrollTop = 12;
    const check = () => {
      expect(canceledRows(root)).toEqual(['前置き説明', '記録\n', 'one', notice]);
      expect(root.querySelector('.command-card')).toBe(card);
      expect(expanded()).toBe(log);
      expect(log.scrollTop).toBe(12);
      expect(transfer(root)).toBeUndefined();
    };
    check();
    const listener = subscribe.mock.calls[0]![1];
    await act(async () => listener({ type: 'queue.changed', taskId, seq: 7, queued: [] }));
    expect(useAppStore.getState().loadingMessages).toBe(true);
    check();
    await act(async () => {
      finishSnapshot(turnSnapshotSchema.parse({ ...saved, lastSeq: 7 }));
      await vi.waitFor(() => expect(useAppStore.getState().lastSeqByTask[taskId]).toBe(7));
    });
    check();
  });
});

it.each(['null', 'rejected', 'changed'])(
  'falls back on an unverified same-Task cancellation (%s)',
  async (mode) => {
    const { order, notice, snapshot, messages, replyRows } = mockCanceledHistory();
    const { taskId, turnId } = order;
    const select = useAppStore.getState().selectTask;
    await select(taskId);
    expect(useAppStore.getState().displayOrdersByTask[taskId]?.get(turnId)).toEqual(order);
    if (mode === 'null') snapshot.mockResolvedValueOnce(null);
    if (mode === 'rejected') snapshot.mockRejectedValueOnce(new Error('snapshot unavailable'));
    if (mode === 'changed')
      messages.mockResolvedValueOnce(
        replyRows.map((row) => ({ ...row, content: row.content.replace('前置き', '差替え') })),
      );
    await select(taskId);
    expect(useAppStore.getState().displayOrdersByTask[taskId]?.get(turnId)).toBeUndefined();
    await render((root) => {
      const text = mode === 'changed' ? '差替え説明' : '前置き説明';
      expect(canceledRows(root)).toEqual(['one', text, '記録\n', notice]);
      expect(transfer(root)).toBeUndefined();
    });
  },
);

it('isolates rejected history reads on selection', async () => {
  const { base, order, notice, replyRows, snapshot, messages, list, subscribe } =
    mockCanceledHistory();
  const { taskId, turnId } = order;
  const select = useAppStore.getState().selectTask;
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });

  // Only the second snapshot of A fails. Both list reads still return fresh, identical rows.
  async function readCanceled(reject: boolean) {
    if (reject) snapshot.mockRejectedValueOnce(new Error('snapshot unavailable'));
    const selection = select(taskId);
    const pending = useAppStore.getState();
    await selection;
    if (reject) {
      expect.soft(pending.loadingMessages).toBe(true);
      expect.soft(pending.messagesByTask[taskId]).toEqual(replyRows);
      expect.soft(pending.lastSeqByTask[taskId]).toBe(5);
      expect.soft(pending.displayOrdersByTask[taskId]?.get(turnId)?.conclusion).toBeUndefined();
    }
    const state = useAppStore.getState();
    expect(state.messagesByTask[taskId]).toEqual(replyRows);
    expect(state.commandsByTask[taskId]?.map((row) => row.command.id)).toEqual(['one']);
    expect(state.lastSeqByTask[taskId]).toBe(5);
    const proof = state.displayOrdersByTask[taskId]?.get(turnId)?.conclusion;
    await render(async (root) => {
      const rows = canceledRows(root);
      const text = ['前置き説明', '記録\n'];
      if (reject) {
        expect.soft({ proof, rows }).toEqual({ proof: undefined, rows: ['one', ...text, notice] });
      } else {
        expect(proof).toEqual(order.conclusion);
        expect(rows).toEqual([...text, 'one', notice]);
      }
      expect(root.querySelectorAll('[data-testid="command-card"]')).toHaveLength(1);
      expect(transfer(root)).toBeUndefined();
      const copies = root.querySelectorAll<HTMLButtonElement>('.msg-assistant .md-copy-btn');
      expect(copies).toHaveLength(1);
      writeText.mockClear();
      await act(async () => copies[0]!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith('記録\n');
    });
  }
  await readCanceled(false);
  await select('other');
  await readCanceled(true);
  await readCanceled(false);
  for (const read of [snapshot, messages, list])
    expect(read.mock.calls).toEqual([[taskId], ['other'], [taskId], [taskId]]);

  // Each first selection starts with an unread draft. Persist only into this in-memory backend.
  async function readDraft(saved: string, reject = false) {
    useAppStore.setState(initial, true);
    const getDraft = vi.fn(async () => saved);
    if (reject) getDraft.mockRejectedValueOnce(new Error('draft unavailable'));
    const setDraft = vi.fn(async (id: string, value: string) => {
      if (id === taskId) saved = value;
    });
    const reply = message({ id: 'a', author: 'assistant', content: draftSource });
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [message({ id: 'u' }), reply], getDraft, setDraft },
      commands: { list: async () => [] },
      turns: {
        subscribe,
        snapshot: async () =>
          turnSnapshotSchema.parse({
            ...base,
            lastSeq: 3,
            knownTurnIds: [turnId],
            terminalTurns: [{ turnId, state: 'completed', assistantMessageId: reply.id }],
          }),
      },
    });
    await select(taskId);
    expect(getDraft).toHaveBeenCalledExactlyOnceWith(taskId);
    expect(useAppStore.getState().terminalTurnsByTask[taskId]?.get(turnId)).toBe(reply);
    const before = saved;
    const allowed = !reject && before === '';
    const expected = allowed ? draftSource : before;
    const draft = () => useAppStore.getState().draftByTask[taskId];
    await render(async (root) => {
      const input = () => root.querySelector('textarea')!.value;
      expect(draft()).toBe(reject ? undefined : before);
      expect(input()).toBe(reject ? '' : before);
      expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
      const copies = root.querySelectorAll<HTMLButtonElement>('.msg-assistant .md-copy-btn');
      const buttons = Array.from(root.querySelectorAll('button')).filter(
        (button) => button.textContent === '起票案を入力欄に入れる',
      );
      writeText.mockClear();
      if (copies[0]) await act(async () => copies[0]!.click());
      const button = buttons[0];
      if (button && !button.disabled) await act(async () => button.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(401);
      });
      const after = { store: draft(), input: input(), saved, writes: setDraft.mock.calls.slice() };
      await act(async () => select(taskId));
      const recovered = {
        store: draft(),
        input: input(),
        saved,
        reads: getDraft.mock.calls.length,
      };
      const actions = { copies: copies.length, copied: writeText.mock.calls, uses: buttons.length };
      expect.soft({ ...actions, after, recovered }, reject ? 'unread' : 'read').toEqual({
        copies: allowed ? 1 : 0,
        copied: allowed ? [[draftSource]] : [],
        uses: allowed ? 1 : 0,
        after: {
          store: reject ? undefined : expected,
          input: reject ? '' : expected,
          saved: expected,
          writes: allowed ? [[taskId, draftSource]] : [],
        },
        recovered: { store: expected, input: expected, saved: expected, reads: reject ? 2 : 1 },
      });
    }, true);
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await readDraft('既入力');
    await readDraft('');
    await readDraft('既入力', true);
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])(
  'requires positive completion after restore (ordered %s)',
  async (ordered) => {
    const taskId = 'task-1',
      turnId = 'turn-1';
    orderedReply('説明A\n\n', '説明B\n\n', draftSource);
    const original = useAppStore.getState();
    const answer = message({ id: 'a', author: 'assistant', content: draftSource });
    const completed = { turnId, state: 'completed', assistantMessageId: 'a' };
    let terminalTurns: (typeof completed)[] | undefined = [completed];
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => (ordered ? original.messagesByTask[taskId] : [answer]) },
      commands: {
        list: async () => (ordered ? original.commandsByTask[taskId]!.map((c) => c.command) : []),
        outputTail: async () => ({ items: [] }),
      },
      turns: {
        snapshot: async () => ({
          lastSeq: 9,
          activeTurn: null,
          queued: [],
          knownTurnIds: [turnId],
          displayOrders: ordered ? [original.displayOrdersByTask[taskId]!.get(turnId)] : [],
          terminalTurns,
        }),
        subscribe: () => () => undefined,
      },
    });
    const select = () => useAppStore.getState().selectTask(taskId);
    await select();
    await render(async (root) => {
      expect(transfer(root)).toBeDefined();
      const previous = transfer(root)!;
      await act(async () => {
        const pending = select();
        previous.click();
        await pending;
      });
      expect(useAppStore.getState().draftByTask[taskId]).toBe('');
      expect(transfer(root)).toBeDefined();
      for (terminalTurns of [
        [],
        undefined,
        [{ ...completed, assistantMessageId: 'other' }],
        [completed, { ...completed, assistantMessageId: 'wrong' }],
      ]) {
        await act(select);
        expect(transfer(root)).toBeUndefined();
        expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
        expect(root.querySelector('pre')).toBeNull();
      }
      terminalTurns = [completed];
      await act(select);
      await act(async () => transfer(root)!.click());
      expect(useAppStore.getState().draftByTask[taskId]).toBe(draftSource);
    });
  },
);

it.each(['~~~', fence + fence])(
  'never substitutes a draft spanning a code fence %s',
  async (marker) => {
    orderedReply(
      '説明A\n\n',
      '説明B\n\n' + marker + 'text\n',
      draftSource + '\n' + marker + '\n\n補足',
    );
    await render((root) => {
      expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
      expect(root.textContent).toContain('補足');
      expect(root.querySelector('pre')?.textContent).toBe(draftSource + '\n');
      const cardB = root.querySelectorAll('.command-card')[1]!;
      const after = Array.from(root.querySelectorAll('.md-body p')).find(
        (p) => p.textContent === '補足',
      )!;
      expect(
        root.querySelector('pre')!.compareDocumentPosition(cardB) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(cardB.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(transfer(root)).toBeUndefined();
    });
  },
);

it('retains the ordinary code copy when an unclosed block owns the whole tail', async () => {
  orderedReply('説明A\n\n', '説明B\n\n~~~text\n', draftSource);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    expect(transfer(root)).toBeUndefined();
    expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
    await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(draftSource + '\n');
  });
});

it.each([
  'typed',
  'changed task',
  'node',
  'existing',
  'canceled',
  'multiple',
  'fences',
  'incomplete',
])('protects the composer for %s', async (mode) => {
  const content =
    mode === 'multiple'
      ? draftSource + '\n' + draftSource
      : mode === 'fences'
        ? fencedDraft + '\n' + fencedDraft
        : mode === 'incomplete'
          ? fence + 'text\n' + draftSource
          : draftSource;
  orderedReply('説明A\n\n', '説明B\n\n', content);
  if (mode === 'canceled')
    useAppStore.setState({ canceledTurnIdsByTask: { 'task-1': ['turn-1'] } });
  if (mode === 'existing') useAppStore.setState({ draftByTask: { 'task-1': '既入力' } });
  await render(
    async (root) => {
      const button = transfer(root);
      if (mode === 'typed' || mode === 'changed task') {
        expect(button).toBeDefined();
        await act(async () => {
          if (mode === 'typed') useAppStore.setState({ draftByTask: { 'task-1': '既入力' } });
          else useAppStore.setState({ selectedTaskId: 'other' });
          button!.click();
        });
      } else expect(button).toBeUndefined();
      const expected = ['typed', 'existing'].includes(mode) ? '既入力' : '';
      expect(useAppStore.getState().draftByTask['task-1']).toBe(expected);
      expect(root.querySelector('textarea')?.value).toBe(expected);
    },
    true,
    mode === 'node' ? 'node' : 'main',
  );
});

describe.each(['normal', 'ordered'])('single fence line endings in %s', (kind) => {
  it.each([
    ['LF', '\n', ''],
    ['CRLF', '\r\n', ''],
    ['LF with trailing space and blank line', '\n', '  \n'],
    ['CRLF with trailing space and blank line', '\r\n', '  \r\n'],
  ] as const)('preserves the original transfer and code copy for %s', async (_, eol, suffix) => {
    const body = draftSource.replaceAll('\n', eol) + suffix;
    const source = [fence + 'text', body, fence].join(eol);
    draftRow(kind, source);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      const code = body + '\n';
      expect(root.querySelector('pre')?.textContent).toBe(code);
      expect(root.textContent).not.toContain('個別の承認');
      await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
      expect(transfer(root)).toBeDefined();
      await act(async () => transfer(root)!.click());
      // The original extractor consumes the final LF. The textarea converts CR and CRLF to LF.
      const original = body + (eol === '\r\n' ? '\r' : '');
      expect(useAppStore.getState().draftByTask['task-1']).toBe(original);
      expect(root.querySelector('textarea')?.value).toBe(original.replace(/\r\n?/g, '\n'));
    }, true);
  });
});

describe.each(['normal', 'ordered'])('fenced transfer in %s', (kind) => {
  it.each(['changed', 'missing', 'duplicate', 'line-ending', 'occupied'])(
    'rechecks the visible code and draft at click time (%s)',
    async (change) => {
      draftRow(kind, fencedDraft);
      await render(async (root) => {
        const button = transfer(root)!;
        const pre = root.querySelector('pre')!;
        const code = pre.querySelector('code')!;
        expect(pre.textContent).toBe(draftSource + '\n');
        const input = change === 'occupied' ? '入力済み' : '';
        await act(async () => {
          if (change === 'missing') code.remove();
          if (change === 'duplicate') pre.after(pre.cloneNode(true));
          if (change === 'changed') code.textContent = draftSource.replace('配色', '変更') + '\n';
          if (change === 'line-ending') code.textContent = draftSource.replace('\n', '\r\n') + '\n';
          if (input) useAppStore.setState({ draftByTask: { 'task-1': input } });
          button.click();
        });
        expect(useAppStore.getState().draftByTask['task-1']).toBe(input);
        expect(root.querySelector('textarea')?.value).toBe(input);
      }, true);
    },
  );
});

it('transfers the single fenced draft and leaves the copy action on its original code', async () => {
  orderedReply('説明A\n\n', '説明B\n\n', '下書き\n' + fencedDraft);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    expect(root.querySelectorAll('pre')).toHaveLength(1);
    expect(root.querySelector('pre')?.textContent).toBe(draftSource + '\n');
    await act(async () => {
      root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click();
      transfer(root)!.click();
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(draftSource + '\n');
    expect(root.querySelector('textarea')?.value).toBe(draftSource);
    expect(useAppStore.getState().draftByTask['task-1']).toBe(draftSource);
  }, true);
});

it('shares the diagram limit across commands and keeps unsupported graphs as code', async () => {
  // Oversized line counts prevent actual diagram import, independently of the document budget.
  const block = fence + 'mermaid\n' + 'a\n'.repeat(301) + fence + '\n\n';
  orderedReply(block.repeat(2), block.repeat(2), block + fence + 'sprint-graph\ninvalid\n' + fence);
  await render((root) => {
    expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(4);
    expect(root.querySelectorAll('code.language-mermaid-fallback')).toHaveLength(1);
    expect(root.querySelector('code.language-sprint-graph')?.textContent).toBe('invalid\n');
    expect(root.querySelectorAll('.md-copy-btn')).toHaveLength(6);
  });
});

it('holds an interrupted graph together and only trusts a version saved on this task', async () => {
  const version = {
    id: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    renderRevision: 1,
    title: '保存図',
    kind: 'workflow' as const,
  };
  const marker = formatGraphInlineMarker({
    graphId: version.id,
    revision: 1,
    renderRevision: 1,
    title: version.title,
    kind: version.kind,
    nodeCount: 1,
    edgeCount: 0,
  });
  orderedReply(marker.slice(0, 29), marker.slice(29) + '後続\n\n', '結果');
  useAppStore.setState({
    graphVersionsByTask: { other: [version] },
    graphVersionsStateByTask: { 'task-1': 'loaded' },
  });
  await render(async (root) => {
    expect(root.querySelector('[data-testid="inline-graph-card"]')).toBeNull();
    expect(root.querySelectorAll('code.language-sprint-graph')).toHaveLength(1);
    const before = root.querySelector('.command-card');
    await act(async () => useAppStore.setState({ graphVersionsByTask: { 'task-1': [version] } }));
    expect(root.querySelectorAll('[data-testid="inline-graph-card"]')).toHaveLength(1);
    expect(visible(root)).toEqual([
      expect.stringContaining('保存図'),
      'one',
      '後続',
      'two',
      '結果',
    ]);
    expect(root.querySelector('.command-card')).toBe(before);
  });
});

it.each([
  ['説明', '後半', '結果', '説明', '後半', '結果'],
  ['説明\r', '\n後半', '結果', '説明', '後半', '結果'],
  ['説明\\', '*後半', '結果', '説明*', '後半', '結果'],
  ['説明&am', 'p;後半', '結果', '説明&', '後半', '結果'],
  ['説明\ud83d', '\ude00後半', '結果', '説明😀', '後半', '結果'],
  ['**説明', '強調**後半', '結果', '説明強調', '後半', '結果'],
  ['[説明', 'リンク](https://example.org)後半', '結果', '説明リンク', '後半', '結果'],
  ['\u0060説明', '内側\u0060後半', '結果', '説明内側', '後半', '結果'],
  ['![説明', '画像](https://example.org)後半', '結果', '説明画像', '後半', '結果'],
  ['> 説明', '後半', '\n>\n> 結果', '説明', '後半', '結果'],
  ['3. 説明', '後半', '\n4. 結果', '説明', '後半', '結果'],
  ['- 説明', '\n  - 後半', '\n  - 結果', '説明', '後半', '結果'],
])('keeps the smallest complete unit for %j / %j', async (first, second, last, a, b, c) => {
  for (const suffix of ['', '\n\n[id]: https://example.org']) {
    orderedReply(first, second, last + suffix);
    await render((root) => {
      expect(visible(root)).toEqual([a, 'one', b, 'two', c]);
      if (first.startsWith('3.'))
        expect(Array.from(root.querySelectorAll('ol'), (el) => el.start)).toEqual([3, 3, 4]);
      if (first.startsWith('>')) expect(root.querySelectorAll('blockquote')).toHaveLength(3);
      if (first.startsWith('-')) expect(root.querySelectorAll('ul ul')).toHaveLength(2);
      expect(root.querySelector('img, .md-body .command-card')).toBeNull();
    });
  }
});

it('keeps both starts after the same table and before the following paragraph', async () => {
  orderedReply('| A | B |\n|---|---|\n| one', 'cell | tw', 'ocell |\n\n次の文章');
  await render((root) => {
    expect(root.querySelectorAll('table')).toHaveLength(1);
    expect(visible(root)).toEqual([expect.stringContaining('twocell'), 'one', 'two', '次の文章']);
  });
});

it('keeps nested definitions local to the answer, resolves the first and never enables raw HTML', async () => {
  orderedReply(
    '> [x]: https://first.example\n\n[前][x]\n\n',
    '[後][x]\n\n[x]: https://second.example\n\n',
    '<article><img src="https://example.org"></article>\n\n[mail](mailto:test@example.org) [禁止](javascript:alert) ![画像](https://example.org)',
  );
  const prior = useAppStore.getState().messagesByTask['task-1']!;
  useAppStore.setState({
    messagesByTask: {
      'task-1': [
        ...prior,
        message({ id: 'next', turnId: 'turn-2', author: 'assistant', content: '[別][x]' }),
      ],
    },
  });
  await render((root) => {
    expect(
      Array.from(root.querySelectorAll('.md-body a'), (el) => el.getAttribute('href')),
    ).toEqual(['https://first.example', 'https://first.example', 'mailto:test@example.org']);
    expect(root.querySelector('img,article')).toBeNull();
    expect(root.querySelectorAll('.command-card')).toHaveLength(2);
    expect(visible(root).at(-1)).toBe('[別][x]');
  });
});

it('retains an expanded card through first text, late definitions, completion and stop of its own turn', async () => {
  const taskId = 'task-1',
    turnId = 'turn-1';
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  const card = commandCard('one');
  let finishStop!: () => void;
  const cancel = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishStop = resolve;
      }),
  );
  const outputPage = vi.fn(async ({ afterSeq }: { afterSeq: number }) => ({
    items: [{ text: '出力' + (afterSeq + 1) + '\n', stream: 'stdout', seq: afterSeq + 1 }],
    eof: true,
    nextAfterSeq: afterSeq + 1,
  }));
  vi.stubGlobal('sprintCoder', { commands: { outputPage }, turns: { cancel } });
  send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
  send({
    type: 'command.started',
    taskId,
    turnId,
    seq: 2,
    command: { ...card.command, state: 'running' },
  });
  await render(async (root) => {
    const original = root.querySelector('.command-card')!;
    await act(async () =>
      original.querySelector<HTMLButtonElement>('footer button:last-child')!.click(),
    );
    const log = original.querySelector<HTMLElement>('div[role=log]')!;
    expect(log.textContent).toContain('出力1');
    log.scrollTop = 12;
    const first = '説明[^1]\n\n',
      last = '答え[^1]\n\n[^1]: 補足';
    const delta = (seq: number, value: string) =>
      send({ type: 'message.delta', taskId, turnId, seq, messageId: 'a', delta: value });
    await act(async () => delta(3, first));
    await act(async () =>
      send({
        type: 'command.started',
        taskId,
        turnId,
        seq: 4,
        command: { ...commandCard('two').command, state: 'running' },
      }),
    );
    await act(async () => delta(5, last));
    await act(async () =>
      send({
        type: 'command.output',
        seq: 6,
        taskId,
        turnId,
        commandId: 'one',
        outputSeq: 2,
        text: '出力2',
        byteLength: 7,
        stream: 'stdout',
      }),
    );
    expect(log.textContent).toContain('出力2');
    expect(log.textContent).toContain('出力1');
    const answer = message({ id: 'a', author: 'assistant', content: first + last });
    await act(async () =>
      useAppStore.setState({ messagesByTask: { [taskId]: [message({ id: 'u' }), answer] } }),
    );
    expect(root.querySelector('.command-card')).toBe(original);
    expect(root.querySelectorAll('[data-footnotes]')).toHaveLength(1);
    await act(async () =>
      send({
        type: 'turn.completed',
        taskId,
        turnId,
        seq: 7,
        state: 'completed',
        diff: [],
        message: answer,
      }),
    );
    expect(root.querySelector('.command-card')).toBe(original);
    expect(root.querySelectorAll('[data-footnotes]')).toHaveLength(1);
    await act(async () =>
      send({
        type: 'turn.accepted',
        taskId,
        turnId: 'next',
        seq: 8,
        userMessage: message({ id: 'next-u', turnId: 'next' }),
      }),
    );
    expect(root.querySelector('div[role=log]')).toBe(log);
    expect(log.scrollTop).toBe(12);
    const stop = original.querySelector<HTMLButtonElement>('footer button')!;
    await act(async () => stop.click());
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId, turnId, startNextQueued: false });
    expect(stop.disabled).toBe(true);
    await act(async () =>
      send({
        type: 'command.completed',
        seq: 9,
        taskId,
        turnId,
        command: { ...commandCard('two').command, state: 'exited', exitCode: 0 },
      }),
    );
    await act(async () =>
      send({
        type: 'command.completed',
        seq: 9,
        taskId,
        turnId,
        command: { ...commandCard('two').command, state: 'exited', exitCode: 0 },
      }),
    );
    expect(stop.textContent).toBe('停止中…');
    await act(async () => stop.click());
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishStop();
    });
    await act(async () =>
      send({ type: 'command.completed', seq: 10, taskId, turnId, command: card.command }),
    );
    expect(root.querySelector('.command-card')).toBe(original);
    expect(original.classList.contains('command-card--canceled')).toBe(true);
    expect(original.contains(stop)).toBe(false);
  });
});

it.each([true, false])('copies and transfers only the original draft (split %s)', async (split) => {
  orderedReply('[guide]: https://example.org/help\n\n説明A\n\n', '説明B\n\n', draftSource, split);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const apply = Array.from(root.querySelectorAll('button')).filter(
      (b) => b.textContent === '起票案を入力欄に入れる',
    );
    expect(apply).toHaveLength(1);
    await act(async () => {
      root.querySelector<HTMLButtonElement>('.msg-assistant .md-copy-btn')!.click();
      apply[0]!.click();
    });
    expect.soft(writeText).toHaveBeenCalledWith(draftSource);
    expect.soft(useAppStore.getState().draftByTask['task-1']).toBe(draftSource);
    expect(root.querySelector('textarea')?.value).toBe(draftSource);
  }, true);
});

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

it.each(['legacy', 'empty', 'omitted'])(
  'restores a running card only when its start is known (%s)',
  async (format) => {
    const legacy = format === 'legacy';
    const taskId = 'task-1',
      turnId = 'turn-1';
    const card = commandCard('one');
    const running = {
      ...card.command,
      state: 'running' as const,
      startedAt: card.command.createdAt,
    };
    const snapshot: TurnSnapshot = {
      lastSeq: legacy ? 4 : 3,
      activeTurn: {
        turnId,
        stage: 'executing',
        startedAtEpochMs: 1000,
        messageId: 'a',
        streamedText: '説明',
      },
      ...(!legacy && { knownTurnIds: [turnId] }),
      ...(format === 'empty' && { displayOrders: [] }),
      queued: [],
      contextUsage: { usedTokens: 0, hardCapTokens: 100, projectTokens: 0, fragments: [] },
      pendingApprovals: [],
      activatedSkills: [],
      latestTurnDiff: null,
      interruptedTurnIds: [],
      canceledTurnIds: [],
      autoDecisions: [],
      autoDecisionCounts: [],
    };
    let send!: (event: TurnEvent) => void;
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [message({ id: 'u' }), message({ id: 'extra' })] },
      turns: {
        snapshot: async () => snapshot,
        subscribe: (_: string, listener: typeof send) => {
          send = listener;
          return () => undefined;
        },
      },
      commands: { list: async () => [running], outputTail: async () => ({ items: [] }) },
    });
    await useAppStore.getState().selectTask(taskId);
    await render(async (container) => {
      const cards = () => container.querySelectorAll('.command-card');
      const stop = () =>
        Array.from(container.querySelectorAll('button')).filter(
          (b) => b.textContent === 'この実行を停止',
        );
      expect(cards()).toHaveLength(legacy ? 1 : 0);
      expect(stop()).toHaveLength(legacy ? 1 : 0);
      if (!legacy)
        await act(async () =>
          send({ type: 'command.started', taskId, turnId, seq: 4, command: running }),
        );
      expect(stop()).toHaveLength(1);
      const before = cards()[0];
      await act(async () =>
        send({
          type: 'command.output',
          taskId,
          turnId,
          seq: 5,
          commandId: 'one',
          outputSeq: 1,
          stream: 'stdout',
          text: 'out',
          byteLength: 3,
        }),
      );
      expect(cards()[0]).toBe(before);
      expect(container.textContent).toContain('out');
      await act(async () =>
        send({ type: 'message.delta', taskId, turnId, seq: 6, messageId: 'a', delta: '続き' }),
      );
      expect(stop()).toHaveLength(1);
      expect(container.textContent).toContain('説明続き');
      await act(async () =>
        send({ type: 'command.completed', taskId, turnId, seq: 7, command: card.command }),
      );
      expect(cards()).toHaveLength(1);
      expect(stop()).toHaveLength(0);
      expect(cards()[0]?.classList.contains('command-card--canceled')).toBe(true);
      await act(async () =>
        send({
          type: 'turn.completed',
          taskId,
          turnId,
          seq: 8,
          state: 'completed',
          diff: [],
          message: message({ id: 'a', author: 'assistant', content: '説明続き' }),
        }),
      );
      expect(cards()).toHaveLength(1);
      expect(container.textContent?.split('説明続き')).toHaveLength(2);
    });
  },
);

it.each([
  ['説明[^1]', '[^1]: 補足内容\n\n結果', 'note'],
  ['説明[^1] と補足[^1]', '[^1]: 補足内容\n\n結果', 'note'],
  ['説明[^1]\n\n[^1]: 補足内容', '結果', 'note'],
  ['説明[^1]', '結果\n\n[^1]: 補足内容', 'note'],
  [
    '説明[^1]',
    '結果\n\n[^1]: 補足内容 [参照][guide]\n\n[guide]: https://example.org/help',
    'linked-note',
  ],
  ['説明[参照][guide]', '結果\n\n[guide]: file:///invalid', 'unsafe'],
  ['説明[参照][guide]', '[guide]: https://example.org/help\n\n結果', 'link'],
  ['[guide]: https://example.org/help\n\n説明', '[参照][guide]結果', 'reverse'],
  ['説明[参照][guide]\n\n[guide]: https://example.org/help', '結果', 'local'],
])(
  'preserves document references across command boundaries: %s / %s',
  async (first, second, kind) => {
    const taskId = 'task-1',
      turnId = 'turn-1';
    const prefix = first + '\n\n',
      content = prefix + second;
    const user = message({ id: 'u' }),
      answer = message({ id: 'a', author: 'assistant', content });
    const card = commandCard('one');
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: user });
    send({ type: 'message.delta', seq: 2, taskId, turnId, messageId: 'a', delta: prefix });
    send({
      type: 'command.started',
      seq: 3,
      taskId,
      turnId,
      command: { ...card.command, state: 'running' },
    });
    send({ type: 'message.delta', seq: 4, taskId, turnId, messageId: 'a', delta: second });
    const check = (container: HTMLElement) => {
      const state = useAppStore.getState();
      const active = state.turnByTask[taskId];
      const projected = timelineOrder(
        taskId,
        state.messagesByTask[taskId]!,
        state.commandsByTask[taskId]!,
        state.displayOrdersByTask[taskId],
        active?.status === 'running' ? active : undefined,
      );
      const pieces = projected.byReply.get('a') ?? projected.live;
      expect(pieces.map((piece) => (piece.kind === 'text' ? piece.content : '')).join('')).toBe(
        content,
      );
      expect(container.querySelectorAll('.command-card')).toHaveLength(1);
      if (kind === 'note' || kind === 'linked-note') {
        expect(container.querySelectorAll('[data-footnotes]')).toHaveLength(1);
        expect(container.textContent?.split('補足内容')).toHaveLength(2);
      }
      if (kind === 'unsafe') {
        expect(container.querySelector('a')).toBeNull();
        expect(container.querySelector('.md-link-plain')?.textContent).toBe('参照');
      } else if (kind !== 'note') {
        expect(container.querySelectorAll('a[href="https://example.org/help"]')).toHaveLength(1);
      }
      const text = visible(container);
      expect(text[0]).toContain('説明');
      expect(text[1]).toBe('one');
      expect(text[2]).toContain('結果');
    };
    await render(check);
    send({ type: 'command.completed', seq: 5, taskId, turnId, command: card.command });
    send({
      type: 'turn.completed',
      seq: 6,
      taskId,
      turnId,
      state: 'completed',
      diff: [],
      message: answer,
    });
    await render(check);
    const order = useAppStore.getState().displayOrdersByTask[taskId]!.get(turnId)!;
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [user, answer] },
      commands: { list: async () => [card.command], outputTail: async () => ({ items: [] }) },
      turns: {
        snapshot: async () => ({
          lastSeq: 6,
          activeTurn: null,
          queued: [],
          displayOrders: [order],
          knownTurnIds: [turnId],
        }),
        subscribe: () => () => undefined,
      },
    });
    await useAppStore.getState().selectTask(taskId);
    await render(check);
    useAppStore.setState(initial, true);
    await useAppStore.getState().selectTask(taskId);
    expect(useAppStore.getState().messagesByTask[taskId]?.[1]?.content).toBe(content);
    await render(check);
  },
);

it.each([false, true])(
  'retains the open command through Goal completion (summary %s)',
  async (summary) => {
    const taskId = 'task-1',
      turnId = 'turn-1';
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    const result = summary ? draftSource : '回答';
    const report =
      '```sprint-goal\n' +
      JSON.stringify({ turnId, status: 'achieved', summary: result }) +
      '\n```';
    const delta = (seq: number, value: string) =>
      send({ type: 'message.delta', taskId, turnId, seq, messageId: 'a', delta: value });
    send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
    delta(2, '説明\n\n');
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq: 3,
      command: { ...commandCard('one').command, state: 'running' },
    });
    delta(4, summary ? report.slice(0, 10) : result + '\n');
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq: 5,
      command: { ...commandCard('two').command, state: 'running' },
    });
    delta(6, summary ? report.slice(10) : report);
    await render(async (root) => {
      const card = root.querySelector('.command-card')!;
      await act(async () =>
        card.querySelector<HTMLButtonElement>('footer button:last-child')!.click(),
      );
      const log = card.querySelector<HTMLElement>('[role=log]')!;
      log.scrollTop = 12;
      await act(async () =>
        send({
          type: 'turn.completed',
          taskId,
          turnId,
          seq: 7,
          state: 'completed',
          diff: [],
          message: message({ id: 'a', author: 'assistant', workContent: '説明', content: result }),
        }),
      );
      expect(root.querySelector('.command-card')).toBe(card);
      expect(card.querySelector('[role=log]')).toBe(log);
      expect(log.scrollTop).toBe(12);
      expect(root.querySelectorAll('.command-card')).toHaveLength(2);
      expect(root.textContent?.split('説明')).toHaveLength(2);
      expect(root.textContent).not.toContain('sprint-goal');
      expect(root.textContent?.split(summary ? '配色ボタン' : '回答')).toHaveLength(2);
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-pre-wrap')).toBeNull();
    });
  },
);

const literalDraft = draftSource.replace('https://github.com/team/repo', 'team/__private__');

function goalCardAnswer(
  work: string,
  answer: string,
  mode: 'split' | 'unsplit' | 'across' | 'summary' | 'corrupt' = 'summary',
) {
  const taskId = 'task-1',
    turnId = 'turn-1';
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  useAppStore.setState({ selectedTaskId: taskId, draftByTask: { [taskId]: '' } });
  const summary = mode === 'summary' || mode === 'corrupt';
  const report =
    fence +
    'sprint-goal\n' +
    JSON.stringify({
      turnId: mode === 'corrupt' ? 'turn-2' : turnId,
      status: 'achieved',
      summary: summary ? answer : '完了',
    }) +
    '\n' +
    fence;
  const delta = (seq: number, value: string) =>
    send({ type: 'message.delta', taskId, turnId, seq, messageId: 'a', delta: value });
  const card = (seq: number, id: string) =>
    send({
      type: 'command.started',
      taskId,
      turnId,
      seq,
      command: { ...commandCard(id).command, state: 'running' },
    });
  send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
  delta(2, work + '\n\n');
  card(3, 'one');
  const tail = (summary ? '' : answer + '\n\n') + report;
  const cut = mode === 'across' ? 8 : tail.length - report.length + 10;
  delta(4, tail.slice(0, cut));
  card(5, 'two');
  delta(6, tail.slice(cut));
  send({
    type: 'turn.completed',
    taskId,
    turnId,
    seq: 7,
    state: 'completed',
    diff: [],
    message: message({
      id: 'a',
      author: 'assistant',
      ...(mode === 'unsplit'
        ? { content: work + '\n\n' + answer }
        : { workContent: work, content: answer }),
    }),
  });
  const order = useAppStore.getState().displayOrdersByTask[taskId]!.get(turnId)!;
  if (mode === 'corrupt') expect(order.conclusion).toBeUndefined();
  else expect(order.conclusion).toMatchObject({ summary });
  return order;
}

it.each(['normal', 'ordered', 'split'])(
  'keeps the target literal when emphasis ends on another line (%s)',
  async (kind) => {
    const value = 'team/__private に Issue を起票して\nタイトル: 修正__\n本文: **確認**';
    draftRow(kind, value);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      const text = () =>
        Array.from(root.querySelectorAll('.msg-assistant'), (row) => row.textContent).join('');
      expect(text()).toContain('team/__private');
      expect(text()).not.toContain('team/private');
      await toggleDraft(root, 'プレビューを表示');
      expect(root.querySelector('strong')?.textContent).toBe('確認');
      expect(transfer(root)).toBeUndefined();
      await toggleDraft(root, '起票案の原文を表示');
      expect(root.querySelector('pre code')?.textContent).toBe(value);
      await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
      await act(async () => transfer(root)!.click());
      expect(root.querySelector('textarea')?.value).toBe(value);
      expect(text()).toContain('team/__private');
      expect(transfer(root)).toBeUndefined();
    }, true);
  },
);

it('keeps a split proposal actionable before a card inside the removed report', async () => {
  goalCardAnswer('説明', literalDraft, 'split');
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const cards = root.querySelectorAll('.command-card');
    const draft = root.querySelector('.md-pre-wrap');
    expect(root.textContent).toContain('team/__private__');
    expect(draft).not.toBeNull();
    expect(
      cards[0]!.compareDocumentPosition(draft!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      draft!.compareDocumentPosition(cards[1]!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const use = transfer(root)!;
    const copy = draft!.querySelector<HTMLButtonElement>('.md-copy-btn')!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(literalDraft);
    await act(async () => use.click());
    expect(root.querySelector('textarea')?.value).toBe(literalDraft);
    expect(transfer(root)).toBeUndefined();
    expect(root.querySelectorAll('.command-card')[1]).toBe(cards[1]);
    expect(
      Array.from(root.querySelectorAll('.msg-assistant'), (row) => row.textContent).join(''),
    ).toContain('team/__private__');
  }, true);
});

it.each(['unsplit', 'across'] as const)(
  'does not authorize earlier or divided text (%s)',
  async (mode) => {
    goalCardAnswer('説明', literalDraft, mode);
    await render((root) => {
      expect(root.querySelectorAll('.command-card')).toHaveLength(2);
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-pre-wrap')).toBeNull();
    });
  },
);

it.each(['valid', 'omitted', 'corrupt'] as const)(
  'never enables actions on a mismatched projection (%s)',
  async (mode) => {
    const order = goalCardAnswer('説明', literalDraft, mode === 'corrupt' ? 'corrupt' : 'summary');
    if (mode === 'omitted') {
      const { conclusion, ...without } = order;
      expect(conclusion).toMatchObject({ summary: true });
      useAppStore.setState({ displayOrdersByTask: { 'task-1': new Map([['turn-1', without]]) } });
    }
    await render((root) => {
      expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
      expect(root.querySelectorAll('.command-card')).toHaveLength(2);
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelector('.md-pre-wrap')).toBeNull();
    });
  },
);

it('rejects stale draft actions when an order stops matching its answer', async () => {
  draftRow('ordered', literalDraft);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const use = transfer(root)!;
    const copy = root.querySelector<HTMLButtonElement>('.md-copy-btn')!;
    const order = useAppStore.getState().displayOrdersByTask['task-1']!.get('turn-1')!;
    const parts = order.parts.map((part) =>
      part.kind === 'text' ? { ...part, length: part.length + 1 } : part,
    );
    await act(async () => {
      useAppStore.setState({
        displayOrdersByTask: { 'task-1': new Map([['turn-1', { ...order, parts }]]) },
      });
      use.click();
      copy.click();
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(useAppStore.getState().draftByTask['task-1']).toBe('');
    expect(transfer(root)).toBeUndefined();
  });
});

it('shares footnotes and diagram limits with a trailing Goal summary', async () => {
  const block = fence + 'mermaid\n' + 'a\n'.repeat(301) + fence + '\n\n';
  goalCardAnswer(
    '説明[^1]\n\n' + block.repeat(4).trimEnd(),
    '要約\n\n[^1]: 固有補足\n\n' + block.trimEnd(),
  );
  await render((root) => {
    expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(4);
    expect(root.querySelectorAll('code.language-mermaid-fallback')).toHaveLength(1);
    expect(root.querySelectorAll('sup')).toHaveLength(1);
    expect(root.querySelectorAll('[data-footnotes] li')).toHaveLength(1);
    expect(root.textContent?.split('固有補足')).toHaveLength(2);
    expect(root.textContent?.split('要約')).toHaveLength(2);
    const summary = Array.from(root.querySelectorAll('p')).find((p) => p.textContent === '要約')!;
    expect(
      root.querySelectorAll('.command-card')[1]!.compareDocumentPosition(summary) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(transfer(root)).toBeUndefined();
  });
});

it('keeps the summary after all cards even if the work fence is unclosed', async () => {
  goalCardAnswer('~~~text\n作業中', '独立した要約');
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const summary = Array.from(root.querySelectorAll('p')).find(
      (p) => p.textContent === '独立した要約',
    )!;
    expect(
      root.querySelectorAll('.command-card')[1]!.compareDocumentPosition(summary) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(root.querySelector('pre')?.textContent).toBe('作業中\n');
    await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith('作業中\n');
    expect(transfer(root)).toBeUndefined();
  });
});

it.each(['<!-- 注記', '<pre>例', '~~~~text\n作業中'])(
  'isolates an unfinished block from a summary with references (%s)',
  async (open) => {
    goalCardAnswer('説明[^1]\n\n' + open, '**独立した要約**\n\n[^1]: 注釈本文');
    await render((root) => {
      const summary = root.querySelector('strong');
      expect(summary?.textContent).toBe('独立した要約');
      expect(
        root.querySelectorAll('.command-card')[1]!.compareDocumentPosition(summary!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(root.querySelectorAll('sup')).toHaveLength(1);
      expect(root.querySelectorAll('[data-footnotes] li')).toHaveLength(1);
      expect(root.textContent?.split('注釈本文')).toHaveLength(2);
      expect(transfer(root)).toBeUndefined();
    });
  },
);

it.each([true, false])(
  'preserves ordinary code copy without reauthorizing a broken projection (request %s)',
  async (request) => {
    goalCardAnswer('説明', fence + 'text\n' + literalDraft + '\n' + fence, 'corrupt');
    if (!request) {
      const saved = useAppStore.getState().messagesByTask['task-1']!;
      useAppStore.setState({
        messagesByTask: { 'task-1': saved.filter((row) => row.author !== 'user') },
      });
    }
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await render(async (root) => {
      expect(transfer(root)).toBeUndefined();
      expect(root.querySelectorAll('.command-card')).toHaveLength(2);
      expect(root.querySelectorAll('.md-copy-btn')).toHaveLength(1);
      await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
      expect(writeText).toHaveBeenCalledExactlyOnceWith(literalDraft + '\n');
      expect(root.querySelector('textarea')?.value).toBe('');
    }, true);
  },
);

it.each([1, 2])('keeps a normal split proposal before %i trailing cards', async (count) => {
  orderedReply('説明\n\n', '補足\n\n', literalDraft, true);
  const order = useAppStore.getState().displayOrdersByTask['task-1']!.get('turn-1')!;
  const cards = Array.from({ length: count }, (_, i) => commandCard('after-' + i));
  const parts = [
    ...order.parts,
    ...cards.map((card, i) => ({
      kind: 'command' as const,
      seq: 6 + i,
      commandId: card.command.id,
    })),
  ];
  useAppStore.setState({
    commandsByTask: { 'task-1': [commandCard('one'), commandCard('two'), ...cards] },
    displayOrdersByTask: {
      'task-1': new Map([['turn-1', { ...order, throughSeq: 5 + count, parts }]]),
    },
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const rows = root.querySelectorAll('.command-card');
    expect(rows).toHaveLength(2 + count);
    expect(root.textContent).toContain('team/__private__');
    expect(root.textContent).not.toContain('team/private');
    const use = transfer(root)!;
    expect(use.compareDocumentPosition(rows[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(literalDraft);
    await act(async () => use.click());
    expect(root.querySelector('textarea')?.value).toBe(literalDraft);
    expect(root.querySelectorAll('.command-card')[2]).toBe(rows[2]);
    expect(root.textContent).toContain('team/__private__');
    expect(transfer(root)).toBeUndefined();
  }, true);
});

it('withdraws stale actions when the next snapshot lacks both order and owner', async () => {
  draftRow('legacy', literalDraft);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const use = transfer(root)!;
    const copy = root.querySelector<HTMLButtonElement>('.md-copy-btn')!;
    await act(async () => {
      useAppStore.setState({ terminalTurnsByTask: { 'task-1': new Map() } });
      use.click();
      copy.click();
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(root.querySelector('textarea')?.value).toBe('');
    expect(root.textContent).toContain('team/__private__');
    expect(transfer(root)).toBeUndefined();
    expect(root.querySelector('.md-copy-btn')).toBeNull();
  }, true);
});

describe.each(['excluded', 'partial', 'legacy'] as const)('fallback placement (%s)', (mode) => {
  it.each([false, true])(
    'keeps the stored answer separate from work (request %s)',
    async (request) => {
      const answer = fence + 'text\n' + literalDraft + '\n' + fence;
      goalCardAnswer('説明', answer, mode === 'legacy' ? 'split' : 'summary');
      const current = useAppStore.getState();
      const order = current.displayOrdersByTask['task-1']!.get('turn-1')!;
      const { conclusion, ...partial } = order;
      expect(conclusion).toBeDefined();
      const saved = current.messagesByTask['task-1']!;
      useAppStore.setState({
        messagesByTask: { 'task-1': saved.filter((row) => request || row.author !== 'user') },
        displayOrdersByTask: mode === 'partial' ? { 'task-1': new Map([['turn-1', partial]]) } : {},
        ...(mode === 'excluded' && { terminalTurnsByTask: { 'task-1': new Map() } }),
      });
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      await render(async (root) => {
        expect(root.querySelectorAll('.command-card')).toHaveLength(2);
        expect(root.querySelectorAll('.md-copy-btn')).toHaveLength(1);
        await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
        expect(writeText).toHaveBeenCalledExactlyOnceWith(literalDraft + '\n');
        expect(root.textContent?.split('配色ボタン')).toHaveLength(2);
        expect(root.textContent).toContain('team/__private__');
        if (mode === 'legacy') {
          expect(transfer(root)).toBeDefined();
          await act(async () => transfer(root)!.click());
          expect(root.querySelector('textarea')?.value).toBe(literalDraft);
        } else {
          expect(transfer(root)).toBeUndefined();
          expect(root.querySelector('textarea')?.value).toBe('');
        }
        await act(async () => useAppStore.setState({ draftByTask: { 'task-1': '既入力' } }));
        expect(transfer(root)).toBeUndefined();
        writeText.mockClear();
        await act(async () => root.querySelector<HTMLButtonElement>('.md-copy-btn')!.click());
        expect(writeText).toHaveBeenCalledExactlyOnceWith(literalDraft + '\n');
        expect(root.querySelector('textarea')?.value).toBe('既入力');
      }, true);
    },
  );
});

it('retains plain legacy actions without a request even after an open work fence', async () => {
  goalCardAnswer('~~~text\n説明', literalDraft, 'split');
  const saved = useAppStore.getState().messagesByTask['task-1']!;
  useAppStore.setState({
    messagesByTask: { 'task-1': saved.filter((row) => row.author !== 'user') },
    displayOrdersByTask: {},
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await render(async (root) => {
    const buttons = root.querySelectorAll<HTMLButtonElement>('.md-copy-btn');
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[0]!.click());
    expect(writeText).toHaveBeenLastCalledWith('説明\n');
    await act(async () => buttons[1]!.click());
    expect(writeText).toHaveBeenLastCalledWith(literalDraft);
    await act(async () => transfer(root)!.click());
    expect(root.querySelector('textarea')?.value).toBe(literalDraft);
    expect(transfer(root)).toBeUndefined();
    expect(root.querySelectorAll('.md-copy-btn')).toHaveLength(1);
  }, true);
});
it('keeps recorded stop and reasonless failure beside the historical Turn', async () => {
  const taskId = 'task-1';
  useAppStore.setState({
    messagesByTask: {
      [taskId]: [
        message({ id: 's', turnId: 'stopped', author: 'assistant', content: 'stopped text' }),
        message({ id: 'f', turnId: 'failed', content: 'failed request' }),
        message({ id: 'ok', turnId: 'ok', author: 'assistant', content: 'partial **' }),
      ],
    },
  });
  const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
  send({ type: 'turn.completed', taskId, turnId: 'stopped', seq: 1, state: 'canceled', diff: [] });
  send({ type: 'turn.completed', taskId, turnId: 'failed', seq: 2, state: 'failed', diff: [] });
  await render((container) => {
    const stopped = container.querySelectorAll('[data-testid="turn-stopped-marker"]');
    const failed = container.querySelectorAll('[data-testid="turn-failure-marker"]');
    expect(stopped).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(stopped[0]?.previousElementSibling?.textContent).toBe('stopped text');
    expect(failed[0]?.previousElementSibling?.textContent).toBe('failed request');
  });
});

async function toggleDiagnostic(details: HTMLDetailsElement, open = true) {
  await act(async () => {
    const toggled = new Promise<void>((resolve) =>
      details.addEventListener('toggle', () => resolve(), { once: true }),
    );
    details.open = open;
    await toggled;
  });
}

it('looks up an older failure without a history reason after a retry and a successful Turn', async () => {
  const taskId = 'task-1';
  const getFailureDiagnostic = vi.fn(async ({ turnId }: { turnId: string }) =>
    turnId === 'older' ? JSON.stringify({ providerCode: 'request_timeout' }) : null,
  );
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: {
      [taskId]: [
        message({ id: 'first', turnId: 'older', content: 'first request' }),
        message({ id: 'retry-request', turnId: 'retry', content: 'retry request' }),
      ],
    },
    turnOutcomesByTask: {
      [taskId]: new Map([
        ['older', 'failed'],
        ['retry', 'failed'],
      ]),
    },
  });
  await render(async (container) => {
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    await act(async () => {
      send({
        type: 'turn.accepted',
        taskId,
        turnId: 'ok',
        seq: 1,
        userMessage: message({ id: 'ok-request', turnId: 'ok' }),
      });
      send({
        type: 'turn.completed',
        taskId,
        turnId: 'ok',
        seq: 2,
        state: 'completed',
        diff: [],
        message: message({
          id: 'ok-answer',
          turnId: 'ok',
          author: 'assistant',
          content: 'finished',
        }),
      });
    });
    const details = container.querySelectorAll<HTMLDetailsElement>(
      'details.turn-failure-diagnostic',
    );
    expect(details).toHaveLength(2);
    expect(container.textContent).toContain('finished');
    expect(getFailureDiagnostic).not.toHaveBeenCalled();
    await toggleDiagnostic(details[1]!);
    await toggleDiagnostic(details[0]!);
    expect(getFailureDiagnostic.mock.calls).toEqual([
      [{ taskId, turnId: 'retry' }],
      [{ taskId, turnId: 'older' }],
    ]);
    expect(details[0]!.textContent).toContain('request_timeout');
    expect(details[1]!.textContent).not.toContain('request_timeout');
    expect(details[1]!.textContent).toContain('保存された失敗診断がありません');
    expect(details[1]!.textContent).not.toContain('取得できません');
    expect(details[1]!.textContent).toContain('直前の操作結果');
  });
});

it('distinguishes unavailable diagnostic retrieval from a missing record', async () => {
  const taskId = 'task-1';
  const turnId = 'failed';
  vi.stubGlobal('sprintCoder', { runtime: {} });
  useAppStore.setState({
    messagesByTask: { [taskId]: [message({ id: 'failed', turnId })] },
    turnOutcomesByTask: { [taskId]: new Map([[turnId, 'failed']]) },
  });
  await render(async (container) => {
    const details = container.querySelector<HTMLDetailsElement>('details.turn-failure-diagnostic');
    expect(details).not.toBeNull();
    await toggleDiagnostic(details!);
    expect(details!.textContent).toContain('この環境では失敗診断を取得できません');
    expect(details!.textContent).not.toContain('保存された失敗診断がありません');
  });
});

it('retries diagnostic retrieval for the same failed Turn rather than claiming no record', async () => {
  const taskId = 'task-1';
  const turnId = 'failed';
  const getFailureDiagnostic = vi
    .fn()
    .mockRejectedValueOnce(new Error('fixture unavailable'))
    .mockResolvedValueOnce(JSON.stringify({ providerCode: 'request_timeout' }));
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: { [taskId]: [message({ id: 'failed', turnId })] },
    turnOutcomesByTask: { [taskId]: new Map([[turnId, 'failed']]) },
  });
  await render(async (container) => {
    const details = container.querySelector<HTMLDetailsElement>('details.turn-failure-diagnostic')!;
    await toggleDiagnostic(details);
    expect(details.textContent).toContain('失敗診断を取得できませんでした');
    expect(details.textContent).toContain('閉じて開くと再試行');
    expect(details.textContent).not.toContain('fixture unavailable');
    expect(details.textContent).not.toContain('保存された失敗診断がありません');
    await toggleDiagnostic(details, false);
    await toggleDiagnostic(details);
    expect(details.textContent).toContain('request_timeout');
    expect(details.textContent).not.toContain('取得できませんでした');
    expect(getFailureDiagnostic.mock.calls).toEqual([[{ taskId, turnId }], [{ taskId, turnId }]]);
  });
});

it.each(['resolve', 'reject'])('ignores a late diagnostic %s after reopening', async (outcome) => {
  let settle!: () => void;
  const pending = new Promise<string>((resolve, reject) => {
    settle = () =>
      outcome === 'resolve'
        ? resolve('{"providerCode":"incomplete_response"}')
        : reject(new Error('late'));
  });
  const getFailureDiagnostic = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce('{"providerCode":"request_timeout"}');
  vi.stubGlobal('sprintCoder', { runtime: { getFailureDiagnostic } });
  useAppStore.setState({
    messagesByTask: { 'task-1': [message({ id: 'failed' })] },
    turnFailuresByTask: { 'task-1': { 'turn-1': 'cli_failed' } },
  });
  await render(async (container) => {
    const details = container.querySelector<HTMLDetailsElement>('details.turn-failure-diagnostic')!;
    await toggleDiagnostic(details);
    expect(details.textContent).toContain('診断を読み込んでいます');
    await toggleDiagnostic(details, false);
    await toggleDiagnostic(details);
    expect(details.textContent).toContain('request_timeout');
    await act(async () => settle());
    expect(details.textContent).toContain('request_timeout');
    expect(getFailureDiagnostic).toHaveBeenCalledTimes(2);
  });
});

it('isolates an in-flight diagnostic across Task switches and reloads it on return', async () => {
  const turnId = 'shared';
  let resolveFirst!: (value: string) => void;
  const getFailureDiagnostic = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveFirst = resolve;
      }),
    )
    .mockResolvedValueOnce('{"providerCode":"incomplete_response"}')
    .mockResolvedValueOnce('{"providerCode":"request_timeout"}');
  vi.stubGlobal('sprintCoder', {
    runtime: { getFailureDiagnostic },
    tasks: {
      messages: async (taskId: string) => [
        message({ taskId, turnId, id: 'same', content: taskId }),
      ],
    },
    turns: {
      snapshot: async () => ({
        lastSeq: 2,
        activeTurn: null,
        queued: [],
        turnOutcomes: [{ turnId, state: 'failed' }],
      }),
      subscribe: () => () => undefined,
    },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  async function select(taskId: string) {
    await act(async () => {
      await useAppStore.getState().selectTask(taskId);
      root.render(<Timeline taskId={taskId} />);
    });
    expect(container.textContent).toContain(taskId);
    const details = container.querySelector<HTMLDetailsElement>('details.turn-failure-diagnostic')!;
    expect(details.open).toBe(false);
    expect(details.textContent).not.toContain('providerCode');
    await toggleDiagnostic(details);
  }
  try {
    await select('task-a');
    await select('task-b');
    await act(async () => resolveFirst('{"providerCode":"free_limit"}'));
    expect(container.textContent).toContain('incomplete_response');
    expect(container.textContent).not.toContain('free_limit');
    await select('task-a');
    expect(container.textContent).toContain('request_timeout');
    expect(container.textContent).not.toContain('incomplete_response');
    expect(getFailureDiagnostic.mock.calls).toEqual(
      ['task-a', 'task-b', 'task-a'].map((taskId) => [{ taskId, turnId }]),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it('shows each recorded outcome again after reselecting a saved history', async () => {
  const taskId = 'task-1';
  const msgs = [
    message({ id: 'request-a', turnId: 'a' }),
    message({ id: 'answer-a', turnId: 'a', author: 'assistant', content: 'stopped answer' }),
    message({ id: 'request-a2', turnId: 'a', content: 'steered request' }),
    message({ id: 'request-b', turnId: 'b', content: 'failed request' }),
    message({ id: 'request-c', turnId: 'c', content: 'interrupted request' }),
  ];
  vi.stubGlobal('sprintCoder', {
    tasks: { messages: async () => msgs },
    commands: { list: async () => [], outputTail: async () => ({ items: [] }) },
    turns: {
      snapshot: async () => ({
        lastSeq: 9,
        activeTurn: null,
        queued: [],
        turnOutcomes: [
          { turnId: 'a', state: 'canceled' },
          { turnId: 'b', state: 'failed' },
          { turnId: 'c', state: 'interrupted' },
        ],
      }),
      subscribe: () => () => undefined,
    },
  });
  const select = () => useAppStore.getState().selectTask(taskId);
  await select();
  await render(async (root) => {
    for (let i = 0; i < 2; i++) {
      if (i) await act(select);
      for (const [marker, expected] of [
        ['turn-stopped-marker', 'stopped answer'],
        ['turn-failure-marker', 'failed request'],
        ['turn-interrupted-marker', 'interrupted request'],
      ]) {
        const rows = root.querySelectorAll('[data-testid="' + marker + '"]');
        expect(rows).toHaveLength(1);
        expect(rows[0]?.previousElementSibling?.textContent).toBe(expected);
      }
    }
  });
});

it.each([
  [undefined, false],
  ['api_credentials', false],
  ['api_credentials', true],
] as const)(
  'shows the current failure once without losing its details (%s, reasoning %s)',
  async (failureReason, hasReasoning) => {
    const taskId = 'task-1';
    const turnId = 'turn-1';
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    send({
      type: 'turn.accepted',
      taskId,
      turnId,
      seq: 1,
      userMessage: message({ id: 'failed-now', content: '失敗する依頼' }),
    });
    send({
      type: 'turn.completed',
      taskId,
      turnId,
      seq: 2,
      state: 'failed',
      diff: [],
      ...(failureReason !== undefined && { failureReason }),
    });
    if (hasReasoning)
      useAppStore.setState({ reasoningSeenByTurn: { [turnId]: { seen: true, truncated: false } } });
    await render((root) => {
      expect(root.querySelectorAll('[data-testid="turn-failure-marker"]')).toHaveLength(1);
      const card = root.querySelector('[data-testid="run-card"]');
      if (hasReasoning) {
        expect(card?.querySelector('[data-testid="run-card-reasoning-toggle"]')?.textContent).toBe(
          '実行の詳細',
        );
      } else {
        expect(card?.querySelector('[data-testid="run-card-reasoning-toggle"]')).toBeNull();
      }
      expect(card?.textContent).not.toContain('失敗');
      expect(card?.querySelector('.run-stage-inline')?.textContent).toBe('未完了');
      expect(card?.querySelector('.run-elapsed')?.textContent).toBeTruthy();
      expect(root.textContent).toContain(
        failureReason === undefined ? '履歴には原因の記載がありません' : '接続設定を開く',
      );
    });
  },
);

it.each(['canceled', 'interrupted'] as const)(
  'keeps the current %s outcome when activity replaces the RunCard',
  async (state) => {
    const taskId = 'task-1';
    const turnId = 'turn-1';
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    send({ type: 'turn.accepted', taskId, turnId, seq: 1, userMessage: message({ id: 'u' }) });
    useAppStore.setState({
      teamByTask: {
        [taskId]: {
          team: {
            id: 'team-1',
            taskId,
            state: 'active',
            leaderAgentId: 'leader',
            budget: {},
            revision: 1,
            createdAt: '2026-10-18T00:00:00.000Z',
            updatedAt: '2026-10-18T00:00:01.000Z',
            policy: {
              maxAgentDepth: 2,
              maxConcurrentExecutions: 4,
              allowWorkerDirectMessages: false,
              budgetMode: 'bounded',
            },
          },
          workers: [],
          executions: [],
          missions: [],
          messages: [],
          budgets: [],
          activities: [
            {
              id: 'activity-1',
              teamId: 'team-1',
              seq: 1,
              type: 'worker_hired',
              actorAgentId: null,
              actorRole: null,
              subjectAgentId: null,
              subjectRole: null,
              executionId: null,
              attemptId: null,
              status: null,
              queueReason: null,
              attemptOrdinal: null,
              terminalReason: null,
              connectionId: null,
              requestedProvider: null,
              requestedModel: null,
              modelSelectionReason: null,
              recordedAt: '2026-10-18T00:00:01.000Z',
            },
          ],
        },
      },
    });
    send({ type: 'turn.completed', taskId, turnId, seq: 2, state, diff: [] });
    await render((root) => {
      expect(root.querySelector('[data-testid="run-card"]')).toBeNull();
      const marker = state === 'canceled' ? 'turn-stopped-marker' : 'turn-interrupted-marker';
      const markers = root.querySelectorAll('[data-testid="' + marker + '"]');
      expect(markers).toHaveLength(1);
      expect(markers[0]?.textContent).toContain('回答の前に');
    });
  },
);

it('keeps CLI stop failures separate from confirmed, unconfirmed and legacy cancellations', async () => {
  const entries = [
    {
      acceptance: { taskId: 'task-1', turnId: 'a', seq: 1 },
      terminal: { state: 'canceled', seq: 3, stopOutcome: 'stop_confirmed' },
    },
    {
      acceptance: { taskId: 'task-1', turnId: 'b', seq: 4 },
      terminal: { state: 'canceled', seq: 6, stopOutcome: 'stop_unconfirmed' },
    },
    {
      acceptance: { taskId: 'other', turnId: 'c', seq: 7 },
      terminal: { state: 'canceled', seq: 8, stopOutcome: 'stop_confirmed' },
    },
    {
      acceptance: { taskId: 'task-1', turnId: 'd', seq: 9 },
      terminal: { state: 'canceled', seq: 12, stopOutcome: 'stop_confirmed' },
    },
  ];
  const getFailureDiagnostic = vi.fn(async ({ turnId }: { turnId: string }) =>
    turnId === 'saved' ? JSON.stringify({ failureStage: 'abnormal_exit' }) : null,
  );
  vi.stubGlobal('sprintCoder', {
    turns: { readPersistentHistory: vi.fn().mockResolvedValue(entries) },
    runtime: { getFailureDiagnostic },
  });
  useAppStore.setState({
    lastSeqByTask: { 'task-1': 10 },
    turnFailuresByTask: {
      'task-1': { saved: 'cli_stop_unconfirmed', missing: 'cli_stop_unconfirmed' },
    },
    turnOutcomesByTask: {
      'task-1': new Map([
        ['a', 'canceled'],
        ['b', 'canceled'],
        ['c', 'canceled'],
        ['d', 'canceled'],
        ['old', 'canceled'],
        ['saved', 'failed'],
        ['missing', 'failed'],
      ]),
    },
    messagesByTask: {
      'task-1': [
        message({ id: 'a1', turnId: 'a', content: 'First request' }),
        message({ id: 'a2', turnId: 'a', author: 'assistant', content: 'Saved reply' }),
        message({ id: 'b1', turnId: 'b', content: 'Second request' }),
        message({ id: 'b2', turnId: 'b', content: 'Latest request' }),
        message({ id: 'c1', turnId: 'c', content: 'Not this task' }),
        message({ id: 'd1', turnId: 'd', content: 'Future evidence' }),
        message({ id: 'old1', turnId: 'old', content: 'Legacy cancellation' }),
        message({ id: 's', turnId: 'saved', content: 'Failed stop' }),
        message({ id: 'm', turnId: 'missing', content: 'Failed stop without diagnostic' }),
      ],
    },
  });
  await render(async (container) => {
    const markers = Array.from(
      container.querySelectorAll('[data-testid="persistent-stop-history"]'),
    );
    expect(markers.map((item) => item.textContent)).toEqual([
      '持続モード · 停止確認済',
      '持続モード · 停止未確認',
    ]);
    expect(markers[0]?.previousElementSibling?.textContent).toContain('Saved reply');
    expect(markers[1]?.previousElementSibling?.textContent).toContain('Latest request');
    const generic = [...container.querySelectorAll('[data-testid="turn-stopped-marker"]')];
    expect(generic.map((item) => item.previousElementSibling?.textContent)).toEqual([
      'Not this task',
      'Future evidence',
      'Legacy cancellation',
    ]);
    const failures = container.querySelectorAll('[data-testid="turn-failure-marker"]');
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure.textContent).toContain('CLIが止まったか確認できませんでした');
      expect(failure.textContent).toContain('アプリを再起動');
    }
    const details = container.querySelectorAll<HTMLDetailsElement>(
      'details.turn-failure-diagnostic',
    );
    expect(details).toHaveLength(2);
    for (const item of details) await toggleDiagnostic(item);
    expect(details[0]!.textContent).toContain('abnormal_exit');
    expect(details[1]!.textContent).toContain('保存された失敗診断がありません');
    expect(details[1]!.textContent).not.toContain('停止した工程と原因は不明');
    expect(getFailureDiagnostic.mock.calls).toEqual([
      [{ taskId: 'task-1', turnId: 'saved' }],
      [{ taskId: 'task-1', turnId: 'missing' }],
    ]);
  });
});

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  it('restores the saved persistent Stop after SQLite reopen with no withdrawn approvals', async () => {
    const { SqlitePersistenceClient } = await import('../../../main/persistence');
    const folder = mkdtempSync(join(tmpdir(), 'sc-persistent-stop-renderer-'));
    const database = join(folder, 'synthetic.sqlite3');
    let persistence = new SqlitePersistenceClient(database, undefined, undefined, folder);
    try {
      persistence.setRuntime('codex');
      const target = persistence.createTask('Synthetic persisted Stop');
      const ordinary = persistence.startTurn(target.id, 'Ordinary canceled request');
      persistence.cancelTurnAndFinishGoal(target.id, ordinary.turnId);
      const accepted = persistence.startTurn(target.id, 'Explicit persistent Stop request');
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        persistence.changeStage(target.id, accepted.turnId, stage);
      expect(
        persistence.recordCodexPersistentAcceptance(target.id, accepted.turnId, {
          type: 'persistent_accepted',
        }),
      ).not.toBeNull();
      const { event } = persistence.cancelTurnAndFinishGoal(target.id, accepted.turnId);
      if (event?.type !== 'turn.completed') throw new Error('Missing synthetic completion');
      expect(
        persistence.recordPersistentStopOutcome(
          event,
          'test-stop',
          'stop_confirmed',
          'test-runtime',
        ),
      ).toBe(true);

      persistence.close();
      persistence = new SqlitePersistenceClient(database, undefined, undefined, folder);
      expect(persistence.snapshot(target.id).canceledTurnIds).toEqual([]);
      vi.stubGlobal('sprintCoder', {
        tasks: { messages: async (id: string) => persistence.listMessages(id) },
        turns: {
          snapshot: async (id: string) => persistence.snapshot(id),
          subscribe: () => () => undefined,
          readPersistentHistory: async (id: string) => persistence.readPersistentHistory(id),
        },
      });
      await useAppStore.getState().selectTask(target.id);
      await render(
        (container) => {
          const markers = container.querySelectorAll('[data-testid="persistent-stop-history"]');
          expect(markers).toHaveLength(1);
          expect(markers[0]?.previousElementSibling?.textContent).toContain(
            'Explicit persistent Stop request',
          );
          const generic = container.querySelectorAll('[data-testid="turn-stopped-marker"]');
          expect(generic).toHaveLength(1);
          expect(generic[0]?.previousElementSibling?.textContent).toContain(
            'Ordinary canceled request',
          );
          expect(container.querySelector('[data-testid="run-card"]')).toBeNull();
        },
        false,
        'main',
        target.id,
      );
    } finally {
      persistence.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

it('shows a verified finite deadline in history without relabeling a different failure', async () => {
  vi.stubGlobal('sprintCoder', {
    turns: {
      readPersistentHistory: vi.fn().mockResolvedValue([
        {
          acceptance: { taskId: 'task-1', turnId: 'timer', seq: 1, deadlineAtMs: 3000 },
          terminal: { state: 'failed', seq: 2, deadlineReached: true },
        },
        {
          acceptance: { taskId: 'task-1', turnId: 'ordinary', seq: 3, deadlineAtMs: 4000 },
          terminal: { state: 'failed', seq: 4 },
        },
      ]),
    },
  });
  useAppStore.setState({
    lastSeqByTask: { 'task-1': 4 },
    turnFailuresByTask: { 'task-1': { timer: 'cli_failed', ordinary: 'cli_failed' } },
    turnOutcomesByTask: {
      'task-1': new Map([
        ['timer', 'failed'],
        ['ordinary', 'failed'],
      ]),
    },
    messagesByTask: {
      'task-1': [
        message({ id: 'timer-message', turnId: 'timer', content: 'Deadline fixture' }),
        message({ id: 'ordinary-message', turnId: 'ordinary', content: 'Other error' }),
      ],
    },
  });
  await render((container) => {
    const markers = [...container.querySelectorAll('[data-testid="turn-failure-marker"] strong')];
    expect(markers.map((marker) => marker.textContent)).toEqual([
      '持続モード · 期限に到達',
      '失敗',
    ]);
  });
});

it('keeps the deadline as the known cause without a failure reason or saved diagnostic', async () => {
  const taskId = 'task-1';
  const turnId = 'timer';
  vi.stubGlobal('sprintCoder', {
    runtime: { getFailureDiagnostic: vi.fn().mockResolvedValue(null) },
    turns: {
      readPersistentHistory: vi.fn().mockResolvedValue([
        {
          acceptance: { taskId, turnId, seq: 1, deadlineAtMs: 3000 },
          terminal: { state: 'failed', seq: 2, deadlineReached: true },
        },
      ]),
    },
  });
  useAppStore.setState({
    lastSeqByTask: { [taskId]: 2 },
    turnOutcomesByTask: { [taskId]: new Map([[turnId, 'failed']]) },
    messagesByTask: { [taskId]: [message({ id: 'timer-message', turnId })] },
  });
  await render(async (container) => {
    expect(container.textContent).toContain('持続モード · 期限に到達');
    const details = container.querySelector<HTMLDetailsElement>('details.turn-failure-diagnostic')!;
    await toggleDiagnostic(details);
    expect(details.textContent).toContain('保存された失敗診断がありません');
    expect(details.textContent).not.toContain('停止した工程と原因は不明');
  });
});

it('renders the confirmed model IDs at their matching answer and refreshes after completion', async () => {
  const first = {
    taskId: 'task-1',
    turnId: 'a',
    messageId: 'reply-a',
    selected: 'chosen-a',
    reported: 'served-a',
  };
  const second = {
    taskId: 'task-1',
    turnId: 'b',
    messageId: 'reply-b',
    selected: 'chosen-b',
    reported: null,
  };
  const listModelComparisons = vi
    .fn()
    .mockResolvedValueOnce([first, { ...second, turnId: 'unmatched' }])
    .mockResolvedValueOnce([first, second]);
  vi.stubGlobal('sprintCoder', { turns: { listModelComparisons } });
  const a = message({ id: 'reply-a', turnId: 'a', author: 'assistant', content: 'First answer' });
  const b = message({ id: 'reply-b', turnId: 'b', author: 'assistant', content: 'Second answer' });
  useAppStore.setState({ messagesByTask: { 'task-1': [a] } });
  await render(async (container) => {
    expect(container.textContent).toContain('送信時の選択 chosen-a · サーバー報告 served-a');
    expect(container.textContent).not.toContain('chosen-b');
    await act(async () => useAppStore.setState({ messagesByTask: { 'task-1': [a, b] } }));
    expect(container.textContent).toContain('送信時の選択 chosen-b · サーバー報告 確認できず');
    expect(container.textContent).toContain('served-a');
  });
  expect(listModelComparisons.mock.calls).toEqual([['task-1'], ['task-1']]);
});

it.each([
  ['canceled', { state: 'canceled', seq: 2, stopOutcome: 'stop_confirmed' }, '停止確認済'],
  ['failed', { state: 'failed', seq: 2, deadlineReached: true }, '期限に到達'],
] as const)(
  'shares one terminal history read with the visible RunCard (%s)',
  async (state, terminal, label) => {
    const taskId = 'task-1';
    const turnId = 'turn-1';
    const read = vi
      .fn()
      .mockResolvedValueOnce([
        {
          acceptance: { taskId, turnId, seq: 1, deadlineAtMs: 3000 },
          terminal,
        },
      ])
      .mockRejectedValue(new Error('A second independent read failed'));
    vi.stubGlobal('sprintCoder', { turns: { readPersistentHistory: read } });
    const send = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
    send({
      type: 'turn.accepted',
      taskId,
      turnId,
      seq: 1,
      userMessage: message({ id: 'u', content: 'Current persistent request' }),
    });
    send({
      type: 'turn.completed',
      taskId,
      turnId,
      seq: 2,
      state,
      diff: [],
      ...(state === 'failed' && { failureReason: 'cli_failed' as const }),
    });
    useAppStore.setState({ lastSeqByTask: { [taskId]: 2 } });
    await render((root) => {
      expect(read).toHaveBeenCalledExactlyOnceWith(taskId);
      expect(root.textContent?.split(label)).toHaveLength(2);
      expect(root.querySelector('[data-testid="run-card"]')).not.toBeNull();
    });
  },
);
