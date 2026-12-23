import type { WorkerCompletion } from '@sprint-coder/contracts';
import {
  losesValue,
  redactForSend,
  sendableTeamText,
  userTextHoldsValue,
} from './provider-disclosure-classifier';

// A Worker's success is proven one done criterion at a time (issue #550). Each runtime asks the
// Worker to end its final answer with a per-criterion report, reads that report strictly, and Main
// builds done evidence only from the criteria the Worker reported as done. A summary is never
// copied into evidence, so a Worker that says "the deletion is not done" cannot complete its task.

/** Marks done evidence as the Worker's own claim, which Main has not checked (issue #527). */
export const WORKER_SELF_REPORTED_EVIDENCE_PREFIX = 'Worker報告（Main未検証）: ';

/**
 * Marks the record of a criterion the Worker had no tool to check. It stands where evidence would,
 * so the work can complete, and says that there is none yet.
 */
export const UNVERIFIED_EVIDENCE_PREFIX = '未確認（担当に確かめる道具がない）: ';

/** Verification Main adds, as `skipped`, when it accepts work with unverified criteria. */
export const UNVERIFIED_CRITERIA_VERIFICATION = 'worker-unverified-criteria';

/** Verification a runtime adds when the Worker's per-criterion report is missing or invalid. */
export const CRITERIA_REPORT_VERIFICATION = 'criteria-report';

/** Verification Main adds when it records a succeeded run as failed for unmet criteria. */
export const DONE_CRITERIA_VERIFICATION = 'worker-done-criteria';

/** Verification Main adds when a write execution left its isolation unchanged. */
export const WRITE_NOT_ATTEMPTED_VERIFICATION = 'worker-write-not-attempted';

/** Evidence for a criterion Main checks itself: that a direct message got a non-empty report. */
export const MAIN_CONFIRMED_REPORT_EVIDENCE = 'Main確認: Workerが報告を返しました。';

/** The summary of a Worker that answered nothing. */
export const EMPTY_WORKER_ANSWER = '(空の応答)';

/** The summary of a Worker whose whole answer was its per-criterion report block. */
export const REPORT_ONLY_WORKER_ANSWER = 'Workerは完了条件ごとの報告だけを返しました。';

/** Why a criterion the Worker saw with a part masked is never met by its report. */
export const MASKED_CRITERION_REASON =
  'この完了条件は値を含むため、一部を伏せて渡しました。値を書かずに条件を書き直してください。';

/** A text for a Worker that would reach it with a part masked. The message never repeats a value. */
export class TeamTextHoldsValueError extends Error {
  readonly code = 'text_holds_value';
  constructor(places: readonly string[]) {
    const shown = places.slice(0, MAX_NAMED_PLACES).join('、');
    const more = places.length - MAX_NAMED_PLACES;
    super(
      `秘密の値とみなされる部分があり、担当にはそこが欠けて届くため、始めていません: ${shown}${more > 0 ? `、ほか${more}か所` : ''}。その部分を、値を書かずに書き直してから送ってください。型や条件の説明なら、その名前のすぐ後ろに「:」や「=」を置かず、「login」と「password」を続けて並べず、文にします（例: password は string 型で8文字以上）。本当の値が要る作業なら、値の代わりに置き場所（ファイル名や環境変数の名前）を書きます。同じ文のままでは、何度送っても断られます。`,
    );
    this.name = 'TeamTextHoldsValueError';
  }
}

const MAX_NAMED_PLACES = 8;
/**
 * A mask with the name before it, which is all of the text around it that is repeated. A `.netrc` entry
 * and a cookie are named without their mask: the send would take what follows for a value again.
 */
const MASKED_PLACE =
  /(?:login\s\S{1,64}\spassword\s|[\w$.-]{1,64}["'`]?\]?\s?[:=]\s?)?["'`]?\[REDACTED[A-Z_]*\]/giu;

/**
 * Refuses texts the Worker could not be told in full, before anything is started for them. The names
 * are those of the tool's arguments.
 */
export function assertTextsHoldNoValue(texts: Readonly<Record<string, string | undefined>>): void {
  const places = Object.entries(texts).flatMap(([name, text]) =>
    text === undefined || !losesValue(text) ? [] : valuePlaces(name, text, 'model'),
  );
  if (places.length > 0) throw new TeamTextHoldsValueError(places);
}

/** Where the values of a text stand, by the line and the name before each. */
function valuePlaces(name: string, text: string, kind: 'model' | 'plain'): string[] {
  // Only what the send stops for: the wider masks would name places that need no change.
  const lines = redactForSend(text, kind, undefined, false).split('\n');
  const found = lines.flatMap((line, index) =>
    [...line.matchAll(MASKED_PLACE)]
      .map(([place]) => place)
      .filter((place) => !text.includes(place))
      .map(
        (place) =>
          `${name} の${index + 1}行目の「${place.replace(/(\spassword|cookie["'`]?\]?)\s?[\s:=]\s?\S+$/iu, '$1')}」`,
      ),
  );
  return found.length > 0 ? found : [name];
}

/** Room for the places in a message to the user, which is cut after 500 characters. */
const MAX_PLACES_LENGTH = 220;

/** The user wrote a value into a text for a Worker. The message is shown to the user as it is. */
export class UserTextHoldsValueError extends Error {
  constructor(places: readonly string[]) {
    let shown = places[0]!;
    let count = 1;
    while (count < places.length && shown.length + places[count]!.length < MAX_PLACES_LENGTH)
      shown += `、${places[count++]!}`;
    const more = places.length - count;
    super(
      `秘密の値とみなされる部分があるため、担当に送っていません: ${shown}${more > 0 ? `、ほか${more}か所` : ''}。値が要る作業なら、値の代わりに置き場所（ファイル名や環境変数の名前）を書きます。型や条件の説明なら、名前のすぐ後ろに「:」や「=」を置かず、文にします（例: password は string 型で8文字以上）。その部分を書き直してから、もう一度送ってください。`,
    );
    this.name = 'UserTextHoldsValueError';
  }
}

/**
 * The same for what the user writes to a Worker without the Leader. Nothing of it is ever masked on
 * its way: the user would not learn that the Worker was told something else. `texts` by their labels.
 */
export function assertUserTextsHoldNoValue(texts: Readonly<Record<string, string>>): void {
  const places = Object.entries(texts).flatMap(([name, text]) =>
    userTextHoldsValue(text) ? valuePlaces(name, text, 'plain') : [],
  );
  if (places.length > 0) throw new UserTextHoldsValueError(places);
}

/** A task as the tools take it: its objective and its done criteria. */
export function assertTaskHoldsNoValue(
  task: Readonly<{ objective: string; doneCriteria: readonly string[] }>,
  at = '',
): void {
  assertTextsHoldNoValue({
    [`${at}objective`]: task.objective,
    ...Object.fromEntries(
      task.doneCriteria.map((text, index) => [`${at}doneCriteria[${index}]`, text]),
    ),
  });
}

/** The same for every step of a Mission, linear or graph. */
export function assertMissionHoldsNoValue(
  mission: Parameters<typeof assertTaskHoldsNoValue>[0] &
    Readonly<{ steps: readonly Parameters<typeof assertTaskHoldsNoValue>[0][] }>,
): void {
  assertTaskHoldsNoValue(mission);
  mission.steps.forEach((step, index) => assertTaskHoldsNoValue(step, `steps[${index}].`));
}

export type WorkerCriterionReport = NonNullable<WorkerCompletion['criteria']>[number];
export type WorkerDoneEvidence = { criterion: string; evidence: string };

const MAX_EVIDENCE_LENGTH = 4_000;
const MAX_SUMMARY_LENGTH = 4_000;
const MAX_QUOTED_LENGTH = 200;

/**
 * The numbered done criteria and the report format, appended to a Worker prompt. Empty when the
 * task has no criteria, which leaves nothing to report. Values are masked, as in the whole prompt;
 * `teamText` is `scannedTeamText` in the copy the secret scan reads. Only a `write` execution may
 * leave a criterion unverified: with no change there is no work to keep.
 */
export function workerCriteriaPrompt(
  doneCriteria: readonly string[],
  teamText: (text: string) => string = sendableTeamText,
  write = false,
): string {
  if (doneCriteria.length === 0) return '';
  const count = doneCriteria.length;
  const example = [
    { index: 1, status: 'done', evidence: '何をしてどう確かめたか' },
    ...(count > 1 ? [{ index: 2, status: 'not_done', evidence: 'できなかった理由' }] : []),
  ];
  return [
    '完了条件（Leaderが決めたものです。番号で報告してください）:',
    ...doneCriteria.map((criterion, index) => `${index + 1}. ${teamText(criterion)}`),
    '',
    count === 1
      ? '最終回答の最後に、次の形式の ```json ブロックを1つだけ置き、完了条件1について報告してください。'
      : `最終回答の最後に、次の形式の \`\`\`json ブロックを1つだけ置き、完了条件の番号1〜${count}をちょうど1回ずつ報告してください。`,
    write
      ? '- status: 満たした条件は "done"、満たしていない条件は "not_done"、道具が無くて確かめられないことだけが残る条件は "unverified"（下の決まり）'
      : '- status: 満たした条件は "done"、満たしていない・確かめられなかった条件は "not_done"',
    '- evidence: done なら何をしてどう確かめたか、not_done ならできなかった理由（4000文字以内）',
    ...(write
      ? [
          'あなたにコマンドを動かす道具は渡されていません（個別に許可されたデスクトップ操作を除く）。必要な作業をすべて書き終えていて、動かして確かめる道具が無いことだけが残る条件は、"not_done" ではなく次の形で報告してください。確かめるのは依頼した側が行います。',
          '{"index":番号,"status":"unverified","needs":"command","evidence":"書き終えた内容と、確かめるために動かす物"}（needs: コマンドの実行が要るなら "command"、アプリやブラウザーの画面の操作が要るなら "screen"、両方なら "command"）',
          '書き終えていない条件、間違いが残っている条件、ファイルを読めば確かめられる条件を "unverified" にしないでください。',
        ]
      : []),
    '満たしていない条件を "done" と報告しないでください。報告が無い・形式が違う・"not_done" の条件は未達として扱われ、この実行は失敗になります。',
    'ツールの呼び出しをすべて終えてから、最後に報告ブロックを書いてください（報告のあとにツールを呼ぶと、その報告は使われません）。',
    '```json と ``` はそれぞれ単独の行に書いてください。このブロックのあとには何も書かないでください。',
    '```json',
    JSON.stringify({ criteria: example }),
    '```',
  ].join('\n');
}

export type WorkerCriteriaReportResult =
  { ok: true; criteria: WorkerCriterionReport[]; text: string } | { ok: false; reason: string };

/**
 * Reads the per-criterion report from the ```json block that ends a Worker's final answer. Every
 * criterion number must appear exactly once with a valid status, and a done criterion needs
 * evidence. Anything else — no block, an unclosed (cut off) block, a block followed by more text
 * or by a tool call, invalid JSON, an unknown, duplicate or missing number — is a reason, never a
 * partial report. A block with text or a tool call after it was written before the answer ended
 * (say, before a check whose result the Worker then acted on), so it is not the final report.
 * `reportFrom` is where the text after the Worker's last tool call begins. The criterion text is
 * always the task's own, whatever the model wrote. `text` is the answer without the report block.
 */
export function parseWorkerCriteriaReport(
  finalText: string,
  doneCriteria: readonly string[],
  reportFrom = 0,
): WorkerCriteriaReportResult {
  if (doneCriteria.length === 0) return { ok: true, criteria: [], text: finalText.trim() };
  const fail = (reason: string): WorkerCriteriaReportResult => ({ ok: false, reason });
  const block = lastJsonBlock(finalText, reportFrom);
  if (block === null) return fail('最終回答に完了条件ごとの報告（```json ブロック）がありません。');
  if (block.bodyEnd === null || block.end === null)
    return fail(
      '完了条件ごとの報告の ```json ブロックが閉じられていません（途中で切れています）。',
    );
  if (block.start < reportFrom)
    return fail(
      '完了条件ごとの報告のあとにツールが実行されたため、この報告は最終の報告として扱いません。',
    );
  if (finalText.slice(block.end).trim() !== '')
    return fail(
      '完了条件ごとの報告の ```json ブロックが最終回答の最後にありません（ブロックのあとに文章が続いています）。',
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(finalText.slice(block.bodyStart, block.bodyEnd));
  } catch {
    return fail('完了条件ごとの報告をJSONとして読み取れません。');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['criteria']))
    return fail('完了条件ごとの報告に "criteria" の配列がありません。');
  const count = doneCriteria.length;
  const reports = new Map<number, WorkerCriterionReport>();
  for (const entry of parsed['criteria'] as unknown[]) {
    if (!isRecord(entry)) return fail('完了条件ごとの報告に、オブジェクトでない項目があります。');
    const index = entry['index'];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > count)
      return fail(`完了条件ごとの報告に、1〜${count}の番号ではない index があります。`);
    if (reports.has(index)) return fail(`完了条件${index}の報告が重複しています。`);
    const status = entry['status'];
    if (status !== 'done' && status !== 'not_done' && status !== 'unverified')
      return fail(
        `完了条件${index}の status が "done"・"not_done"・"unverified" のどれでもありません。`,
      );
    const needs = entry['needs'];
    if (status === 'unverified' && needs !== 'command' && needs !== 'screen')
      return fail(
        `完了条件${index}は unverified ですが、needs が "command" でも "screen" でもありません。`,
      );
    const evidence = entry['evidence'];
    if (typeof evidence !== 'string')
      return fail(`完了条件${index}の evidence が文字列ではありません。`);
    const trimmed = evidence.trim();
    if (status !== 'not_done' && trimmed === '')
      return fail(`完了条件${index}は ${status} ですが、evidence が空です。`);
    if (trimmed.length > MAX_EVIDENCE_LENGTH)
      return fail(`完了条件${index}の evidence が${MAX_EVIDENCE_LENGTH}文字を超えています。`);
    reports.set(index, {
      criterion: doneCriteria[index - 1]!,
      status,
      ...(status === 'unverified' ? { needs: needs as 'command' | 'screen' } : {}),
      evidence: trimmed,
    });
  }
  const missing = doneCriteria.map((_, index) => index + 1).filter((index) => !reports.has(index));
  if (missing.length > 0) return fail(`完了条件${missing.join('、')}の報告がありません。`);
  return {
    ok: true,
    criteria: [...reports.entries()].sort(([a], [b]) => a - b).map(([, report]) => report),
    text: withoutLastJsonBlock(finalText, block).trim(),
  };
}

/**
 * What a runtime puts in its completion from a Worker's final answer: a summary without the
 * report block, and either the criteria or a failed `criteria-report` verification. With no
 * `doneCriteria` nothing was asked for, so nothing is read. Only `finalText` is read for the
 * report; `precedingText`, what the Worker wrote before its final answer, only leads the summary.
 * `reportFrom` is where in `finalText` the text after the Worker's last tool call begins.
 * The summary always fits the completion's 4000 characters, whatever the Worker wrote.
 */
export function readWorkerCriteriaReport(
  finalText: string,
  doneCriteria: readonly string[] | undefined,
  options: Readonly<{ precedingText?: string; reportFrom?: number }> = {},
): {
  summary: string;
  criteria: WorkerCriterionReport[] | undefined;
  verification: WorkerCompletion['verification'];
} {
  const precedingText = options.precedingText ?? '';
  const report =
    doneCriteria === undefined
      ? null
      : parseWorkerCriteriaReport(finalText, doneCriteria, options.reportFrom);
  const block = report === null ? null : lastJsonBlock(finalText, options.reportFrom);
  // An unreadable report block is left out too: why it could not be read is in the verification.
  // Any other JSON block is part of the answer, such as a file the Worker was asked to produce.
  const withoutReport =
    report !== null &&
    (report.ok ? (doneCriteria?.length ?? 0) > 0 : isFailedReportBlock(finalText, block));
  const answer = withoutReport ? withoutLastJsonBlock(finalText, block) : finalText;
  const text = `${precedingText}${answer}`.trim();
  return {
    summary:
      text !== ''
        ? clipSummary(text)
        : `${precedingText}${finalText}`.trim() === ''
          ? EMPTY_WORKER_ANSWER
          : REPORT_ONLY_WORKER_ANSWER,
    criteria: report?.ok === true ? report.criteria : undefined,
    verification:
      report === null || report.ok
        ? []
        : [{ name: CRITERIA_REPORT_VERIFICATION, outcome: 'fail', detail: report.reason }],
  };
}

/** Every criterion reported done with the same evidence; for runtimes that simulate a Worker. */
export function allCriteriaDone(
  doneCriteria: readonly string[] | undefined,
  evidence: string,
): WorkerCriterionReport[] {
  return (doneCriteria ?? []).map((criterion) => ({ criterion, status: 'done', evidence }));
}

/**
 * Main's verdict on a Worker's completion, taken before any integration or state transition. A
 * succeeded run keeps its status only when every done criterion was reported done with evidence;
 * otherwise it is recorded as failed, naming each unmet criterion in its summary and verification,
 * so a completed task never lacks evidence and a write isolation is never integrated. Evidence is
 * built only from the criteria reported done, labelled as the Worker's unverified claim.
 *
 * A criterion may also be left `unverified`: a Worker has no command tool, so work it finished must
 * not be thrown away because it could not run a check. That is read from the report's fixed fields,
 * never from its words, and only for a `write` execution (whose change Main then confirms itself)
 * that leaves nothing unmet. Such a criterion is recorded and passed on as unchecked, not as met.
 * `hasScreen` is set for a Worker that was given desktop control, which can check a screen itself.
 */
export function judgeWorkerCompletion(
  doneCriteria: readonly string[],
  completion: WorkerCompletion,
  run: Readonly<{ write?: boolean; hasScreen?: boolean }> = {},
): { completion: WorkerCompletion; doneEvidence: WorkerDoneEvidence[] } {
  // A failed report proves no criterion, whatever it says about each one.
  if (completion.status !== 'succeeded') return { completion, doneEvidence: [] };
  const unmet: string[] = [];
  const unverified: { criterion: string; evidence: string }[] = [];
  const doneEvidence: WorkerDoneEvidence[] = [];
  for (const criterion of new Set(doneCriteria)) {
    const reports = (completion.criteria ?? []).filter((report) => report.criterion === criterion);
    const notDone = reports.find(
      (report) => report.status !== 'done' && !leftUnverified(report, run),
    );
    // One unchecked report is enough to leave the criterion unchecked, and then its reason is the one to pass on.
    const unchecked = reports.find(({ status }) => status === 'unverified');
    const evidence = (unchecked ?? reports[0])?.evidence.trim() ?? '';
    if (losesValue(criterion))
      unmet.push(`${MASKED_CRITERION_REASON}（「${clip(sendableTeamText(criterion))}」）`);
    else if (reports.length === 0) unmet.push(`「${clip(criterion)}」: 報告がありません`);
    else if (notDone !== undefined)
      unmet.push(
        `「${clip(criterion)}」: ${notDone.status === 'unverified' ? '確かめられていません' : '未達と報告されました'}${notDone.evidence.trim() === '' ? '' : `（${clip(notDone.evidence.trim())}）`}`,
      );
    else if (evidence === '') unmet.push(`「${clip(criterion)}」: 証拠が空です`);
    else {
      if (unchecked !== undefined) unverified.push({ criterion, evidence });
      const prefix =
        unchecked !== undefined ? UNVERIFIED_EVIDENCE_PREFIX : WORKER_SELF_REPORTED_EVIDENCE_PREFIX;
      doneEvidence.push({
        criterion,
        evidence: `${prefix}${evidence}`.slice(0, MAX_EVIDENCE_LENGTH),
      });
    }
  }
  if (unmet.length === 0)
    return {
      completion: unverified.length === 0 ? completion : withUnverified(completion, unverified),
      doneEvidence,
    };
  const reportProblem =
    completion.criteria === undefined
      ? completion.verification.find(
          ({ name, outcome }) => name === CRITERIA_REPORT_VERIFICATION && outcome === 'fail',
        )?.detail
      : undefined;
  const headline = `完了条件${unmet.length}件が満たされたと確かめられないため、失敗として記録しました。`;
  const detail = [
    headline,
    ...(reportProblem === undefined ? [] : [`報告の問題: ${reportProblem}`]),
    ...unmet.map((line) => `- ${line}`),
  ].join('\n');
  return {
    completion: failWorkerCompletion(completion, DONE_CRITERIA_VERIFICATION, headline, detail),
    doneEvidence: [],
  };
}

/** Whether a criterion was left unchecked for want of a tool the Worker really does not have. */
function leftUnverified(
  report: WorkerCriterionReport,
  run: Readonly<{ write?: boolean; hasScreen?: boolean }>,
): boolean {
  return (
    report.status === 'unverified' &&
    run.write === true &&
    (report.needs === 'command' || (report.needs === 'screen' && run.hasScreen !== true))
  );
}

/** Accepted work that says first, to whoever asked for it, what is still to be checked. */
function withUnverified(
  completion: WorkerCompletion,
  unverified: readonly { criterion: string; evidence: string }[],
): WorkerCompletion {
  const headline = `作業は終わりましたが、完了条件のうち${unverified.length}件は未確認です（担当に確かめる道具がありません）。`;
  const names = unverified.map(({ criterion }) => `- 「${clip(criterion, 100)}」`);
  const lines = unverified.map(
    ({ criterion, evidence }) => `- 「${clip(criterion, 100)}」: ${clip(evidence)}`,
  );
  return {
    ...completion,
    summary:
      `${headline}\n${names.join('\n')}\n依頼した側が統合後のファイルで確かめるまで、これらを満たしたとは扱わないでください。\n\nWorkerの報告:\n${completion.summary}`.slice(
        0,
        MAX_SUMMARY_LENGTH,
      ),
    verification: [
      ...completion.verification.slice(0, 19),
      {
        name: UNVERIFIED_CRITERIA_VERIFICATION,
        outcome: 'skipped',
        detail: lines.join('\n').slice(0, 2_000),
      },
    ],
    risks: [...completion.risks.slice(0, 19), headline],
  };
}

/** The criteria a task's recorded evidence says were left unchecked. */
export function unverifiedCriteriaOf(doneEvidence: readonly WorkerDoneEvidence[]): string[] {
  return doneEvidence
    .filter(({ evidence }) => evidence.startsWith(UNVERIFIED_EVIDENCE_PREFIX))
    .map(({ criterion }) => criterion);
}

/**
 * Main's verdict on a direct message, whose only criterion Main checks itself: a succeeded run
 * that returned a non-empty report meets it, so the Worker is asked for no per-criterion report.
 */
export function confirmWorkerReport(
  doneCriteria: readonly string[],
  completion: WorkerCompletion,
): { completion: WorkerCompletion; doneEvidence: WorkerDoneEvidence[] } {
  if (completion.status !== 'succeeded') return { completion, doneEvidence: [] };
  if (completion.summary.trim() === '' || completion.summary === EMPTY_WORKER_ANSWER) {
    const headline = 'Workerの報告が空だったため、失敗として記録しました。';
    return {
      completion: failWorkerCompletion(completion, DONE_CRITERIA_VERIFICATION, headline, headline),
      doneEvidence: [],
    };
  }
  return {
    completion,
    doneEvidence: [...new Set(doneCriteria)].map((criterion) => ({
      criterion,
      evidence: MAIN_CONFIRMED_REPORT_EVIDENCE,
    })),
  };
}

/**
 * The verdict on a write execution whose isolation Main found unchanged from its base: whatever
 * the Worker reported, it did not write what it was asked to (issue #550).
 */
export function workerWriteNotAttempted(completion: WorkerCompletion): WorkerCompletion {
  const detail =
    '書き込みを頼まれましたが、この実行の作業場所ではファイルが1つも変わらないまま終わりました。';
  return failWorkerCompletion(completion, WRITE_NOT_ATTEMPTED_VERIFICATION, detail, detail);
}

/** A completion turned into a failure that states why first, within the completion limits. */
function failWorkerCompletion(
  completion: WorkerCompletion,
  verification: string,
  headline: string,
  detail: string,
): WorkerCompletion {
  return {
    ...completion,
    status: 'failed',
    summary: `${detail}\n\nWorkerの報告:\n${completion.summary}`.slice(0, MAX_SUMMARY_LENGTH),
    verification: [
      ...completion.verification.slice(0, 19),
      { name: verification, outcome: 'fail', detail: detail.slice(0, 2_000) },
    ],
    risks: [...completion.risks.slice(0, 19), headline.slice(0, 500)],
  };
}

// No `m` flag: `^` must match only the very start of the sliced string (the reportFrom position
// itself), never a line start further into the slice. With `m` this would also match a real line
// start elsewhere in the slice, giving a match whose index is not 0 while the caller still treats
// `reportFrom` as its position — a mismatch that happens to be masked today by the `reportFrom >=
// start` check below, but should not depend on that check to stay correct (issue #585 review).
const JSON_FENCE_OPEN = /^[ \t]{0,3}```json\b([^\r\n]*)/iu;

/**
 * Where the last ```json block of a Worker answer starts, where its body ends and where the block
 * ends, if it is closed. A fence starts a line, after at most three spaces of indent (a block in a
 * list item). JSON escapes a newline inside a string, so a ``` inside an evidence string can never
 * start a line and close the block early. Two closings that do not stand on their own line are
 * also taken: a one-line block (```json {...}```) closed by the ``` that ends its line, and a ```
 * written right after the JSON that ends the whole answer.
 *
 * `reportFrom` is where the text after the Worker's last tool call begins (0 without a tool call).
 * A Claude or Grok adapter does not put a newline between a Turn's utterances, so the report can
 * start exactly there without starting an actual line (issue #585); that position is treated as a
 * line start too, but no other mid-line "```json" is. A real line start already covers `reportFrom
 * === 0`, so it is not given this treatment again.
 */
function lastJsonBlock(
  finalText: string,
  reportFrom = 0,
): { start: number; bodyStart: number; bodyEnd: number | null; end: number | null } | null {
  let opening: RegExpExecArray | null = null;
  let start = -1;
  for (const match of finalText.matchAll(/^[ \t]{0,3}```json\b([^\r\n]*)/gimu)) {
    opening = match;
    start = match.index;
  }
  if (reportFrom > 0 && reportFrom <= finalText.length && reportFrom >= start) {
    const atReportFrom = JSON_FENCE_OPEN.exec(finalText.slice(reportFrom));
    if (atReportFrom !== null) {
      opening = atReportFrom;
      start = reportFrom;
    }
  }
  if (opening === null) return null;
  const lineEnd = start + opening[0].length;
  const rest = opening[1]!.trimEnd();
  const bodyStart = lineEnd - opening[1]!.length;
  if (rest.trim() !== '' && rest.endsWith('```'))
    return { start, bodyStart, bodyEnd: bodyStart + rest.length - 3, end: bodyStart + rest.length };
  const closing = /^[ \t]{0,3}```[^\S\r\n]*\r?$/gmu;
  closing.lastIndex = lineEnd;
  const close = closing.exec(finalText);
  if (close !== null)
    return { start, bodyStart, bodyEnd: close.index, end: close.index + close[0].length };
  const answer = finalText.trimEnd();
  if (answer.endsWith('```') && answer.length - 3 >= lineEnd)
    return { start, bodyStart, bodyEnd: answer.length - 3, end: answer.length };
  return { start, bodyStart, bodyEnd: null, end: null };
}

/**
 * Whether the last ```json block is a per-criterion report that could not be used: an object with
 * a "criteria" key, or a block that is not readable JSON at all (one cut off included).
 */
function isFailedReportBlock(finalText: string, block: ReturnType<typeof lastJsonBlock>): boolean {
  if (block === null) return false;
  if (block.bodyEnd === null) return true;
  try {
    const parsed: unknown = JSON.parse(finalText.slice(block.bodyStart, block.bodyEnd));
    return isRecord(parsed) && Object.hasOwn(parsed, 'criteria');
  } catch {
    return true;
  }
}

/** The answer without its last ```json block; an unclosed block runs to the end. */
function withoutLastJsonBlock(finalText: string, block: ReturnType<typeof lastJsonBlock>): string {
  if (block === null) return finalText;
  const after = block.end === null ? '' : finalText.slice(block.end);
  return `${finalText.slice(0, block.start)}${after}`;
}

function clipSummary(text: string): string {
  return text.length <= MAX_SUMMARY_LENGTH ? text : `${text.slice(0, MAX_SUMMARY_LENGTH - 1)}…`;
}

function clip(text: string, length = MAX_QUOTED_LENGTH): string {
  return text.length <= length ? text : `${text.slice(0, length)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
