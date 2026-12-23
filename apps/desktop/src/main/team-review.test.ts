import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import {
  cleanUpLimitFixtures,
  gitWorkspace,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { teamReviews, teamReviewVerdict, type TeamReviewRecord } from './team-review';
import { executeTeamTool } from './team-tools';

afterEach(() => cleanUpLimitFixtures());

const report = (summary: string) =>
  JSON.stringify({ status: 'succeeded', summary, artifacts: [], verification: [], risks: [] });

const record = (over: Partial<TeamReviewRecord> = {}): TeamReviewRecord => ({
  reviewExecutionId: 'r1',
  targetExecutionId: 't1',
  reviewerAgentId: 'b',
  reviewState: 'completed',
  outdated: false,
  reports: [report('検査結果: 合格\n問題ありません')],
  ...over,
});

describe('別の担当の検査の結果', () => {
  it('決まった行だけを結果にし、両方あれば直す所がある方を取る', () => {
    expect(teamReviewVerdict('検査結果: 合格')).toBe('passed');
    expect(teamReviewVerdict('**検査結果：要修正**\n直してください')).toBe('needs_fix');
    expect(teamReviewVerdict('検査結果: 合格\n検査結果: 要修正')).toBe('needs_fix');
    expect(teamReviewVerdict('確認しました。問題ありません')).toBeNull();
    expect(teamReviewVerdict('「検査結果: 合格」か「検査結果: 要修正」を書きます')).toBeNull();
  });

  it('太字や補足が付いた「要修正」も読み落とさない', () => {
    for (const summary of [
      '**検査結果**: 要修正',
      '検査結果: **要修正**',
      '検査結果: 要修正（2件）',
      '検査結果: 合格\n検査結果: 要修正（b.ts）',
    ])
      expect(teamReviewVerdict(summary), summary).toBe('needs_fix');
    expect(teamReviewVerdict('**検査結果**: **合格**')).toBe('passed');
    // 合格は、条件が付いていれば確認済みにしない。
    expect(teamReviewVerdict('検査結果: 合格ではありません')).toBeNull();
    expect(
      teamReviews([record({ reports: [report('検査結果: 要修正（b.ts）')] })]).get('t1')?.note,
    ).toBe('（b.ts）');
  });

  it('終わっていない検査、失敗した検査の合格は、確認済みにしない', () => {
    expect(teamReviews([record()]).get('t1')).toMatchObject({
      result: 'passed',
      note: '問題ありません',
    });
    expect(teamReviews([record({ reviewState: 'running' })]).size).toBe(0);
    expect(teamReviews([record({ reviewState: 'failed' })]).size).toBe(0);
    expect(teamReviews([record({ reports: ['途中の連絡'] })]).size).toBe(0);
    expect(
      teamReviews([record({ reviewState: 'failed', reports: [report('検査結果: 要修正')] })]).get(
        't1',
      )?.result,
    ).toBe('needs_fix');
    expect(teamReviews([record({ outdated: true })]).get('t1')?.result).toBe('outdated');
  });
});

async function assign(f: LimitedTeam, worker: number, extra: object = {}) {
  return (await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
    workerId: f.workers[worker]!,
    objective: 'ゲームを作る',
    doneCriteria: ['できている'],
    ...extra,
  })) as { ok: boolean; executionId: string; message?: string };
}

/** 担当が動き出すのを待ち、書き込みの仕事ならファイルを変えてから終える。 */
async function finish(f: LimitedTeam, worker: number, id: string, file?: string) {
  await soon(() => expect(f.runtime.isRunning(f.workers[worker]!)).toBe(true));
  if (file !== undefined)
    writeFileSync(join(f.runtime.inputs.at(-1)!.workspacePath!, file), `${id}\n`);
  f.runtime.finish(f.workers[worker]!);
  await soon(() => expect(f.state(id)).toBe('completed'));
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('別の担当の検査（DB）', () => {
    it('対象に結び付けて残し、対象の担当が書き直したら前の版にする', async () => {
      const f = await limitedTeam({ workers: 4, workspace: gitWorkspace() });
      const target = (await assign(f, 0, { access: 'workspace-write' })).executionId;
      expect(await assign(f, 1, { reviewOfExecutionId: target })).toMatchObject({
        ok: false,
        message: 'Only completed workspace-write work can be reviewed',
      });
      await finish(f, 0, target, 'game.txt');

      // 終わった担当には頼めない（自分の仕事の検査は、DB の側でも断る）。
      expect(await assign(f, 0, { reviewOfExecutionId: target })).toMatchObject({
        ok: false,
        message: 'Worker is not ready',
      });
      expect(
        await assign(f, 1, { access: 'workspace-write', reviewOfExecutionId: target }),
      ).toMatchObject({ ok: false, message: 'A review execution must be read-only' });
      // 断った時は、仕事も残らない。
      expect(f.detail().executions).toHaveLength(1);

      const review = (await assign(f, 1, { reviewOfExecutionId: target })).executionId;
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      expect(f.persistence.getTeamExecution(review).instruction.content).toContain('検査結果');
      expect(f.summary(target).review).toBeUndefined();
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.state(review)).toBe('completed'));
      // 結果の行が無い報告（偽の担当の「終わりました」）は、確認済みにしない。
      expect(f.summary(target).review).toBeUndefined();

      const [link] = f.persistence.listTeamExecutionReviews(f.teamId);
      expect(link).toMatchObject({
        targetExecutionId: target,
        reviewExecutionId: review,
        outdated: false,
      });
      expect(link!.reports).toHaveLength(1);

      // 別のファイルを変えた仕事では、前の版にしない。同じファイルなら前の版にする。
      const other = (await assign(f, 2, { access: 'workspace-write' })).executionId;
      await finish(f, 2, other, 'more.txt');
      expect(f.persistence.listTeamExecutionReviews(f.teamId)[0]!.outdated).toBe(false);
      const redo = (await assign(f, 3, { access: 'workspace-write' })).executionId;
      await finish(f, 3, redo, 'game.txt');
      expect(f.persistence.listTeamExecutionReviews(f.teamId)[0]!.outdated).toBe(true);
    }, 120_000);

    it('Git でない作業場所でも、同じファイルを書き直したら前の版にする', async () => {
      gitWorkspace(); // Git の設定の差し替えだけに使う。
      const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'sprint-coder-review-')));
      try {
        writeFileSync(join(workspace, 'README.md'), 'base\n');
        const f = await limitedTeam({ workers: 4, workspace, project: true });
        const target = (await assign(f, 0, { access: 'workspace-write' })).executionId;
        await finish(f, 0, target, 'game.txt');
        const review = (await assign(f, 1, { reviewOfExecutionId: target })).executionId;
        await finish(f, 1, review);

        const other = (await assign(f, 2, { access: 'workspace-write' })).executionId;
        await finish(f, 2, other, 'more.txt');
        expect(f.persistence.listTeamExecutionReviews(f.teamId)[0]!.outdated).toBe(false);
        const redo = (await assign(f, 3, { access: 'workspace-write' })).executionId;
        await finish(f, 3, redo, 'game.txt');
        expect(f.persistence.listTeamExecutionReviews(f.teamId)[0]!.outdated).toBe(true);
      } finally {
        rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }, 150_000);
  });
else
  describe('別の担当の検査 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-review.test.ts', 400_000);
      expect(result.passed, result.output).toBe(true);
    }, 420_000);
  });
