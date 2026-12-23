import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TEAM_LIMITS, TEAM_REPEAT_LIMIT } from '@sprint-coder/domain';
import { ProviderWorkspaceTools } from './provider-workspace-tools';
import { TeamRepeatGuard } from './team-repeat-guard';

const committed = (path: string) => ({ rootId: 'r', path, sagaId: path, state: 'committed' });
const read = (path: string) => ({ name: 'read_file', input: { path } });
const patch = { name: 'apply_patch', input: { path: 'a.ts', edits: [{ oldText: 'x' }] } };
const refused = new Error('oldText was not found');
const command = { name: 'exec_command', input: { command: 'npm test' } };

/** `step` を `count` 回くり返し、止まった回を返す。止まらなければ `null`。 */
function stoppedAt(count: number, step: (guard: TeamRepeatGuard, turn: number) => boolean) {
  const guard = new TeamRepeatGuard();
  for (let turn = 1; turn <= count; turn += 1) if (step(guard, turn)) return turn;
  return null;
}

describe('同じ操作の繰り返し', () => {
  it('既定は、直近 30 回のうち 8 回', () => {
    expect(TEAM_REPEAT_LIMIT).toEqual({ window: 30, times: 8 });
    expect(TEAM_REPEAT_LIMIT.times).toBeLessThan(DEFAULT_TEAM_LIMITS.work.toolCalls);
  });

  it('同じ引数で同じ結果・同じ失敗が 8 回続いたら止まる', () => {
    expect(stoppedAt(20, (guard) => guard.observe(read('a.ts'), { content: 'a' }))).toBe(8);
    expect(stoppedAt(20, (guard) => guard.observe(patch, refused))).toBe(8);
  });

  it('いくつかの操作を順番に回っていても止まる', () => {
    const turn = stoppedAt(20, (guard) => {
      guard.observe({ name: 'update_plan', input: { items: [Math.random()] } }, {});
      guard.observe(read('a.ts'), { content: 'a' });
      return guard.observe(patch, refused);
    });
    expect(turn).toBe(8);
  });

  it('毎回変わる版の印だけが違う時は、同じ操作と見る', () => {
    const revision = (tokenId: number) => ({ version: 1, tokenId: String(tokenId) });
    const operations = (turn: number) => [{ kind: 'update', path: 'a', revision: revision(turn) }];
    const turn = stoppedAt(20, (guard, turn) => {
      guard.observe(read('a.ts'), { content: 'a', revision: revision(turn) });
      return guard.observe(
        { name: 'apply_patch', input: { operations: operations(turn) } },
        refused,
      );
    });
    expect(turn).toBe(8);
  });

  it('引数か結果が違えば、同じ操作と見ない', () => {
    expect(
      stoppedAt(100, (guard, n) => guard.observe(read(`${n}.ts`), { content: '' })),
    ).toBeNull();
    expect(stoppedAt(100, (guard, n) => guard.observe(read('a.ts'), { content: n }))).toBeNull();
    const lines = (n: number) => ({ name: 'read_file', input: { path: 'big.ts', lineStart: n } });
    expect(stoppedAt(100, (guard, n) => guard.observe(lines(n), { content: '' }))).toBeNull();
  });

  it('普通の開発の流れでは止まらない', () => {
    // 試験 → 修正 → 同じ試験。
    expect(
      stoppedAt(50, (guard, turn) =>
        [
          guard.observe(command, { exitCode: 1, stdout: '1 failed' }),
          guard.observe(read('a.ts'), { content: 'a' }),
          guard.observe(patch, committed(String(turn))),
        ].includes(true),
      ),
    ).toBeNull();
    // 直すたびに読み直すが、読む所は変わっていない。
    expect(
      stoppedAt(50, (guard, turn) => {
        guard.observe(patch, committed(String(turn)));
        return guard.observe(read('types.ts'), { content: 'same' });
      }),
    ).toBeNull();
    // ほかの物を調べながら、同じファイルを何度も読む。
    expect(
      stoppedAt(50, (guard, turn) => {
        guard.observe(read(`part-${turn}.ts`), { content: String(turn) });
        return guard.observe(read('types.ts'), { content: 'same' });
      }),
    ).toBeNull();
  });

  it('待つ・状態を見る・画面を操作する道具は数えず、間にあれば数え直す', () => {
    for (const name of [
      'team_wait_reports',
      'team_wait_events',
      'team_get_status',
      'team_read_messages',
      'poll_command',
      'exec_command',
    ]) {
      const wait = { name, input: {} };
      expect(stoppedAt(100, (guard) => guard.observe(wait, { same: true }))).toBeNull();
      expect(
        stoppedAt(100, (guard) => {
          guard.observe(wait, { same: true });
          return guard.observe(read('status.json'), { content: 'まだ' });
        }),
      ).toBeNull();
    }
  });

  it('持つのは要約値だけ。要約できない結果では止めない', () => {
    const guard = new TeamRepeatGuard();
    guard.observe(read('secret-path.ts'), { content: 'secret-content' });
    expect(JSON.stringify(guard)).not.toContain('secret');
    const loop: { self?: unknown } = {};
    loop.self = loop;
    expect(stoppedAt(20, (guard) => guard.observe(read('a.ts'), loop))).toBeNull();
  });

  it('本物のファイルの道具でも、変わっていなければ同じ、変われば別と分かる', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sprint-coder-repeat-')));
    const context = { taskId: 't', turnId: 'u', workspaceId: 'w', policyEpoch: 1 };
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => ({
        source: 'task',
        projectId: null,
        primaryRootId: 'r',
        roots: [{ rootId: 'r', path: root, label: 'R', role: 'primary', status: 'available' }],
        digest: 'a'.repeat(64),
      }),
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
    });
    try {
      await writeFile(join(root, 'a.txt'), 'one\n');
      tools.startTurn(context, 'ollama');
      let calls = 0;
      const run = async (guard: TeamRepeatGuard, name: string, input: unknown) => {
        const outcome = await tools.broker
          .dispatch({ ...context, callId: `c${++calls}`, providerName: name, input })
          .catch((error: unknown) => error);
        return { outcome, stopped: guard.observe({ name, input }, outcome) };
      };
      for (const [name, input] of [
        ['read_file', { path: 'a.txt' }],
        ['read_file', { path: 'missing.txt' }],
        ['list_workspace', {}],
        ['search_workspace', { query: 'one' }],
      ] as const) {
        const guard = new TeamRepeatGuard();
        const stops = [];
        for (let turn = 0; turn < 8; turn += 1) stops.push((await run(guard, name, input)).stopped);
        expect(stops, name).toEqual([...Array<boolean>(7).fill(false), true]);
      }
      const guard = new TeamRepeatGuard();
      for (let turn = 0; turn < 12; turn += 1) {
        await writeFile(join(root, 'a.txt'), `${turn}\n`);
        const { outcome, stopped } = await run(guard, 'read_file', { path: 'a.txt' });
        expect(outcome).toMatchObject({ content: `${turn}\n` });
        expect(stopped).toBe(false);
      }
    } finally {
      await tools.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
