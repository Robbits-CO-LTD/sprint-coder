import { describe, expect, it } from 'vitest';
import type { TeamExecutionSummary, TeamMessageSummary } from '../types/sprint-coder';
import {
  executionNeedsAttention,
  finalReportText,
  workerGlance,
  workerReportText,
  workerThread,
  workStepIcon,
  workStepLabel,
} from './worker-thread';

function message(id: string, createdAt: string): TeamMessageSummary {
  return {
    id,
    teamId: 'team',
    sourceAgentId: 'leader',
    targetAgentId: 'worker',
    sourceKind: 'leader',
    targetKind: 'worker',
    seq: 1,
    state: 'delivered',
    content: id,
    executionId: null,
    attemptId: null,
    deliveryState: null,
    attempt: 0,
    createdAt,
    updatedAt: createdAt,
  };
}

describe('workerThread', () => {
  it('merges messages and steps by time, the request before a step recorded in the same instant', () => {
    const thread = workerThread(
      [
        message('request', '2026-10-20T10:00:00.000Z'),
        message('report', '2026-10-20T10:00:09.000Z'),
      ],
      [
        { kind: 'activity', label: 'read_file', at: '2026-10-20T10:00:00.000Z' },
        { kind: 'fileChange', label: '編集 a.ts', at: '2026-10-20T10:00:05.000Z' },
      ],
    );
    expect(
      thread.map((item) => (item.kind === 'message' ? item.message.id : item.step.label)),
    ).toEqual(['request', 'read_file', '編集 a.ts', 'report']);
  });
});

describe('work step presentation', () => {
  it('names a tool call by the tool, and keeps any other label as written', () => {
    expect(workStepLabel('Workerがread_fileを実行中')).toBe('read_file');
    expect(workStepLabel('Managerがteam_hire_workerを実行中')).toBe('team_hire_worker');
    expect(workStepLabel('依頼を処理中')).toBe('依頼を処理中');
  });

  it.each([
    ['Claude tool call started (mcp__managed__run_tests)', 'run_tests'],
    ['Codex tool call started (exec_command)', 'exec_command'],
    ['managed tool call started (exec_command)', 'exec_command'],
    ['Grok tool call finished (read_file)', 'read_file'],
    ['Codex tool call finished', 'ツールを実行'],
    ['Grok host tool call', 'ツールを実行'],
    ['Codex command started', 'コマンドを実行'],
    ['Codex command finished', 'コマンドを実行'],
  ])('presents %s as a step name', (label, expected) => {
    expect(workStepLabel(label)).toBe(expected);
  });

  it('keeps sentences containing runtime labels intact', () => {
    const sentence = 'Claude tool call started (read_file) の記録';
    expect(workStepLabel(sentence)).toBe(sentence);
  });

  it('picks an icon from what the step did', () => {
    const at = '2026-10-20T10:00:00.000Z';
    const label = 'Claude tool call started (mcp__search_server__read_file)';
    expect(workStepIcon({ kind: 'activity', label, at })).toBe('read');
    expect(workStepIcon({ kind: 'fileChange', label: '編集 a.ts', at })).toBe('edit');
    expect(workStepIcon({ kind: 'activity', label: 'Workerがgrepを実行中', at })).toBe('search');
    expect(workStepIcon({ kind: 'activity', label: 'Workerがread_fileを実行中', at })).toBe('read');
    expect(workStepIcon({ kind: 'activity', label: 'Workerがrun_commandを実行中', at })).toBe(
      'tool',
    );
    expect(workStepIcon({ kind: 'activity', label: '依頼を処理中', at })).toBe('status');
  });
});

describe('executionNeedsAttention', () => {
  const base = { state: 'running', isolation: null } as unknown as TeamExecutionSummary;

  it('keeps an ordinary run behind the details', () => {
    expect(executionNeedsAttention(null)).toBe(false);
    expect(executionNeedsAttention(base)).toBe(false);
    expect(executionNeedsAttention({ ...base, state: 'completed' })).toBe(false);
  });

  it('surfaces waits, failures and resumes on the card', () => {
    for (const state of ['waiting_resume', 'waiting_rate_limit', 'queued', 'failed'] as const)
      expect(executionNeedsAttention({ ...base, state })).toBe(true);
  });
});

describe('workerGlance', () => {
  const idle = {
    id: 'worker',
    state: 'ready',
    reasoningActive: false,
    currentActivity: null,
    liveOutput: '',
  } as const;

  it('names the state in words and says what an idle Worker is waiting for', () => {
    expect(workerGlance(idle, [])).toEqual({
      state: '待機中',
      line: 'まとめ役からの依頼を待っています',
    });
    expect(workerGlance({ ...idle, state: 'done' }, [])).toEqual({ state: '完了', line: '' });
    expect(workerGlance({ ...idle, state: 'stopped' }, []).state).toBe('停止済み');
    expect(workerGlance({ ...idle, state: 'failed' }, []).state).toBe('失敗');
    expect(workerGlance({ ...idle, state: 'spawning' }, []).state).toBe('準備中');
  });

  it('prefers what a busy Worker is doing now over its thread', () => {
    const thread = workerThread([message('依頼の本文', '2026-10-20T10:00:00.000Z')], []);
    const busy = { ...idle, state: 'busy' } as const;
    expect(workerGlance({ ...busy, currentActivity: 'Workerがread_fileを実行中' }, thread)).toEqual(
      { state: '作業中', line: 'read_file' },
    );
    expect(
      workerGlance({ ...busy, reasoningActive: true, liveOutput: '一行目\n\n二行目\n' }, thread),
    ).toEqual({ state: '思考中', line: '二行目' });
    // The card shows streaming text raw, so the glance keeps it as written too.
    expect(
      workerGlance({ ...busy, liveOutput: 'from __init__.py import *x*\n' }, thread).line,
    ).toBe('from __init__.py import *x*');
    expect(workerGlance(busy, thread).line).toBe('依頼の本文');
  });

  it('shows the newest step or message, its report unwrapped and its Markdown as prose', () => {
    const step = workerThread(
      [],
      [{ kind: 'fileChange', label: 'Workerがedit_fileを実行中', at: '2026-10-20T10:00:00.000Z' }],
    );
    expect(workerGlance(idle, step).line).toBe('edit_file');

    const report = {
      ...message('report', '2026-10-20T10:00:09.000Z'),
      sourceAgentId: 'worker',
      content: JSON.stringify({ summary: '## **原因**を特定\n詳細は後述' }),
    };
    expect(workerGlance({ ...idle, state: 'done' }, workerThread([report], []))).toEqual({
      state: '完了',
      line: '原因を特定',
    });
    expect(
      workerGlance(idle, workerThread([{ ...report, content: 'x'.repeat(300) }], [])).line,
    ).toBe(`${'x'.repeat(160)}…`);
  });

  it('removes only paired emphasis, so identifiers and operators read as written', () => {
    const lineOf = (content: string) =>
      workerGlance(
        idle,
        workerThread([{ ...message('m', '2026-10-20T10:00:00.000Z'), content }], []),
      ).line;
    expect(lineOf('Fixed test_utils.py and LIVE_OUTPUT_DISPLAY_CHARS')).toBe(
      'Fixed test_utils.py and LIVE_OUTPUT_DISPLAY_CHARS',
    );
    expect(lineOf('a * b * c を計算')).toBe('a * b * c を計算');
    expect(lineOf('`__init__.py` と `a_b` を直す')).toBe('__init__.py と a_b を直す');
    expect(lineOf('**太字** と *斜体* と _下線_ と __強調__')).toBe('太字 と 斜体 と 下線 と 強調');
    expect(lineOf('- 箇条書きの snake_case')).toBe('箇条書きの snake_case');
    expect(lineOf('```ts\nconst a_b = 1;\n```')).toBe('const a_b = 1;');
    expect(lineOf('~~~\n__init__ **x**\n~~~')).toBe('__init__ **x**');
  });

  it('reads only the start of a huge line, so a long message cannot stall the render', () => {
    const huge = `${'**x '.repeat(250_000)}\n二行目`;
    const started = performance.now();
    const line = workerGlance(
      idle,
      workerThread([{ ...message('m', '2026-10-20T10:00:00.000Z'), content: huge }], []),
    ).line;
    expect(performance.now() - started).toBeLessThan(200);
    expect(line.endsWith('…')).toBe(true);
    expect(line.length).toBe(161);
    expect(
      workerGlance(
        { ...idle, state: 'busy', liveOutput: `${'_a '.repeat(250_000)}\n最後の行\n\n` },
        [],
      ).line,
    ).toBe('最後の行');
  });

  it('unwraps a structured report and leaves other content as written', () => {
    expect(workerReportText(JSON.stringify({ summary: '完了しました' }))).toBe('完了しました');
    expect(workerReportText('{"other":1}')).toBe('{"other":1}');
    expect(workerReportText('ただの文')).toBe('ただの文');
  });
});

describe('finalReportText', () => {
  const said = (summary: string) => finalReportText(JSON.stringify({ status: 'partial', summary }));
  const tail = '単体テストはすべて通りました。';

  it('keeps a paragraph that holds a result beside what is about to be done', () => {
    for (const first of [
      'Windowsでの起動は確認できませんでした。続けてログを確認します。',
      'Windowsでの起動は確認できませんでしたが、ログを確認します。',
      '起動に失敗。ログを確認します。',
      'The build passed. I will check the logs.',
      'I will check the logs. The app did not start.',
    ])
      expect(said(`${first}\n\n${tail}`)).toBe(`${first}\n\n${tail}`);
  });

  it('keeps what is asked of the reader', () => {
    for (const first of [
      'I will need you to set DATABASE_URL before the migration can run.',
      'I will need DATABASE_URL to be set before the migration can run.',
    ])
      expect(said(`${first}\n\nThe migration code is ready.`)).toContain('DATABASE_URL');
  });

  it('still leaves out a paragraph that is narration in every sentence', () => {
    expect(said(`ログを確認します。続けて render.js を修正します。\n\n${tail}`)).toBe(tail);
    expect(said(`I'll read the file. Let me check render.js.\n\n${tail}`)).toBe(tail);
  });
});
