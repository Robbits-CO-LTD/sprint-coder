import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from './context-ledger';
import {
  BUILTIN_TEAM_SKILL_CONTENT,
  BUILTIN_TEAM_SKILL_DIGEST,
  BUILTIN_TEAM_SKILL_FRAGMENT_ID,
} from './team-skill';
import { TEAM_ASSIGN_TASK_TOOL, TEAM_TOOL_DESCRIPTIONS, TEAM_TOOLS } from './team-tools';
import {
  TEAM_MCP_SERVER_SOURCE,
  TEAM_MCP_TOOL_NAMES,
} from '../runtime-host/team-mcp-server-source';

// The Leader's guidance is a promise about an API, and it is written by hand while the API is
// generated from `TEAM_TOOLS`. Nothing makes the two agree, so they drift: a tool gets renamed, an
// argument is added, a tool is registered and never documented — and the guidance keeps confidently
// describing the version that used to exist. The Leader then calls a tool that is not there, or
// passes a field the schema rejects, and the failure surfaces as a confused model rather than as a
// broken build.
//
// These tests are that missing link. They do not review the prose; they check the claims in it that
// can be checked mechanically, so drift fails here instead of at runtime.

/** Model-facing names, which is what the guidance can legitimately mention. */
const REGISTERED_TOOL_NAMES = TEAM_TOOLS.map((tool) => tool.providerName);

/**
 * Registered tools the guidance deliberately does not walk the Leader through.
 *
 * Every registered tool is advertised over the MCP bridge, so the Leader can already see and call
 * these two; leaving them out of the guidance withholds nothing, it only declines to teach them.
 * That is the point. Both are lower-level alternatives to steps the guidance does teach —
 * `team_wait_events` polls where `team_wait_reports` waits for terminal reports, and
 * `team_send_to_worker` messages a Worker mid-task where `team_assign_task` states the whole job up
 * front — and describing them inline invites their use as substitutes for the sequence that makes
 * completion legible. Adding a name here should be as considered as documenting it.
 */
const INTENTIONALLY_UNDOCUMENTED = new Set([
  // 送信元の Agent が決まっている Manager・Worker だけに渡す道具。Leader には渡していない。
  'team_read_messages',
  'team_send_message',
  'team_send_to_worker',
  'team_wait_events',
]);

/**
 * A ceiling, not a target. The guidance is injected into every Team turn, so growth is paid on each
 * one; the number is loose enough that ordinary edits pass and tight enough that a doubling does
 * not slip through unnoticed.
 */
const GUIDANCE_TOKEN_BUDGET = 1_300;

describe('Leader guidance names only tools that exist', () => {
  it('publishes every registered Team tool through the real Leader MCP', () => {
    const published = new Set<string>(TEAM_MCP_TOOL_NAMES);
    expect(REGISTERED_TOOL_NAMES.filter((name) => !published.has(name))).toEqual([]);
  });

  it('mentions no tool that is not registered', () => {
    const mentioned = [...new Set(BUILTIN_TEAM_SKILL_CONTENT.match(/\bteam_[a-z_]+\b/g) ?? [])];
    expect(mentioned.length).toBeGreaterThan(0);
    expect(mentioned.filter((name) => !REGISTERED_TOOL_NAMES.includes(name))).toEqual([]);
  });

  it('documents every registered tool that is not knowingly left out', () => {
    const undocumented = REGISTERED_TOOL_NAMES.filter(
      (name) => !BUILTIN_TEAM_SKILL_CONTENT.includes(name),
    );
    expect(undocumented.slice().sort()).toEqual([...INTENTIONALLY_UNDOCUMENTED].slice().sort());
  });

  it('keeps every listed exemption pointing at a tool that still exists', () => {
    for (const name of INTENTIONALLY_UNDOCUMENTED) expect(REGISTERED_TOOL_NAMES).toContain(name);
  });

  it('tells the Leader how to end a Worker, since nothing else in the sequence can', () => {
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('team_stop_worker');
    // Stopping must not become a way to declare the work finished.
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('completedとして報告しない');
  });
});

describe('Leader guidance describes the real assign-task arguments', () => {
  // The guidance tells the Leader that `team_assign_task` takes these and nothing else, and
  // that everything else belongs in the objective text. That sentence is only safe while it matches
  // the schema the call is validated against.
  const schema = TEAM_ASSIGN_TASK_TOOL.inputSchema as {
    properties: Record<string, unknown>;
    required: readonly string[];
  };

  it('names exactly the accepted arguments', () => {
    const promised = [
      'workerId',
      'objective',
      'doneCriteria',
      'access',
      'expectedMinutes',
      'dependsOn',
      'exclusive',
      'reviewOfExecutionId',
      'revisedApproach',
    ];
    expect(Object.keys(schema.properties).slice().sort()).toEqual(promised.slice().sort());
    for (const argument of promised)
      expect(BUILTIN_TEAM_SKILL_CONTENT).toContain(`\`${argument}\``);
  });

  it('rejects the extra fields the guidance tells the Leader not to send', () => {
    expect(
      (TEAM_ASSIGN_TASK_TOOL.inputSchema as { additionalProperties: boolean }).additionalProperties,
    ).toBe(false);
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('追加フィールドにせず');
  });

  it('requires a leaf or delegated child file change for workspace-write (issues #550, #910)', () => {
    // A Manager may satisfy its write assignment through its completed write child. Pure
    // inspection still starts read-only; neither path may report a write with no file change.
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain(
      'workspace-writeはファイルを変えることが完了条件の作業に付ける',
    );
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain(
      'leafは自身の変更が必要だが、Managerはその実行で割り当てた子のworkspace-write作業がcompletedなら、自身の変更なしでもこの条件を満たせる',
    );
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('自身も子もファイルを変えなければ失敗になる');
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain(
      'まずread-onlyで確認し、変更が必要と分かってからworkspace-writeで割り当て直す',
    );
  });
});

describe('what a Worker cannot do is told before work is assigned', () => {
  it('says so in the guidance and in every assigning tool, for both kinds of Leader', () => {
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('担当はファイルの読み書きと検索しかできず');
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('統合の後に自分で行う');
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('worker-unverified-criteria');
    for (const name of ['team_assign_task', 'team_assign_tasks', 'team_assign_mission'])
      expect(TEAM_TOOL_DESCRIPTIONS[name]).toContain('コマンド（構文検査・テスト・ビルド）');
    expect(TEAM_MCP_SERVER_SOURCE.match(/they cannot run commands/gu)).toHaveLength(3);
    // A Worker given desktop control can check a screen, and the Leader is told to have it do so.
    for (const name of ['team_assign_task', 'team_assign_tasks', 'team_assign_mission'])
      expect(TEAM_TOOL_DESCRIPTIONS[name]).toContain('デスクトップ操作を渡した担当を除く');
    expect(TEAM_MCP_SERVER_SOURCE.match(/unless given desktop control/gu)).toHaveLength(3);
  });
});

describe('Leader guidance stays within its budget and its digest stays honest', () => {
  it('uses explicit decision, recovery, completion, and reporting sections', () => {
    for (const heading of ['# 判断', '# 実行フロー', '# 復旧', '# 完了ゲート', '# 最終報告'])
      expect(BUILTIN_TEAM_SKILL_CONTENT).toContain(heading);
  });

  it('fits the per-turn token budget', () => {
    expect(estimateTokens(BUILTIN_TEAM_SKILL_CONTENT)).toBeLessThanOrEqual(GUIDANCE_TOKEN_BUDGET);
  });

  it('publishes a digest of the content it actually ships', () => {
    expect(BUILTIN_TEAM_SKILL_DIGEST).toBe(
      createHash('sha256').update(BUILTIN_TEAM_SKILL_CONTENT).digest('hex'),
    );
  });

  it('binds the fragment identity to that digest, so edited guidance cannot pass as accepted', () => {
    expect(BUILTIN_TEAM_SKILL_FRAGMENT_ID).toContain(BUILTIN_TEAM_SKILL_DIGEST);
  });
});
