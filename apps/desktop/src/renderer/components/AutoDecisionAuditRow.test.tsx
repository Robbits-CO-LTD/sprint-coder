// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutoPermissionDecision } from '../types/sprint-coder';
import { COMMAND_REVIEW_REASONS } from '@sprint-coder/contracts';
import type { CommandCardState } from '../store/appStore';
import { useAppStore } from '../store/appStore';
import { AutoDecisionAuditGroup, AutoDecisionAuditRow } from './AutoDecisionAuditRow';

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ commandsByTask: {} });
});

const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function commandOf(
  index: number,
  line: string,
  over: Partial<CommandCardState['command']> = {},
): CommandCardState {
  return {
    command: {
      id: `command-${index}`,
      taskId: 'task-1',
      turnId: 'turn-1',
      callId: `call-${index}`,
      specDigest: 'd'.repeat(64),
      executable: POWERSHELL,
      argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', line],
      cwd: 'C:\\work',
      envDelta: {},
      purpose: 'fixture',
      risk: 'high',
      state: 'canceled',
      pid: null,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt: '2026-10-18T00:00:00.000Z',
      startedAt: null,
      finishedAt: '2026-10-18T00:00:01.000Z',
      ...over,
    },
    tail: { lines: [], lastOutputSeq: 0 },
  };
}

function reviewed(
  index: number,
  kind: AutoPermissionDecision['decision'],
  reason: string,
): AutoPermissionDecision {
  return { ...decision(index, kind), reason, templateVersion: 'command-review-v1' };
}

function decision(index: number, kind: AutoPermissionDecision['decision']): AutoPermissionDecision {
  return {
    id: `auto-${index}`,
    taskId: 'task-1',
    turnId: 'turn-1',
    callId: `call-${index}`,
    reviewRequestId: `review-${index}`,
    capability: 'shell.execute',
    source: 'reviewer',
    decision: kind,
    outcome: kind,
    reason: `reason ${index}`,
    risk: 'low',
    model: 'fixture',
    templateVersion: '1',
    requestFingerprint: 'f'.repeat(64),
    executionSpecDigest: 'd'.repeat(64),
    inputDigest: 'e'.repeat(64),
    policyEpoch: 0,
    createdAt: '2026-10-18T00:00:00.000Z',
  };
}

function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    root,
    summary: () => container.querySelector('[data-testid="auto-decision-summary"]'),
    rows: () => [...container.querySelectorAll('[data-testid="auto-decision-audit"]')],
    dispose: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it('summarizes a Turn of Auto decisions and renders the rows only while open (issue #863)', () => {
  const view = mount();
  const decisions = [decision(1, 'allow'), decision(2, 'allow'), decision(3, 'deny')];

  act(() =>
    view.root.render(
      <AutoDecisionAuditGroup onExpand={() => {}} decisions={decisions} tally={null} />,
    ),
  );
  expect(view.summary()?.textContent).toContain('Auto');
  expect(view.summary()?.textContent).toContain('自動許可 2件 · 拒否 1件');
  expect(view.summary()?.textContent).not.toContain('省略');
  expect(view.summary()?.getAttribute('aria-label')).toBe('Auto判定 3件。自動許可 2件 · 拒否 1件');
  expect(view.rows()).toHaveLength(0);

  const details = view.container.querySelector('details')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  expect(view.rows()).toHaveLength(3);
  expect(view.rows()[2]?.textContent).toContain('拒否');
  expect(view.rows()[2]?.textContent).toContain('shell.execute');

  act(() =>
    view.root.render(<AutoDecisionAuditGroup onExpand={() => {}} decisions={[]} tally={null} />),
  );
  expect(view.container.querySelector('[data-testid="auto-decision-group"]')).toBeNull();
  view.dispose();
});

it('counts from the Turn tally and says how many rows are not shown', () => {
  const view = mount();
  act(() =>
    view.root.render(
      <AutoDecisionAuditGroup
        onExpand={() => {}}
        decisions={[decision(1, 'allow'), decision(2, 'deny')]}
        tally={{ allow: 250, allowOnce: 0, deny: 3 }}
      />,
    ),
  );
  expect(view.summary()?.textContent).toContain('自動許可 250件 · 拒否 3件');
  expect(view.summary()?.textContent).toContain('251件は省略、最新2件を表示');
  expect(view.summary()?.getAttribute('aria-label')).toBe(
    'Auto判定 253件。自動許可 250件 · 拒否 3件（251件は省略、最新2件を表示）',
  );
  view.dispose();
});

it('keeps the summary of a Turn whose rows were all pushed out of memory', () => {
  const view = mount();
  act(() =>
    view.root.render(
      <AutoDecisionAuditGroup
        onExpand={() => {}}
        decisions={[]}
        tally={{ allow: 0, allowOnce: 1, deny: 2 }}
      />,
    ),
  );
  expect(view.container.querySelector('[data-testid="auto-decision-group"]')).not.toBeNull();
  expect(view.summary()?.textContent).toContain('今回のみ許可 1件 · 拒否 2件');
  expect(view.summary()?.getAttribute('aria-label')).toBe(
    'Auto判定 3件。今回のみ許可 1件 · 拒否 2件（3件は省略）',
  );
  view.dispose();
});

it('tells the Timeline when the reader opens the group, and only then', () => {
  const view = mount();
  const onExpand = vi.fn();
  act(() =>
    view.root.render(
      <AutoDecisionAuditGroup
        decisions={[decision(1, 'allow')]}
        tally={null}
        onExpand={onExpand}
      />,
    ),
  );
  const details = view.container.querySelector('details')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  expect(onExpand).toHaveBeenCalledTimes(1);
  act(() => {
    details.open = false;
    details.dispatchEvent(new Event('toggle'));
  });
  expect(onExpand).toHaveBeenCalledTimes(1);
  view.dispose();
});

function openGroup(view: ReturnType<typeof mount>, decisions: AutoPermissionDecision[]) {
  act(() =>
    view.root.render(
      <AutoDecisionAuditGroup onExpand={() => {}} decisions={decisions} tally={null} />,
    ),
  );
  const details = view.container.querySelector('details')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
}

it('says what the command review concluded in plain words, beside the command of the same call', () => {
  useAppStore.setState({
    commandsByTask: {
      'task-1': [
        commandOf(1, 'git push origin main', {
          state: 'exited',
          exitCode: 0,
          startedAt: '2026-10-18T00:00:00.500Z',
        }),
        commandOf(2, 'gh release create v1'),
      ],
    },
  });
  const view = mount();
  openGroup(view, [
    reviewed(1, 'allow_once', 'command_allow_requested'),
    reviewed(2, 'deny', 'command_redirect_publish'),
  ]);
  const [allowed, refused] = view.rows();
  expect(allowed?.textContent).toContain('AI が許可: あなたが頼んだ操作');
  expect(allowed?.querySelector('code')?.textContent).toBe('git push origin main');
  expect(allowed?.textContent).not.toContain('始まりませんでした');
  expect(refused?.textContent).toContain('実行せず: 頼まれたと確かめられない公開や送信');
  expect(refused?.querySelector('code')?.textContent).toBe('gh release create v1');
  for (const row of view.rows()) {
    expect(row.textContent).not.toContain('command_');
    expect(row.textContent).not.toContain('shell.execute');
  }
  view.dispose();
});

it('leaves the command out when no record of the same call and Turn is at hand', () => {
  useAppStore.setState({
    commandsByTask: { 'task-1': [commandOf(1, 'git push', { turnId: 'turn-0' })] },
  });
  const view = mount();
  openGroup(view, [
    reviewed(1, 'deny', 'command_redirect_publish'),
    reviewed(2, 'deny', 'reviewer_timeout'),
  ]);
  expect(view.rows()[0]?.textContent).toBe('Auto実行せず: 頼まれたと確かめられない公開や送信');
  expect(view.rows()[1]?.textContent).toBe('Auto実行せず: AI の審査が時間内に終わらなかった');
  expect(view.container.querySelector('[data-testid="auto-decision-command"]')).toBeNull();
  view.dispose();
});

it('says so when an allowed command was stopped before its process started', () => {
  useAppStore.setState({
    commandsByTask: { 'task-1': [commandOf(1, 'npm run e2e', { state: 'failed' })] },
  });
  const view = mount();
  openGroup(view, [reviewed(1, 'allow_once', 'command_allow_local')]);
  expect(view.rows()[0]?.textContent).toContain('AI が許可: 依頼の作業に必要な操作');
  expect(view.rows()[0]?.textContent).toContain('このコマンドは始まりませんでした');
  view.dispose();
});

it('shortens a very long command and shows an argv that is not a shell line as it is', () => {
  useAppStore.setState({
    commandsByTask: {
      'task-1': [
        commandOf(1, `echo ${'x'.repeat(5_000)}`),
        commandOf(2, '', { executable: '/usr/bin/git', argv: ['push', 'origin'] }),
      ],
    },
  });
  const view = mount();
  openGroup(view, [
    reviewed(1, 'deny', 'command_redirect_unclear'),
    reviewed(2, 'deny', 'command_redirect_publish'),
  ]);
  const [long, argv] = view.rows().map((row) => row.querySelector('code')?.textContent ?? '');
  expect(long).toHaveLength(241);
  expect(long?.endsWith('…')).toBe(true);
  expect(argv).toBe('["/usr/bin/git","push","origin"]');
  view.dispose();
});

it('has words for every reason of the command review and the refusals around it', () => {
  const view = mount();
  const reasons = [
    ...COMMAND_REVIEW_REASONS,
    'reviewer_timeout',
    'reviewer_model_failure',
    'reviewer_schema_failure',
    'protected_read_use_command',
    'stdin_escalated_unavailable',
  ];
  for (const reason of reasons) {
    const kind = reason.startsWith('command_allow_') ? 'allow_once' : 'deny';
    act(() => view.root.render(<AutoDecisionAuditRow decision={reviewed(1, kind, reason)} />));
    const text = view.rows()[0]?.textContent ?? '';
    expect(text.startsWith(kind === 'deny' ? 'Auto実行せず: ' : 'AutoAI が許可: '), reason).toBe(
      true,
    );
    expect(text, reason).not.toContain(reason);
  }
  view.dispose();
});

it('never words a refusal as allowed, and keeps the code of a reason it does not know', () => {
  const view = mount();
  act(() =>
    view.root.render(
      <AutoDecisionAuditRow decision={reviewed(1, 'deny', 'command_allow_requested')} />,
    ),
  );
  expect(view.rows()[0]?.textContent).not.toContain('AI が許可');
  expect(view.rows()[0]?.textContent).toContain('拒否');
  act(() =>
    view.root.render(
      <AutoDecisionAuditRow decision={reviewed(1, 'allow_once', 'command_redirect_publish')} />,
    ),
  );
  expect(view.rows()[0]?.textContent).not.toContain('実行せず');
  expect(view.rows()[0]?.textContent).toContain('command_redirect_publish');
  act(() =>
    view.root.render(<AutoDecisionAuditRow decision={decision(1, 'allow')} command={undefined} />),
  );
  expect(view.rows()[0]?.textContent).toBe('Auto自動許可shell.executeallowreason 1');
  view.dispose();
});
