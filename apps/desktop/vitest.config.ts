import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { configDefaults, defineConfig } from 'vitest/config';

// Slow-file seconds from Windows CI run 43436599423 (the Electron bridge suites from run
// 37307810511; CI runs their groups apart from the weighted shards). These are placement hints,
// never a test allowlist: every new file receives a positive default weight.
const windowsSeconds: Readonly<Record<string, number>> = {
  'src/main/approval-coordinator.test.ts': 11,
  'src/main/command-runner.test.ts': 75,
  'src/main/edit-saga-native-integration.test.ts': 30,
  'src/main/graph-mission-persistence.test.ts': 209,
  'src/main/graph-mission-whole-root.test.ts': 35,
  'src/main/graph-workspace-review.test.ts': 21,
  'src/main/grok-persistence.test.ts': 7,
  'src/main/ipc.test.ts': 5,
  'src/main/managed-command-sessions.test.ts': 5,
  'src/main/managed-command-tools.test.ts': 19,
  'src/main/native-safe-fs.test.ts': 18,
  'src/main/persistence-recovery.test.ts': 19,
  'src/main/persistence.test.ts': 102,
  'src/main/project-persistence.test.ts': 17,
  'src/main/provider-egress.test.ts': 15,
  'src/main/safe-git-autocrlf.test.ts': 18,
  'src/main/sandbox-node-pipe-guard.integration.test.ts': 20,
  'src/main/team-coordinator-persistence.test.ts': 8,
  'src/main/team-coordinator.test.ts': 273,
  'src/main/team-execution-persistence.test.ts': 11,
  'src/main/team-mcp-bridge.test.ts': 12,
  'src/main/team-scenario.test.ts': 9,
  'src/main/team-tools-desktop.test.ts': 56,
  'src/main/team-tools-execute.test.ts': 12,
  'src/main/team-tools.test.ts': 17,
  'src/main/team-worker-desktop-side-effect.test.ts': 6,
  'src/main/team-worker-desktop-wait.test.ts': 5,
  'src/main/team-worker-runtime.test.ts': 6,
  'src/main/windows-process-job.test.ts': 5,
  'src/main/windows-sandbox-shell.integration.test.ts': 35,
  'src/main/worker-worktree-path.test.ts': 5,
  'src/main/worker-worktree.test.ts': 104,
  'src/renderer/components/SetupWizard.interaction.test.tsx': 10,
  'src/runtime-host/grok-adapter.test.ts': 73,
};

// macOS placement hints from run37479256028 attempt2; unknown files remain included.
const macSeconds: Readonly<Record<string, number>> = {
  'src/main/persistence.test.ts': 82,
  'src/main/worker-worktree.test.ts': 34,
  'src/main/graph-mission-whole-root.test.ts': 29,
  'src/main/persistence-recovery.test.ts': 28,
  'src/main/team-tools.test.ts': 20,
  'src/main/command-runner.test.ts': 14,
  'src/main/team-scenario.test.ts': 12,
  'src/main/provider-egress.test.ts': 11,
  'src/main/edit-saga-native-integration.test.ts': 9,
  'src/main/graph-workspace-review.test.ts': 8,
  'src/runtime-host/grok-adapter.test.ts': 8,
  'src/main/team-execution-persistence.test.ts': 8,
  'src/main/grok-persistence.test.ts': 7,
  'src/main/user-file-save-saga.test.ts': 7,
  'src/main/team-persistence.test.ts': 7,
  'src/main/team-tools-execute.test.ts': 7,
  'src/main/project-persistence.test.ts': 6,
  'src/main/team-coordinator-persistence.test.ts': 6,
  'src/main/team-worker-runtime.test.ts': 5,
};

function partitionWeightedTests<T extends { moduleId: string }>(
  files: readonly T[],
  root: string,
  count: number,
  secondsByPath: Readonly<Record<string, number>>,
): T[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error('Invalid CI shard count');
  const groups = Array.from({ length: count }, () => [] as T[]);
  const loads = Array.from({ length: count }, () => 0);
  const weighted = files.map((file) => {
    const path = relative(root, file.moduleId).replaceAll('\\', '/');
    return { file, path, seconds: secondsByPath[path] ?? 1 };
  });
  weighted.sort(
    (a, b) => b.seconds - a.seconds || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  for (const { file, seconds } of weighted) {
    let target = 0;
    for (let index = 1; index < count; index++) {
      if (loads[index]! < loads[target]!) target = index;
    }
    groups[target]!.push(file);
    loads[target]! += seconds;
  }
  return groups;
}

export function partitionWindowsTests<T extends { moduleId: string }>(
  files: readonly T[],
  root: string,
  count: number,
): T[][] {
  return partitionWeightedTests(files, root, count, windowsSeconds);
}

export function partitionMacTests<T extends { moduleId: string }>(
  files: readonly T[],
  root: string,
  count: number,
): T[][] {
  return partitionWeightedTests(files, root, count, macSeconds);
}

export class WindowsCiSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const group = partitionWindowsTests(files, this.ctx.config.root, shard.count)[shard.index - 1];
    if (!group) throw new Error('Invalid CI shard index');
    return group;
  }
}

export class MacCiSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const group = partitionMacTests(files, this.ctx.config.root, shard.count)[shard.index - 1];
    if (!group) throw new Error('Invalid CI shard index');
    return group;
  }
}

export function ciSequencer(platform: NodeJS.Platform, ci: string | undefined) {
  if (ci !== 'true') return undefined;
  if (platform === 'win32') return WindowsCiSequencer;
  if (platform === 'darwin') return MacCiSequencer;
  return undefined;
}

const sequencer = ciSequencer(process.platform, process.env.CI);

// Keep integration deadlines and Windows process concurrency consistent across local and CI runs.
//
// Vitest's default 5s per-test timeout is written for pure unit tests. A large part of this
// suite is not that: specs open real SQLite databases, spawn child processes, and drive the
// ToolBroker end to end. On a 2-CPU GitHub runner those routinely take longer than 5s while
// still being perfectly healthy — Team tool tests that start several sequential workers timed out
// in CI while passing locally in well under a second.
//
// Raising the ceiling does not weaken any assertion; it only stops the runner from calling a
// slow-but-correct test a failure. It stays bounded so a genuinely hung test still fails rather
// than running until the job's own limit. Specs that legitimately need longer — the Electron ABI
// bridge ones, which re-run whole suites inside a spawned Electron — keep their own larger
// explicit timeouts (35s / 65s), which take precedence over this default.
export default defineConfig({
  test: {
    // The desktop-control source kept in this repository carries its own upstream tests (Cargo
    // and a browser script), which are not part of this suite.
    exclude: [...configDefaults.exclude, 'desktop-control/**'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // The Windows suite launches real Electron, PowerShell, cmd, Git, and SQLite child processes.
    // Letting Vitest derive a larger worker count from the host causes those processes to contend
    // until otherwise healthy ACL checks hit their bounded deadline on two-core CI runners. Keep
    // one worker on Windows so PowerShell-backed ACL tests still run as part of the complete suite
    // without competing hosts; other platforms retain Vitest's automatic worker count.
    ...(process.platform === 'win32' ? { maxWorkers: 1 } : {}),
    ...(sequencer ? { sequence: { sequencer } } : {}),
  },
});
