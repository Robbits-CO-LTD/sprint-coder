import { TEAM_AUTO_CONTINUE_REQUEST } from '@sprint-coder/contracts';
import { describe, expect, it } from 'vitest';
import { githubSkillRequest, previousGithubSkillBatch } from './github-skill-import';
import { teamAutoContinueGuidance } from './team-auto-continue-guidance';
import { BUILTIN_TEAM_SKILL_CONTENT } from './team-skill';
import {
  isTeamScenarioInput,
  MANAGER_MCP_SYSTEM_PROMPT,
  requiresTeamWorkersInput,
} from './team-tools';

describe('自動の続きの文', () => {
  it('通常の失敗と同じ行で、利用者が止めた相手だけを頼み直さないよう伝える', () => {
    const text = teamAutoContinueGuidance([], 0, [], [], undefined, [
      { id: 'w', waitsFor: 'b', endedAs: 'failed', stoppedIds: ['a', 'c'] },
      { id: 'x', waitsFor: 'd', endedAs: 'canceled', stoppedByUser: true },
      { id: 'y', waitsFor: 'e', endedAs: 'failed' },
    ]);
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        '- w: 待っていた b が failed（利用者が止めた a、c は頼み直さない）',
        '- x: 待っていた d が canceled（利用者が止めた作業。頼み直さない）',
        '- y: 待っていた e が failed',
      ]),
    );
  });

  it('10. 固定文は、担当の採用を必須にする依頼にも、Skill の取り込みにも当たらない', () => {
    expect(requiresTeamWorkersInput(TEAM_AUTO_CONTINUE_REQUEST)).toBe(false);
    expect(isTeamScenarioInput(TEAM_AUTO_CONTINUE_REQUEST)).toBe(false);
    const repository = 'https://github.com/owner/skills を入れて';
    expect(
      githubSkillRequest(
        TEAM_AUTO_CONTINUE_REQUEST,
        () => repository,
        () => repository,
      ),
    ).toBeNull();
    expect(
      previousGithubSkillBatch(TEAM_AUTO_CONTINUE_REQUEST, () => [
        { author: 'assistant', content: 'Skill\n- `one`\n- `two`', turnId: 'turn' },
      ]),
    ).toBeNull();
  });

  it('文脈は件数・ID・状態だけで、多すぎる実行は件数にまとめる', () => {
    const text = teamAutoContinueGuidance(
      Array.from({ length: 45 }, (_, index) => ({
        id: `execution-${String(index)}`,
        state: index === 0 ? ('waiting_resume' as const) : ('completed' as const),
      })),
    );
    expect(text).toContain('完了 44件、失敗 0件、再開待ち 1件');
    expect(text).toContain('- execution-0: waiting_resume');
    expect(text).toContain('- ほか 5件');
    expect(text).not.toContain('execution-44');
  });

  it('未確認のまま終わった条件は、件数だけを並べ、確かめるまで完了と言わせない', () => {
    expect(teamAutoContinueGuidance([{ id: 'a', state: 'completed' }])).not.toContain('未確認');
    const text = teamAutoContinueGuidance([], 0, [], [{ id: 'execution-a', count: 2 }]);
    expect(text).toContain('- execution-a: 未確認 2件');
    expect(text).toContain('確かめて通るまで「完了」と言わない');
  });

  it('Leader の手順は渡していない道具を案内せず、Manager の手順には残る', () => {
    expect(BUILTIN_TEAM_SKILL_CONTENT).not.toMatch(/team_send_message|team_read_messages/u);
    expect(MANAGER_MCP_SYSTEM_PROMPT).toContain('team_send_message');
    expect(MANAGER_MCP_SYSTEM_PROMPT).toContain('team_read_messages');
    expect(BUILTIN_TEAM_SKILL_CONTENT).toContain('アプリからの自動の連絡です');
    expect(TEAM_AUTO_CONTINUE_REQUEST).toContain('アプリからの自動の連絡です');
  });
});
