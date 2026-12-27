import { afterEach, describe, expect, it, vi } from 'vitest';
import { sideChatViewSchema, type SideChatMessage } from '@sprint-coder/contracts';
import {
  buildSideChatContext,
  SideChatFailure,
  SideChatService,
  type SideChatJob,
} from './side-chat';
import { estimateTokens } from './context-ledger';

const question = {
  id: 'q',
  role: 'user',
  text: '今は？',
  quote: '引用文',
  state: 'done',
  error: null,
  createdAt: '2026-01-01T00:00:00.000Z',
} as const;

it('keeps the latest records, goal, partial answer, quote and question within both budgets', () => {
  const history: SideChatMessage[] = Array.from({ length: 10 }, (_, i) => ({
    ...question,
    id: String(i),
    text: String(i) + 'x'.repeat(6000),
  }));
  const { fragments } = buildSideChatContext(
    'a',
    {
      goal: '目標A',
      messages: [
        { id: '1', author: 'user', content: '古い文' },
        { id: '2', author: 'assistant', content: '先頭' + '長'.repeat(90000) + '末尾' },
        { id: '3', author: 'system', content: '内部情報' },
        { id: '4', author: 'user', content: '最新' },
        { id: '5', author: 'assistant', content: '途中' },
      ],
      activeTurn: { messageId: '5', streamedText: '途中' },
    },
    history,
    question,
  );
  const all = fragments.map((f) => f.content).join('\n');
  expect(estimateTokens(all)).toBeLessThanOrEqual(24000);
  expect(all).not.toMatch(/古い文|内部情報|0xxx/);
  expect(all).toMatch(/目標A.*省略.*先頭.*中略.*末尾.*最新.*作業中.*途中.*9xxx.*引用文.*今は？/s);
  expect(fragments.filter((f) => f.content.includes('途中')).map((f) => f.trust)).toEqual([
    'assistant',
  ]);
  expect(fragments.find((f) => f.content.includes('最新'))?.trust).toBe('user');
  expect(
    fragments
      .filter((f) => f.content.startsWith('サイドチャット'))
      .reduce((n, f) => n + f.tokenEstimate, 0),
  ).toBeLessThanOrEqual(6000);
});

it('respects Runtime Host fragment count and UTF-8 limits for Japanese records', () => {
  for (const count of [2, 500]) {
    const messages = Array.from({ length: count }, (_, index) => ({
      id: String(index),
      author: 'user' as const,
      content: count === 2 ? '長'.repeat(50000) : '一言',
    }));
    const { fragments } = buildSideChatContext(
      'a',
      { goal: '目標', messages, activeTurn: null },
      [],
      {
        ...question,
        text: '問'.repeat(20_000),
        quote: '文'.repeat(8_000),
      },
    );
    expect(fragments.length).toBeLessThanOrEqual(256);
    const sizes = fragments.map((f) => Buffer.byteLength(f.content));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(64 * 1024);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(128 * 1024);
    expect(fragments.at(-1)?.content).toContain('問'.repeat(20_000));
    expect(fragments.some((f) => f.content.includes('省略'))).toBe(true);
  }
});

function harness() {
  vi.useFakeTimers();
  const jobs: {
    job: SideChatJob;
    resolve: (output: string | null) => void;
    reject: (err: Error) => void;
  }[] = [];
  const publish = vi.fn();
  const service = new SideChatService({
    publish,
    read: () => ({ goal: null, messages: [], activeTurn: null }),
    generate: (_input, job) =>
      new Promise((resolve, reject) => jobs.push({ job, resolve, reject })),
  });
  const send = (taskId = 'a') => {
    const view = service.send({ taskId, text: ' 質問 ' });
    vi.advanceTimersByTime(0);
    return view;
  };
  const last = (taskId = 'a') => service.get(taskId).messages.at(-1);
  return { service, send, last, jobs, publish };
}
afterEach(() => vi.useRealTimers());

describe('SideChatService', () => {
  it('does not start a host if canceled before dispatch', () => {
    const { service, jobs } = harness();
    expect(service.send({ taskId: 'a', text: '質問' }).running).toBe(true);
    service.cancel('a');
    vi.advanceTimersByTime(0);
    expect(jobs).toHaveLength(0);
  });
  it('batches deltas and publishes the final state without waiting for the timer', async () => {
    const { send, last, jobs, publish } = harness();
    const initial = send();
    expect(sideChatViewSchema.parse(initial).messages[0]?.text).toBe('質問');
    const { job, resolve } = jobs[0]!;
    job.onDelta('A');
    job.onDelta('B');
    vi.advanceTimersByTime(79);
    expect(publish).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(last()).toMatchObject({ text: 'AB', state: 'streaming' });
    expect(initial.messages[1]?.text).toBe('');
    job.onDelta('C');
    resolve('ABC');
    await Promise.resolve();
    expect(last()).toMatchObject({ text: 'ABC', state: 'done' });
    vi.advanceTimersByTime(200000);
    expect(publish.mock.calls.map(([v]) => v.revision)).toEqual([1, 2, 3]);
  });
  it('rejects concurrent sends per Task and ignores canceled and cleared executions', async () => {
    const { service, send, last, jobs } = harness();
    send();
    expect(() => send()).toThrow('回答中');
    send('b');
    jobs[0]!.job.onDelta('途中');
    service.cancel('a');
    expect(last()).toMatchObject({ text: '途中', state: 'canceled' });
    send();
    expect(service.clear('a').messages).toEqual([]);
    send();
    for (const i of [0, 2]) {
      expect(jobs[i]!.job.signal.aborted).toBe(true);
      jobs[i]!.job.onDelta('late');
      jobs[i]!.resolve('late');
    }
    jobs[3]!.job.onDelta('現在');
    jobs[1]!.resolve('別の会話');
    await vi.advanceTimersByTimeAsync(80);
    expect(last()).toMatchObject({ text: '現在', state: 'streaming' });
    expect(last('b')).toMatchObject({ text: '別の会話', state: 'done' });
    service.archive('a');
    expect(service.get('a').messages).toEqual([]);
    expect(jobs[3]!.job.signal.aborted).toBe(true);
    send('b');
    service.dispose();
    expect(jobs[4]!.job.signal.aborted).toBe(true);
  });
  it('distinguishes timeout, policy denial and failure without exposing exceptions', async () => {
    const { send, last, jobs } = harness();
    send();
    vi.advanceTimersByTime(180000);
    expect(last()).toMatchObject({ state: 'failed', error: expect.stringContaining('時間切れ') });
    expect(jobs[0]!.job.signal.aborted).toBe(true);
    send();
    jobs[1]!.reject(new SideChatFailure('denied'));
    await Promise.resolve();
    expect(last()?.error).toContain('許可');
    send();
    jobs[2]!.reject(new Error('private'));
    await Promise.resolve();
    expect(last()?.error).toContain('取得できません');
    expect(last()?.error).not.toContain('private');
  });
  it('bounds history and finishes oversized streams with a visible notice', async () => {
    const { send, last, jobs, service } = harness();
    for (let i = 0; i < 21; i++) {
      send();
      jobs[i]!.resolve('ok');
      await Promise.resolve();
    }
    send();
    jobs[21]!.job.onDelta('A'.repeat(33000));
    expect(last()?.text).toHaveLength(32000);
    expect(last()?.text).toContain('省略');
    expect(sideChatViewSchema.parse(service.get('a')).messages).toHaveLength(40);
    expect(jobs[21]!.job.signal.aborted).toBe(true);
  });
});
