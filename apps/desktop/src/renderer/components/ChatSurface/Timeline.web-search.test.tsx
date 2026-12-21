// @vitest-environment jsdom
import type { WebSearchHistoryRows } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import { Timeline } from './Timeline';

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
const source = { referenceId: 'read-a', url: 'https://read.example/', quote: '本文の抜粋' };
const row: WebSearchHistoryRows[number] = {
  turnId: 'search-turn',
  createdAt,
  question: '調査依頼',
  query: '検索キーワード',
  endpointUrl: 'https://search.example/',
  state: 'completed',
  reasonCode: 'eligible',
  reasonMessage: null,
  nextAction: null,
  candidates: [
    {
      title: '候補ページ',
      href: 'https://candidate.example/',
      originalUrl: 'https://candidate.example/',
      snippet: '検索の抜粋',
    },
  ],
  reads: [
    { ...source, status: 'succeeded' },
    { referenceId: 'bad', url: 'https://failed.example/', quote: '', status: 'failed' },
  ],
  answer: '回答本文',
  verifiedSources: [source],
  unverifiedCitations: [
    { text: 'https://unread.example/', referenceId: '', url: 'https://unread.example/' },
    { text: '[ref:unknown]', referenceId: 'unknown', url: '' },
    { text: '[ref:previous-turn]', referenceId: 'previous-turn', url: '' },
  ],
  generation: crypto.randomUUID(),
  detached: false,
};
const history = vi.fn();
let container: HTMLDivElement;
let root: Root;
const render = () => act(async () => root.render(<Timeline taskId="task" />));
const section = (name: string) =>
  container.querySelector(`section[aria-label="${name}"]`)?.textContent;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  history.mockReset().mockResolvedValue([row]);
  vi.stubGlobal('sprintCoder', { webSearch: { history } });
  useAppStore.setState({ ...initial, tasks: [task], selectedTaskId: task.id }, true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});
it('keeps search candidates, reads, verified sources and unmatched citations separate after remount', async () => {
  for (let i = 0; i < 2; i++) {
    await render();
    const result = section('Web検索の結果');
    for (const value of [row.question, row.query, row.endpointUrl, row.answer, '完了'])
      expect(result).toContain(value);
    expect(section('検索候補')).toContain('候補ページ');
    expect(section('検索候補')).toContain('検索の抜粋');
    expect(section('参照したページ')).toContain('取得成功');
    expect(section('参照したページ')).toContain('取得失敗');
    const verified = section('出典（取得記録と照合済み）');
    for (const value of Object.values(source)) expect(verified).toContain(value);
    expect(verified).not.toContain('candidate.example');
    expect(verified).not.toContain('failed.example');
    for (const citation of row.unverifiedCitations) {
      expect(section('未確認の参照')).toContain(citation.text);
      expect(verified).not.toContain(citation.referenceId || citation.url);
    }
    expect(useAppStore.getState().messagesByTask.task).toBeUndefined();
    await act(async () => root.render(null));
  }
  expect(history).toHaveBeenCalledTimes(2);
});
it.each([
  ['blocked', '未実行'],
  ['failed', '失敗'],
  ['budget_exceeded', '入力上限超過'],
  ['canceled', '停止しました'],
  ['interrupted', '中断しました'],
  ['search_only', '検索のみ完了'],
])('shows %s with the reason and next action', async (state, label) => {
  history.mockResolvedValue([
    {
      ...row,
      state,
      reasonMessage: '今回の理由',
      nextAction: '再確認してください',
      answer: '',
      verifiedSources: [],
      unverifiedCitations: [],
    },
  ]);
  await render();
  const result = section('Web検索の結果');
  for (const value of [label, '今回の理由', '再確認してください']) expect(result).toContain(value);
  expect(section('出典（取得記録と照合済み）')).toBeUndefined();
});
it('refreshes empty, pending and finalized history without showing pending sources', async () => {
  history.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      ...row,
      state: 'pending',
      reads: [{ ...source, status: 'pending' }],
      unverifiedCitations: [],
    },
  ]);
  await render();
  expect(section('Web検索の結果')).toBeUndefined();
  await act(async () =>
    useAppStore.setState({
      webSearchByTask: { task: { attempt: 'id', stopping: false, requested: true } },
    }),
  );
  expect(section('参照したページ')).toContain('取得中');
  expect(section('未確認の参照')).toBeDefined();
  expect(section('出典（取得記録と照合済み）')).toBeUndefined();
  await act(async () => useAppStore.setState({ webSearchByTask: {} }));
  expect(section('出典（取得記録と照合済み）')).toContain(source.url);
});
it('interleaves messages in time order and keeps retired rows read-only', async () => {
  const message = { taskId: task.id, turnId: null, author: 'user' as const, attachments: [] };
  useAppStore.setState({
    messagesByTask: {
      task: [
        { ...message, id: 'before', content: '先の依頼', createdAt: '2026-10-01T00:00:00.000Z' },
        { ...message, id: 'after', content: '後の依頼', createdAt: '2026-12-01T00:00:00.000Z' },
      ],
    },
  });
  history.mockResolvedValue([
    row,
    { ...row, turnId: 'old', question: '以前の質問', detached: true },
  ]);
  await render();
  expect(container.textContent).toMatch(/先の依頼.*調査依頼.*後の依頼/s);
  expect(container.querySelector('details')?.textContent).toContain('以前の履歴（読み取り専用）');
  expect(container.querySelector('details')?.textContent).toContain('以前の質問');
});
it('drops a late response after a project switch', async () => {
  let finish!: (rows: WebSearchHistoryRows) => void;
  history
    .mockReturnValueOnce(
      new Promise<WebSearchHistoryRows>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValue([]);
  await render();
  await act(async () => useAppStore.setState({ tasks: [{ ...task, projectId: 'other' }] }));
  await act(async () => finish([row]));
  expect(section('Web検索の結果')).toBeUndefined();
});
