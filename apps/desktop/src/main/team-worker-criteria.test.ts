import { describe, expect, it } from 'vitest';
import { workerCompletionSchema, type WorkerCompletion } from '@sprint-coder/contracts';
import {
  CRITERIA_REPORT_VERIFICATION,
  DONE_CRITERIA_VERIFICATION,
  EMPTY_WORKER_ANSWER,
  MAIN_CONFIRMED_REPORT_EVIDENCE,
  MASKED_CRITERION_REASON,
  REPORT_ONLY_WORKER_ANSWER,
  UNVERIFIED_CRITERIA_VERIFICATION,
  UNVERIFIED_EVIDENCE_PREFIX,
  WORKER_SELF_REPORTED_EVIDENCE_PREFIX,
  WRITE_NOT_ATTEMPTED_VERIFICATION,
  allCriteriaDone,
  confirmWorkerReport,
  judgeWorkerCompletion,
  parseWorkerCriteriaReport,
  readWorkerCriteriaReport,
  workerCriteriaPrompt,
  workerWriteNotAttempted,
} from './team-worker-criteria';

const criteria = ['team-a.txt を作成する', 'team-c.txt を削除する'];

function answer(report: unknown, before = '作業しました。', after = ''): string {
  return `${before}\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`${after}`;
}

function completion(overrides: Partial<WorkerCompletion> = {}): WorkerCompletion {
  return workerCompletionSchema.parse({
    status: 'succeeded',
    summary: 'team-a.txt を作成しました。team-c.txt の削除は未実施です。',
    artifacts: [],
    verification: [{ name: 'worker-runtime:grok', outcome: 'pass' }],
    risks: [],
    ...overrides,
  });
}

describe('workerCriteriaPrompt', () => {
  it('numbers every criterion and asks for one report per number in a final json block', () => {
    const prompt = workerCriteriaPrompt(criteria);
    expect(prompt).toContain('1. team-a.txt を作成する');
    expect(prompt).toContain('2. team-c.txt を削除する');
    expect(prompt).toContain('番号1〜2をちょうど1回ずつ');
    expect(prompt).toContain('```json\n{"criteria":[{"index":1,"status":"done"');
    expect(prompt).toContain('"status":"not_done"');
    expect(prompt).toContain('このブロックのあとには何も書かないでください。');
    expect(prompt).toContain('```json と ``` はそれぞれ単独の行に書いてください。');
    expect(prompt).toContain(
      'ツールの呼び出しをすべて終えてから、最後に報告ブロックを書いてください（報告のあとにツールを呼ぶと、その報告は使われません）。',
    );
  });

  it('asks a single criterion only for number 1 and asks nothing without criteria', () => {
    const prompt = workerCriteriaPrompt(['答えを見つける']);
    expect(prompt).toContain('完了条件1について報告してください');
    expect(prompt).not.toContain('"index":2');
    expect(workerCriteriaPrompt([])).toBe('');
  });
});

describe('parseWorkerCriteriaReport', () => {
  it('reads each criterion by number with the task text, not the text the model wrote', () => {
    const parsed = parseWorkerCriteriaReport(
      answer({
        criteria: [
          {
            index: 2,
            status: 'not_done',
            evidence: '削除ツールを呼びませんでした',
            criterion: '別の文',
          },
          { index: 1, status: 'done', evidence: ' read_file で内容を確認 ' },
        ],
      }),
      criteria,
    );
    expect(parsed).toEqual({
      ok: true,
      criteria: [
        { criterion: criteria[0], status: 'done', evidence: 'read_file で内容を確認' },
        { criterion: criteria[1], status: 'not_done', evidence: '削除ツールを呼びませんでした' },
      ],
      text: '作業しました。',
    });
  });

  it('uses the block that ends the answer, with only whitespace after it', () => {
    const example = answer({ criteria: [{ index: 1, status: 'done', evidence: '例' }] });
    const parsed = parseWorkerCriteriaReport(
      `${example}\n\n${answer({ criteria: [{ index: 1, status: 'not_done', evidence: '' }] }, '最終報告', '\n \n\t')}`,
      ['答えを見つける'],
    );
    expect(parsed).toMatchObject({
      ok: true,
      criteria: [{ status: 'not_done', evidence: '' }],
    });
    expect(parsed.ok && parsed.text.endsWith('最終報告')).toBe(true);
  });

  it('closes a report block only at a fence on its own line, so ``` in evidence is kept', () => {
    const evidence = '次を実行しました:\n```\nnpm test\n```';
    const text = answer({ criteria: [{ index: 1, status: 'done', evidence }] }, '終わりました。');
    expect(parseWorkerCriteriaReport(text, ['テストが通る'])).toEqual({
      ok: true,
      criteria: [{ criterion: 'テストが通る', status: 'done', evidence }],
      text: '終わりました。',
    });
  });

  describe('fences that do not stand alone at the start of a line', () => {
    const report = { criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] };
    const json = JSON.stringify(report);
    const pretty = JSON.stringify(report, null, 2);
    const withFence = JSON.stringify({
      criteria: [{ index: 1, status: 'done', evidence: 'ran ``` npm test ```' }],
    });

    it.each([
      [
        'indented inside a list item',
        ['- 報告:', '  ```json', `  ${json}`, '  ```'].join('\n'),
        '確認済み',
      ],
      [
        'closed right after the JSON',
        ['終わりました。', '```json', `${json}\`\`\``].join('\n'),
        '確認済み',
      ],
      [
        'closed right after the JSON, then a newline',
        ['```json', `${json}\`\`\``, ''].join('\n'),
        '確認済み',
      ],
      ['written on one line', `終わりました。\n\`\`\`json ${json}\`\`\``, '確認済み'],
      [
        'written on one line with ``` in its evidence',
        `\`\`\`json ${withFence}\`\`\``,
        'ran ``` npm test ```',
      ],
      [
        'pretty-printed with CRLF line ends',
        ['終わりました。', '```json', pretty.replaceAll('\n', '\r\n'), '```', ''].join('\r\n'),
        '確認済み',
      ],
    ])('takes a report block %s', (_label, text, evidence) => {
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'])).toMatchObject({
        ok: true,
        criteria: [{ criterion: '答えを見つける', status: 'done', evidence }],
      });
    });

    it('does not take a fence indented four spaces', () => {
      const text = ['終わりました。', '    ```json', `    ${json}`, '    ```'].join('\n');
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'])).toEqual({
        ok: false,
        reason: expect.stringContaining('```json ブロック）がありません'),
      });
    });

    // The relaxed closings must not reopen a report followed by more text or by a tool call.
    it.each([
      ['a one-line block followed by text', `\`\`\`json ${json}\`\`\` 以上です。`],
      [
        'text between the JSON and a closing that ends the answer',
        ['```json', json, '未完了です。```'].join('\n'),
      ],
    ])('does not take %s', (_label, text) => {
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'])).toMatchObject({ ok: false });
    });

    it.each([
      ['written on one line', `確認します。\n\`\`\`json ${json}\`\`\``],
      ['closed right after the JSON', ['確認します。', '```json', `${json}\`\`\``].join('\n')],
    ])('does not take a report %s once a tool ran after it', (_label, text) => {
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'])).toMatchObject({ ok: true });
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'], text.length)).toEqual({
        ok: false,
        reason: expect.stringContaining('ツールが実行されたため'),
      });
    });
  });

  it('takes ``` that does not start a line as ordinary text', () => {
    const report = answer({ criteria: [{ index: 1, status: 'done', evidence: 'ok' }] }, '');
    const inline = 'コマンドは ```npm test``` と ```json {"a":1}``` です。';
    expect(parseWorkerCriteriaReport(`${inline}${report}`, ['テストが通る'])).toMatchObject({
      ok: true,
      text: inline,
    });
    expect(parseWorkerCriteriaReport(inline, ['テストが通る'])).toEqual({
      ok: false,
      reason: expect.stringContaining('```json ブロック）がありません'),
    });
  });

  it('rejects a report that starts before the text after the last tool call', () => {
    const text = answer(
      { criteria: [{ index: 1, status: 'done', evidence: 'ok' }] },
      '確認します。',
    );
    expect(parseWorkerCriteriaReport(text, ['テストが通る'], text.length)).toEqual({
      ok: false,
      reason: expect.stringContaining('ツールが実行されたため'),
    });
    expect(parseWorkerCriteriaReport(text, ['テストが通る'], '確認します。'.length)).toMatchObject({
      ok: true,
    });
  });

  describe('a report starting right where the last tool call ends, with no newline (issue #585)', () => {
    const report = { criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] };
    const json = JSON.stringify(report);

    it.each([
      ['a one-line block', `確認します。\`\`\`json ${json}\`\`\``],
      ['a multi-line block', ['確認します。```json', json, '```'].join('\n')],
    ])(
      'reads %s that starts right after reportFrom, unbroken by a preceding newline',
      (_label, text) => {
        const reportFrom = '確認します。'.length;
        expect(parseWorkerCriteriaReport(text, ['答えを見つける'], reportFrom)).toMatchObject({
          ok: true,
          criteria: [{ criterion: '答えを見つける', status: 'done', evidence: '確認済み' }],
          text: '確認します。',
        });
      },
    );

    it('does not take a ```json that starts mid-line at a position other than reportFrom', () => {
      // The fence sits right after "文中に", which is not where the Worker's last tool call ends
      // (reportFrom here is 0, as if no tool had run), so it must stay ordinary text, not a report.
      const text = `文中に\`\`\`json${json}\`\`\`のような文があります。`;
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'], 0)).toEqual({
        ok: false,
        reason: expect.stringContaining('```json ブロック）がありません'),
      });
    });

    it('does not take a ```json embedded mid-line just because reportFrom points elsewhere', () => {
      // The fence embedded in `before` is not at reportFrom (which points to the start of `after`,
      // itself ordinary text with no fence), so only the reportFrom position is ever treated as a
      // line start — a mid-line fence elsewhere in the text is not retroactively picked up.
      const before = `文中に\`\`\`json${json}\`\`\`のような文があります。`;
      const after = '追加の説明です。';
      expect(
        parseWorkerCriteriaReport(`${before}${after}`, ['答えを見つける'], before.length),
      ).toEqual({
        ok: false,
        reason: expect.stringContaining('```json ブロック）がありません'),
      });
    });

    it('still reads a real line-start block after reportFrom when reportFrom itself is not a fence', () => {
      // reportFrom points at the newline right before the fence, not at "```json" itself, so the
      // reportFrom-anchored check (JSON_FENCE_OPEN, which must only match at the very start of the
      // slice) finds nothing there; the ordinary line-start scan still finds and uses the real
      // block a moment later, exactly as before this file added reportFrom handling.
      const before = '確認します。';
      const text = answer(report, before);
      expect(parseWorkerCriteriaReport(text, ['答えを見つける'], before.length)).toMatchObject({
        ok: true,
        criteria: [{ criterion: '答えを見つける', status: 'done', evidence: '確認済み' }],
      });
    });
  });

  it('rejects a report block followed by more text, as it is not the final report', () => {
    const done = answer({ criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] });
    const parsed = parseWorkerCriteriaReport(`${done}\n未完了です。`, ['答えを見つける']);
    expect(parsed).toEqual({
      ok: false,
      reason: expect.stringContaining('最終回答の最後にありません'),
    });
  });

  it.each([
    ['no json block', '全部終わりました。', 'がありません'],
    [
      'a block cut off after an earlier complete one',
      `${answer({
        criteria: [
          { index: 1, status: 'done', evidence: 'a' },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      })}\n\`\`\`json\n{"criteria":[{"index":1,`,
      '途中で切れています',
    ],
    ['invalid JSON', '```json\n{"criteria":[}\n```', 'JSONとして読み取れません'],
    ['no criteria array', answer({ result: [] }), '"criteria" の配列がありません'],
    [
      'an unknown number',
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: 'a' },
          { index: 3, status: 'done', evidence: 'c' },
        ],
      }),
      '1〜2の番号ではない',
    ],
    [
      'a number given as text',
      answer({
        criteria: [
          { index: '1', status: 'done', evidence: 'a' },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      }),
      '1〜2の番号ではない',
    ],
    [
      'a duplicate number',
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: 'a' },
          { index: 1, status: 'done', evidence: 'b' },
        ],
      }),
      '完了条件1の報告が重複',
    ],
    [
      'a missing number',
      answer({ criteria: [{ index: 1, status: 'done', evidence: 'a' }] }),
      '完了条件2の報告がありません',
    ],
    ['an empty report', answer({ criteria: [] }), '完了条件1、2の報告がありません'],
    [
      'an unknown status',
      answer({
        criteria: [
          { index: 1, status: 'partial', evidence: 'a' },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      }),
      'status',
    ],
    [
      'done without evidence',
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: '  ' },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      }),
      'evidence が空',
    ],
    [
      'evidence that is not text',
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: 1 },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      }),
      '文字列ではありません',
    ],
    [
      'evidence over 4000 characters',
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: 'x'.repeat(4_001) },
          { index: 2, status: 'done', evidence: 'b' },
        ],
      }),
      '4000文字を超えて',
    ],
  ])('rejects %s', (_label, text, reason) => {
    const parsed = parseWorkerCriteriaReport(text, criteria);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? '' : parsed.reason).toContain(reason);
  });
});

describe('readWorkerCriteriaReport', () => {
  it('returns the criteria and the summary without the report block', () => {
    const report = readWorkerCriteriaReport(
      answer({ criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] }, '調べました。'),
      ['答えを見つける'],
    );
    expect(report).toEqual({
      summary: '調べました。',
      criteria: [{ criterion: '答えを見つける', status: 'done', evidence: '確認済み' }],
      verification: [],
    });
  });

  it('reads the report when it starts right after reportFrom with no newline (issue #585)', () => {
    // Claude and Grok adapters do not put a newline between the Worker's utterances, so the text
    // after the last tool call can start straight with "```json". `lastJsonBlock` must use the
    // same reportFrom-anchored start as `parseWorkerCriteriaReport` here, or the two would disagree
    // on which block is the report.
    const before = '確認します。';
    const text = `${before}\`\`\`json\n${JSON.stringify({
      criteria: [{ index: 1, status: 'done', evidence: '確認済み' }],
    })}\n\`\`\``;
    const report = readWorkerCriteriaReport(text, ['答えを見つける'], {
      reportFrom: before.length,
    });
    expect(report).toEqual({
      summary: before,
      criteria: [{ criterion: '答えを見つける', status: 'done', evidence: '確認済み' }],
      verification: [],
    });
  });

  it('keeps the answer and records a failed criteria-report verification when unreadable', () => {
    const report = readWorkerCriteriaReport('全部終わりました。', ['答えを見つける']);
    expect(report.summary).toBe('全部終わりました。');
    expect(report.criteria).toBeUndefined();
    expect(report.verification).toEqual([
      { name: CRITERIA_REPORT_VERIFICATION, outcome: 'fail', detail: expect.any(String) },
    ]);
  });

  it('leaves an unreadable or cut-off report block out of the summary', () => {
    const broken = ['調べました。', '```json', '{"criteria":[}', '```', '以上です。'].join('\n');
    expect(readWorkerCriteriaReport(broken, ['答えを見つける']).summary).toBe(
      '調べました。\n\n以上です。',
    );
    const cutOff = ['調べました。', '```json', '{"criteria":[{"index":1,'].join('\n');
    expect(readWorkerCriteriaReport(cutOff, ['答えを見つける']).summary).toBe('調べました。');
    const invalid = answer(
      { criteria: [{ index: 2, status: 'done', evidence: 'x' }] },
      '調べました。',
    );
    expect(readWorkerCriteriaReport(invalid, ['答えを見つける']).summary).toBe('調べました。');
  });

  it('keeps an ordinary JSON block the Worker answered with, though the report is missing', () => {
    const text = ['設定ファイルを作りました。', '```json', '{"port":8080}', '```'].join('\n');
    const report = readWorkerCriteriaReport(text, ['設定を作る']);
    expect(report.criteria).toBeUndefined();
    expect(report.verification).toEqual([
      { name: CRITERIA_REPORT_VERIFICATION, outcome: 'fail', detail: expect.any(String) },
    ]);
    expect(report.summary).toBe(text);
  });

  it('reads the report from the final answer only, while the text before it leads the summary', () => {
    const earlier = `${answer({ criteria: [{ index: 1, status: 'done', evidence: '先に報告' }] }, '途中です。')}\n`;
    const unreported = readWorkerCriteriaReport('未完了です。', ['答えを見つける'], {
      precedingText: earlier,
    });
    expect(unreported.criteria).toBeUndefined();
    expect(unreported.summary).toBe(`${earlier}未完了です。`);
    const reported = readWorkerCriteriaReport(
      answer({ criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] }, '終わりました。'),
      ['答えを見つける'],
      { precedingText: '途中です。\n' },
    );
    expect(reported.criteria).toEqual([
      { criterion: '答えを見つける', status: 'done', evidence: '確認済み' },
    ]);
    expect(reported.summary).toBe('途中です。\n終わりました。');
  });

  it('gives a fixed summary when the answer is only the report block', () => {
    const text = answer({ criteria: [{ index: 1, status: 'done', evidence: '確認済み' }] }, '');
    expect(readWorkerCriteriaReport(text, ['答えを見つける']).summary).toBe(
      REPORT_ONLY_WORKER_ANSWER,
    );
    const unreadable = ['```json', '{"criteria":[}', '```'].join('\n');
    expect(readWorkerCriteriaReport(unreadable, ['答えを見つける']).summary).toBe(
      REPORT_ONLY_WORKER_ANSWER,
    );
  });

  it.each([
    [
      'a readable report',
      answer({ criteria: [{ index: 1, status: 'done', evidence: 'ok' }] }, 'x'.repeat(5_000)),
    ],
    ['no report', 'x'.repeat(5_000)],
    [
      'a report with evidence too long to read',
      answer(
        { criteria: [{ index: 1, status: 'done', evidence: 'y'.repeat(4_001) }] },
        'x'.repeat(10),
      ),
    ],
  ])('keeps the summary within 4000 characters for %s', (_label, text) => {
    const report = readWorkerCriteriaReport(text, ['答えを見つける']);
    expect(report.summary.length).toBeLessThanOrEqual(4_000);
    expect(
      workerCompletionSchema.safeParse({
        status: 'succeeded',
        summary: report.summary,
        artifacts: [],
        verification: report.verification,
        risks: [],
      }).success,
    ).toBe(true);
  });

  it('keeps an answer to a task that asked for nothing within 4000 characters', () => {
    expect(readWorkerCriteriaReport('x'.repeat(5_000), undefined).summary).toHaveLength(4_000);
  });

  it('reads nothing when no criteria were asked for', () => {
    expect(readWorkerCriteriaReport('  ', undefined)).toEqual({
      summary: EMPTY_WORKER_ANSWER,
      criteria: undefined,
      verification: [],
    });
  });
});

describe('judgeWorkerCompletion', () => {
  it('builds evidence from each criterion reported done, labelled as unverified', () => {
    const judged = judgeWorkerCompletion(
      criteria,
      completion({
        criteria: [
          { criterion: criteria[0]!, status: 'done', evidence: 'read_file で確認' },
          {
            criterion: criteria[1]!,
            status: 'done',
            evidence: 'list_workspace で消えたことを確認',
          },
        ],
      }),
    );
    expect(judged.completion.status).toBe('succeeded');
    expect(judged.doneEvidence).toEqual([
      {
        criterion: criteria[0],
        evidence: `${WORKER_SELF_REPORTED_EVIDENCE_PREFIX}read_file で確認`,
      },
      {
        criterion: criteria[1],
        evidence: `${WORKER_SELF_REPORTED_EVIDENCE_PREFIX}list_workspace で消えたことを確認`,
      },
    ]);
    // The summary is never copied into evidence.
    expect(judged.doneEvidence.map(({ evidence }) => evidence).join('')).not.toContain('未実施');
  });

  it('fails a succeeded run with a criterion reported not done and names that criterion', () => {
    const judged = judgeWorkerCompletion(
      criteria,
      completion({
        criteria: [
          { criterion: criteria[0]!, status: 'done', evidence: 'read_file で確認' },
          { criterion: criteria[1]!, status: 'not_done', evidence: '削除は未実施です' },
        ],
      }),
    );
    expect(judged.doneEvidence).toEqual([]);
    expect(judged.completion.status).toBe('failed');
    expect(judged.completion.summary).toContain('完了条件1件');
    expect(judged.completion.summary).toContain('「team-c.txt を削除する」: 未達と報告されました');
    expect(judged.completion.summary).toContain('削除は未実施です');
    expect(judged.completion.summary).not.toContain('「team-a.txt を作成する」');
    expect(judged.completion.verification).toContainEqual({
      name: DONE_CRITERIA_VERIFICATION,
      outcome: 'fail',
      detail: expect.stringContaining('team-c.txt を削除する'),
    });
    expect(workerCompletionSchema.parse(judged.completion)).toEqual(judged.completion);
  });

  it('fails a succeeded run without a report and carries the reason the report was unreadable', () => {
    const judged = judgeWorkerCompletion(
      criteria,
      completion({
        verification: [
          { name: 'worker-runtime:grok', outcome: 'pass' },
          {
            name: CRITERIA_REPORT_VERIFICATION,
            outcome: 'fail',
            detail: '最終回答に完了条件ごとの報告（```json ブロック）がありません。',
          },
        ],
      }),
    );
    expect(judged.completion.status).toBe('failed');
    expect(judged.completion.summary).toContain('完了条件2件');
    expect(judged.completion.summary).toContain('報告の問題: 最終回答に完了条件ごとの報告');
    expect(judged.completion.summary).toContain('「team-a.txt を作成する」: 報告がありません');
    expect(judged.completion.summary).toContain('「team-c.txt を削除する」: 報告がありません');
    expect(judged.doneEvidence).toEqual([]);
  });

  it('fails a run whose report left a criterion out or gave a done criterion no evidence', () => {
    const judged = judgeWorkerCompletion(
      criteria,
      completion({ criteria: [{ criterion: criteria[0]!, status: 'done', evidence: '  ' }] }),
    );
    expect(judged.completion.status).toBe('failed');
    expect(judged.completion.summary).toContain('「team-a.txt を作成する」: 証拠が空です');
    expect(judged.completion.summary).toContain('「team-c.txt を削除する」: 報告がありません');
  });

  it('records no evidence for a run the Worker itself reported as failed', () => {
    const failed = completion({
      status: 'failed',
      criteria: [
        { criterion: criteria[0]!, status: 'done', evidence: 'a' },
        { criterion: criteria[1]!, status: 'done', evidence: 'b' },
      ],
    });
    expect(judgeWorkerCompletion(criteria, failed)).toEqual({
      completion: failed,
      doneEvidence: [],
    });
  });

  it('keeps the failed summary and verification within the completion limits', () => {
    const long = Array.from({ length: 50 }, (_, index) => `${index}:${'条件'.repeat(400)}`);
    const judged = judgeWorkerCompletion(
      long,
      completion({
        summary: 'x'.repeat(4_000),
        verification: Array.from({ length: 20 }, (_, index) => ({
          name: `check-${index}`,
          outcome: 'pass' as const,
        })),
        risks: Array.from({ length: 20 }, (_, index) => `risk-${index}`),
      }),
    );
    expect(judged.completion.status).toBe('failed');
    expect(() => workerCompletionSchema.parse(judged.completion)).not.toThrow();
    expect(judged.completion.verification.at(-1)?.name).toBe(DONE_CRITERIA_VERIFICATION);
  });

  it('accepts the report a simulated Worker gives for every criterion', () => {
    const judged = judgeWorkerCompletion(
      criteria,
      completion({ criteria: allCriteriaDone(criteria, 'Workerが依頼を完了しました。') }),
    );
    expect(judged.completion.status).toBe('succeeded');
    expect(judged.doneEvidence).toHaveLength(2);
  });
});

describe('a criterion the Worker has no tool to check', () => {
  const task = ['boss.js を作成する', 'node --check boss.js が成功している'];
  const written = { criterion: task[0]!, status: 'done' as const, evidence: '読み戻して確認' };
  const unchecked = {
    criterion: task[1]!,
    status: 'unverified' as const,
    needs: 'command' as const,
    evidence: '書き終えた。node --check boss.js を動かして確かめる必要がある',
  };

  it('is offered to a write execution only, with the fixed field that says what is missing', () => {
    const prompt = workerCriteriaPrompt(task, undefined, true);
    expect(prompt).toContain('"unverified"');
    expect(prompt).toContain('"needs"');
    expect(prompt).toContain('コマンドを動かす道具は渡されていません');
    expect(workerCriteriaPrompt(task)).not.toContain('unverified');
    // Told to report the same criterion both "not_done" and "unverified", a Worker would still fail.
    expect(prompt).not.toContain('確かめられなかった条件は "not_done"');
    expect(workerCriteriaPrompt(task)).toContain('確かめられなかった条件は "not_done"');
  });

  it('is read from the fixed fields, and refused without them', () => {
    const report = (second: object) =>
      parseWorkerCriteriaReport(
        answer({ criteria: [{ index: 1, status: 'done', evidence: '読み戻して確認' }, second] }),
        task,
      );
    const { criterion: _criterion, ...entry } = unchecked;
    expect(report({ index: 2, ...entry })).toMatchObject({
      ok: true,
      criteria: [written, unchecked],
    });
    for (const broken of [
      { index: 2, status: 'unverified', evidence: '道具が無い' },
      { index: 2, status: 'unverified', needs: 'time', evidence: '道具が無い' },
      { index: 2, status: 'unverified', needs: 'command', evidence: ' ' },
    ])
      expect(report(broken).ok).toBe(false);
  });

  it('keeps the work of a write execution and names what is still to be checked', () => {
    const judged = judgeWorkerCompletion(task, completion({ criteria: [written, unchecked] }), {
      write: true,
    });
    expect(judged.completion.status).toBe('succeeded');
    expect(judged.completion.summary).toContain('1件は未確認');
    expect(judged.completion.summary).toContain('node --check boss.js が成功している');
    expect(judged.completion.verification).toContainEqual({
      name: UNVERIFIED_CRITERIA_VERIFICATION,
      outcome: 'skipped',
      detail: expect.stringContaining('node --check boss.js が成功している'),
    });
    // What was not checked is never recorded as the Worker's claim that it is met.
    expect(judged.doneEvidence).toEqual([
      {
        criterion: task[0],
        evidence: `${WORKER_SELF_REPORTED_EVIDENCE_PREFIX}読み戻して確認`,
      },
      { criterion: task[1], evidence: `${UNVERIFIED_EVIDENCE_PREFIX}${unchecked.evidence}` },
    ]);
    expect(workerCompletionSchema.parse(judged.completion)).toEqual(judged.completion);
  });

  it('fails as before beside an unmet criterion, for a read-only run, or with the tool at hand', () => {
    const judge = (
      reports: NonNullable<WorkerCompletion['criteria']>,
      run: Parameters<typeof judgeWorkerCompletion>[2],
    ) => judgeWorkerCompletion(task, completion({ criteria: reports }), run);
    const unmet = { criterion: task[0]!, status: 'not_done' as const, evidence: '途中まで' };
    for (const judged of [
      judge([unmet, unchecked], { write: true }),
      judge([unchecked], { write: true }),
      judge([written, unchecked], { write: false }),
      judge([written, unchecked], undefined),
      judge([written, { ...unchecked, needs: undefined }], { write: true }),
      judge([written, { ...unchecked, needs: 'screen' }], { write: true, hasScreen: true }),
      // The words alone change nothing: only the reported status does.
      judge(
        [
          written,
          { criterion: task[1]!, status: 'not_done', evidence: 'コマンドの道具が無く未確認' },
        ],
        { write: true },
      ),
    ]) {
      expect(judged.completion.status).toBe('failed');
      expect(judged.doneEvidence).toEqual([]);
    }
  });

  it('passes on why it is unchecked when the same criterion was also reported done', () => {
    const criterion = task[1]!;
    const done = { criterion, status: 'done' as const, evidence: '問題なし' };
    for (const criteria of [
      [done, unchecked],
      [unchecked, done],
    ]) {
      const judged = judgeWorkerCompletion([criterion, criterion], completion({ criteria }), {
        write: true,
      });
      expect(judged.doneEvidence).toEqual([
        { criterion, evidence: `${UNVERIFIED_EVIDENCE_PREFIX}${unchecked.evidence}` },
      ]);
      expect(judged.completion.verification.at(-1)?.detail).toContain(
        'node --check boss.js を動かして',
      );
    }
  });

  it('stays within the completion limits however many there are', () => {
    const many = Array.from({ length: 20 }, (_, index) => `${String(index)}${'あ'.repeat(990)}`);
    const judged = judgeWorkerCompletion(
      many,
      completion({
        criteria: many.map((criterion) => ({
          criterion,
          status: 'unverified',
          needs: 'screen',
          evidence: 'い'.repeat(4_000),
        })),
      }),
      { write: true },
    );
    expect(judged.completion.status).toBe('succeeded');
    expect(workerCompletionSchema.safeParse(judged.completion).success).toBe(true);
    expect(judged.doneEvidence.every(({ evidence }) => evidence.length <= 4_000)).toBe(true);
  });
});

describe('a criterion that holds a value', () => {
  const hidden = 'ログインできること。DB_PASSWORD=changeme の場合は拒否すること';
  const typed = 'Login 型に password: string を足す';

  it('is given to the Worker masked, and a type keeps its words', () => {
    const prompt = workerCriteriaPrompt([hidden, typed]);
    expect(prompt).not.toContain('changeme');
    expect(prompt).toContain(`2. ${typed}\n`);
  });

  it('is never met by a report about the masked text, and the Leader is told why', () => {
    const report = readWorkerCriteriaReport(
      answer({
        criteria: [
          { index: 1, status: 'done', evidence: '確認' },
          { index: 2, status: 'done', evidence: '確認' },
        ],
      }),
      [hidden, typed],
    );
    const judged = judgeWorkerCompletion(
      [hidden, typed],
      completion({ criteria: report.criteria }),
    );
    expect(judged.doneEvidence).toEqual([]);
    expect(judged.completion.status).toBe('failed');
    expect(judged.completion.summary).toContain(MASKED_CRITERION_REASON);
    expect(judged.completion.summary).not.toContain('changeme');
    expect(judged.completion.summary).not.toContain('Login 型');
    expect(
      judgeWorkerCompletion(
        [typed],
        completion({ criteria: [{ criterion: typed, status: 'done', evidence: '確認' }] }),
      ).completion.status,
    ).toBe('succeeded');
  });
});

describe('confirmWorkerReport', () => {
  const directCriteria = ['Workerが依頼に対する検証可能な報告を返す'];

  it('confirms a succeeded non-empty report itself, without a per-criterion report', () => {
    expect(confirmWorkerReport(directCriteria, completion())).toEqual({
      completion: completion(),
      doneEvidence: [{ criterion: directCriteria[0], evidence: MAIN_CONFIRMED_REPORT_EVIDENCE }],
    });
  });

  it('fails an empty report and keeps a failed one as it is', () => {
    const empty = confirmWorkerReport(directCriteria, completion({ summary: EMPTY_WORKER_ANSWER }));
    expect(empty.completion.status).toBe('failed');
    expect(empty.completion.summary).toContain('Workerの報告が空だった');
    expect(empty.doneEvidence).toEqual([]);
    const failed = completion({ status: 'failed' });
    expect(confirmWorkerReport(directCriteria, failed)).toEqual({
      completion: failed,
      doneEvidence: [],
    });
  });
});

describe('workerWriteNotAttempted', () => {
  it('fails the run and says the workspace did not change, within the completion limits', () => {
    const failed = workerWriteNotAttempted(
      completion({
        summary: 'x'.repeat(4_000),
        verification: Array.from({ length: 20 }, (_, index) => ({
          name: `check-${index}`,
          outcome: 'pass' as const,
        })),
      }),
    );
    expect(failed.status).toBe('failed');
    expect(failed.summary.startsWith('書き込みを頼まれましたが')).toBe(true);
    expect(failed.verification.at(-1)).toMatchObject({
      name: WRITE_NOT_ATTEMPTED_VERIFICATION,
      outcome: 'fail',
    });
    expect(() => workerCompletionSchema.parse(failed)).not.toThrow();
  });
});
