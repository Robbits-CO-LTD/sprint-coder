import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  accessSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdtempSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { PublicError, RuntimeWriteScope } from '@sprint-coder/contracts';
import type { CodexModelOption } from '@sprint-coder/contracts';
import { codexModelOptionSchema } from '@sprint-coder/contracts';
import type { ToolCatalogSnapshot } from '@sprint-coder/domain';
import desktopPackage from '../../package.json';
import {
  ClaudeAuthenticationError,
  ClaudeCapabilityViolationError,
  ClaudeJsonlNormalizer,
  ClaudeRateLimitError,
  type ClaudeExpectedCapabilities,
} from './claude-normalizer';
import type {
  RuntimeCanonicalEvent,
  RuntimeContextFragment,
  RuntimeFailureDiagnostic,
  RuntimeFailureStage,
  RuntimeProjectContextItem,
  ResolvedCliCommand,
  RuntimeSkillInput,
  RuntimeTeamMcpOption,
  RuntimeWorkspaceSet,
} from './protocol';
import { createPortableSkillFile } from '../main/skill-compatibility';
import { expandSkillArguments } from './skill-arguments';
import { runtimeWorkspaceSetFromLegacyPath } from './protocol';
import {
  RUNTIME_AUTH_PROBE_TIMEOUT_MS,
  RUNTIME_VERSION_PROBE_TIMEOUT_MS,
  RUNTIME_CLI_SELECTION_BUDGET_MS,
} from './probe-budget';
import { teamMcpNodeCommand } from './team-mcp-node-command';
import { TEAM_MCP_SERVER_SOURCE } from './team-mcp-server-source';
import { terminateRuntimeProcessTree } from './process-tree';
import { runtimeCliStopOnRootExitSupported } from './stop-budget';
import { spawnOwnedCliProcess, stopOwnedCliProcess } from './owned-cli-process';
import { removeTreeWithoutFollowingLinksSync } from './link-safe-tree-removal';
import { serializeCliExecutionPayload } from './execution-payload';
import { probeCliAuthentication } from './authentication-probe';
import { modelRecord, probeCliModels } from './cli-model-probe';
import {
  RUNTIME_DISCONNECT_GRACE_MS,
  RUNTIME_FIRST_EVENT_TIMEOUT_MS,
  RUNTIME_QUIET_NOTICE_MS,
  RuntimeProgressDeadline,
  type RuntimeProgressTimeoutPhase,
} from './runtime-progress-deadline';
import { RuntimeFailureDiagnosticCollector } from './runtime-failure-diagnostics';
import {
  environmentValue,
  windowsCliExecutableMissing,
  probeCliCommandCandidates,
  type CliCommandCandidate,
} from './cli-command-resolution';

type ActiveProcess = {
  child: ChildProcessWithoutNullStreams;
  canceled: boolean;
  cleanup: () => void;
  stop: () => Promise<boolean>;
  deadline?: RuntimeProgressDeadline;
};
type EmitEvent = (event: RuntimeCanonicalEvent) => void;
type EmitError = (error: PublicError, diagnostic?: RuntimeFailureDiagnostic) => void;

export type ClaudeProbe = {
  available: boolean;
  readiness: 'ready' | 'authentication_required' | 'unavailable';
  version?: string;
  cli?: ResolvedCliCommand;
  models: CodexModelOption[];
};

const CLAUDE_MODEL_CONFIG_SOURCE = 'https://code.claude.com/docs/en/model-config';
const CLAUDE_MODEL_OVERVIEW_SOURCE =
  'https://platform.claude.com/docs/en/about-claude/models/overview';
const CLAUDE_CLI_REFERENCE_SOURCE = 'https://code.claude.com/docs/en/cli-usage';
const claudeCapability = (sourceReference: string) => ({
  value: true,
  source: 'official_curated' as const,
  sourceReference,
});
const CLAUDE_CODE_CAPABILITIES: NonNullable<CodexModelOption['capabilities']> = {
  toolCalling: claudeCapability(CLAUDE_MODEL_CONFIG_SOURCE),
  structuredOutput: claudeCapability(CLAUDE_CLI_REFERENCE_SOURCE),
  multimodalInput: claudeCapability(CLAUDE_MODEL_OVERVIEW_SOURCE),
  reasoning: claudeCapability(CLAUDE_MODEL_CONFIG_SOURCE),
};

const CLAUDE_AUTO_MODEL: CodexModelOption = {
  id: 'auto',
  displayName: 'Auto',
  description: 'Claude Codeの既定モデルを使用',
  capabilities: CLAUDE_CODE_CAPABILITIES,
};

// Deterministic UI fixtures only; production always asks the selected CLI.
const E2E_CLAUDE_MODELS: CodexModelOption[] = [
  CLAUDE_AUTO_MODEL,
  {
    id: 'sonnet',
    displayName: 'Sonnet 5',
    description: 'バランス型モデル（claude-sonnet-5）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
  {
    id: 'claude-opus-5-5',
    displayName: 'Opus 5.5',
    description: '複雑な推論・コーディング・レビュー向け（claude-opus-5-5）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
  {
    id: 'claude-opus-5',
    displayName: 'Opus 5',
    description: '複雑な推論・コーディング向け（claude-opus-5）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
  {
    id: 'claude-fable-5-1',
    displayName: 'Fable 5.1',
    description: '高度な推論・長時間の作業向け（claude-fable-5-1、Claude Code 2.1.255以上）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
  {
    id: 'claude-fable-5',
    displayName: 'Fable 5',
    description: '高度な推論・長時間の作業向け（claude-fable-5）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
  {
    id: 'haiku',
    displayName: 'Haiku 4.5',
    description: '高速・軽量なモデル（claude-haiku-4-5）',
    capabilities: CLAUDE_CODE_CAPABILITIES,
  },
];

export function parseClaudeModels(models: readonly unknown[]): CodexModelOption[] {
  const result = [CLAUDE_AUTO_MODEL];
  const seen = new Set(['auto']);
  for (const raw of models) {
    const model = modelRecord(raw);
    if (model['value'] === 'default') continue;
    // Keep aliases and explicitly advertised canonical IDs: both can be saved selections.
    for (const id of new Set([model['value'], model['resolvedModel']])) {
      if (typeof id !== 'string' || id === 'default' || seen.has(id)) continue;
      const displayName = model['displayName'];
      const description = model['description'];
      if (typeof displayName !== 'string' || typeof description !== 'string') continue;
      const parsed = codexModelOptionSchema.safeParse({
        id,
        displayName: (id === model['value'] ? displayName : `${displayName} (${id})`).slice(0, 128),
        description: description.slice(0, 300),
        capabilities: CLAUDE_CODE_CAPABILITIES,
      });
      if (!parsed.success) continue;
      seen.add(id);
      result.push(parsed.data);
      // Keep saved selections intact when the CLI exceeds the wire catalog limit.
      if (result.length > 32) return [CLAUDE_AUTO_MODEL];
    }
  }
  return result;
}

export async function probeClaude(
  command = 'claude',
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<ClaudeProbe> {
  // These E2E cases validate settings/catalog behavior and never execute Claude. Keep that UI
  // deterministic on credential-free CI runners without changing production discovery.
  if (environment['SPRINT_CODER_E2E_CLI_FIXTURES'] === '1') {
    return {
      available: true,
      readiness: 'ready',
      version: 'e2e-fixture',
      models: E2E_CLAUDE_MODELS,
    };
  }
  const selectionDeadline = Date.now() + RUNTIME_CLI_SELECTION_BUDGET_MS;
  const cli = await probeCliCommandCandidates({
    kind: 'claude',
    candidates: resolveClaudeCommandCandidates(command, environment),
    environment: minimalEnvironment(environment),
    timeoutMs: RUNTIME_VERSION_PROBE_TIMEOUT_MS,
    deadlineAt: selectionDeadline,
  });
  const availability: Omit<ClaudeProbe, 'models' | 'readiness'> =
    cli === null ? { available: false } : { available: true, version: cli.version, cli };
  const authentication = availability.available
    ? await probeCliAuthentication(
        'claude',
        cli!.executable,
        ['auth', 'status', '--json'],
        minimalEnvironment(environment),
        RUNTIME_AUTH_PROBE_TIMEOUT_MS,
      )
    : 'unknown';
  return {
    ...availability,
    readiness: !availability.available
      ? 'unavailable'
      : authentication === 'unauthenticated'
        ? 'authentication_required'
        : 'ready',
    models: availability.available
      ? parseClaudeModels(
          await probeCliModels('claude', cli!.executable, minimalEnvironment(environment)).catch(
            () => [],
          ),
        )
      : [],
  };
}

/** How long the CLI may take to exit by itself after its result, before its tree is stopped. */
const CLAUDE_EXIT_AFTER_COMPLETION_MS = 90_000;

export class ClaudeRuntimeAdapter {
  private quarantined = false;
  private readonly active = new Map<string, ActiveProcess>();
  private cliVersion: string | null = null;
  private cli: ResolvedCliCommand | null = null;

  constructor(private readonly timeoutMs?: number) {}

  setCliVersion(version: string | null): void {
    this.cliVersion = version;
  }

  setCliResolution(cli: ResolvedCliCommand | null): void {
    this.cli = cli;
  }

  start(
    turnId: string,
    input: string,
    contextFragments: readonly RuntimeContextFragment[],
    accepted: () => void,
    workspaceInput: RuntimeWorkspaceSet | string | null,
    model: string,
    emit: EmitEvent,
    fail: EmitError,
    exited: (code: number, canceled: boolean) => void,
    teamMcp?: RuntimeTeamMcpOption,
    effort?: string,
    writeScope: RuntimeWriteScope = 'read-only',
    skills: readonly RuntimeSkillInput[] = [],
    projectItems: readonly RuntimeProjectContextItem[] = [],
    serializedPayload?: string,
    _localImages?: unknown,
    runtimeProcessStarted?: (pid: number) => void | boolean,
    _toolCatalogSnapshot?: ToolCatalogSnapshot,
    _invokeManagedTool?: (input: {
      callId: string;
      toolName: string;
      arguments: unknown;
      catalogDigest: string;
    }) => Promise<{ success: boolean; output: unknown }>,
  ): void {
    if (this.quarantined || this.active.has(turnId)) {
      fail(publicError('RUNTIME_FAILED', 'このTurnはすでに実行中です。', false));
      return;
    }
    const diagnostics = new RuntimeFailureDiagnosticCollector(
      'claude',
      desktopPackage.version,
      this.cliVersion,
      teamMcp !== undefined,
    );
    diagnostics.setCliResolution(this.cli);
    const failWithDiagnostic = (error: PublicError, stage: RuntimeFailureStage): void =>
      fail(error, diagnostics.snapshot(stage));
    let temporaryDirectory: string | null = null;
    const workspace =
      typeof workspaceInput === 'string' || workspaceInput === null
        ? runtimeWorkspaceSetFromLegacyPath(workspaceInput)
        : workspaceInput;
    const primaryRoot = workspace.roots.find(({ rootId }) => rootId === workspace.primaryRootId);
    const cwd =
      primaryRoot?.path ??
      (temporaryDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-claude-')));
    const runtimeWorkspaceRoots = workspace.roots.map(({ path }) => path);
    let teamMcpDirectory: string | null = null;
    let skillPluginDirectory: string | null = null;
    let nativeSkillInvocation = '';
    const cleanup = (): void => {
      for (const path of [temporaryDirectory, teamMcpDirectory, skillPluginDirectory]) {
        if (path === null) continue;
        try {
          removeTreeWithoutFollowingLinksSync(path);
        } catch {
          // Cleanup failure must not hide the Runtime failure or Stop result that triggered it.
        }
      }
    };
    const nativeSkills = skills.filter(({ profile, runtimeSupport, selected, path }) => {
      if (selected === false) return false;
      if (profile === 'claude-native' && runtimeSupport === 'full') return true;
      // The protocol validates revisions/<source>/<name>/<digest>. External Claude
      // Skills also need their package directory when they use only standard metadata.
      return (
        basename(dirname(dirname(path))) === 'claude' &&
        (runtimeSupport === 'full' || runtimeSupport === 'portable')
      );
    });
    if (nativeSkills.length > 0) {
      skillPluginDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-claude-skills-'));
      nativeSkillInvocation = materializeClaudeSkillPlugin(skillPluginDirectory, nativeSkills);
    }
    const ambientSkillNames =
      nativeSkills.length === 0
        ? []
        : discoverAmbientClaudeSkillNames(runtimeWorkspaceRoots, process.env);
    let teamMcpArgs:
      | {
          configPath: string;
          guidance: string;
          toolNames: readonly string[];
        }
      | undefined;
    if (teamMcp !== undefined) {
      let nodeCommand: string;
      try {
        nodeCommand = teamMcpNodeCommand();
      } catch {
        cleanup();
        failWithDiagnostic(
          publicError(
            'RUNTIME_FAILED',
            'Team機能に必要な同梱Node.jsを起動できません。アプリを再インストールしてください。',
            false,
          ),
          'startup_error',
        );
        return;
      }
      teamMcpDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-claude-mcp-'));
      const scriptPath = join(teamMcpDirectory, 'team-mcp-server.cjs');
      const configPath = join(teamMcpDirectory, 'mcp-config.json');
      writeFileSync(scriptPath, TEAM_MCP_SERVER_SOURCE, { mode: 0o600 });
      writeFileSync(
        configPath,
        JSON.stringify(buildClaudeTeamMcpConfig(nodeCommand, scriptPath, teamMcp.socketPath)),
        { mode: 0o600 },
      );
      teamMcpArgs = {
        configPath,
        guidance: teamMcp.guidance,
        toolNames: [
          ...new Set([
            ...teamMcp.toolNames,
            ...(teamMcp.managedTools ?? []).map(({ name }) => name),
          ]),
        ],
      };
    }
    // Same independent refusal as the Codex adapter: with no Workspace the cwd is a throwaway temp
    // directory, so nothing may be written there whatever Main asked for.
    void writeScope;
    const normalizer = new ClaudeJsonlNormalizer(
      claudeExpectedCapabilities(teamMcpArgs?.toolNames),
      (usage) => emit({ type: 'usage', usage }),
    );
    const executable = this.cli?.executable ?? resolveClaudeCommand('claude');
    if (windowsCliExecutableMissing(executable, 'claude')) {
      cleanup();
      failWithDiagnostic(
        publicError('RUNTIME_CLI_MISSING', 'Claude CLIが見つかりません。', false),
        'spawn_error',
      );
      exited(1, false);
      return;
    }
    const child = spawnOwnedCliProcess(
      executable,
      buildClaudeArgs(
        model,
        teamMcpArgs,
        effort,
        runtimeWorkspaceRoots,
        skillPluginDirectory,
        ambientSkillNames,
      ),
      {
        cwd,
        env: {
          ...minimalEnvironment(),
          ...(teamMcp === undefined
            ? {}
            : {
                TEAM_BRIDGE_SOCKET: teamMcp.socketPath,
                TEAM_BRIDGE_TOKEN: teamMcp.token,
              }),
        },
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
      (pid) => {
        if (teamMcp !== undefined && runtimeProcessStarted?.(pid) === false) return false;
        accepted();
      },
    );
    if (process.platform !== 'win32' && teamMcp !== undefined)
      child.once('spawn', () => {
        if (child.pid === undefined) throw new Error('Claude runtime process id is unavailable');
        runtimeProcessStarted?.(child.pid);
        accepted();
      });
    let stopPromise: Promise<boolean> | undefined;
    const stop = (): Promise<boolean> =>
      (stopPromise ??= (stopOwnedCliProcess(child) ?? terminateProcessTree(child))
        .catch(() => false)
        .then((confirmed) => {
          if (!confirmed) this.quarantined = true;
          return confirmed;
        }));
    const control: ActiveProcess = { child, canceled: false, cleanup, stop };
    this.active.set(turnId, control);
    if (process.platform !== 'win32' && teamMcp === undefined) accepted();
    const prompt = serializedPayload ?? buildClaudePrompt(input, contextFragments, projectItems);
    let failed = false;
    let sawCompletion = false;
    const deadline = new RuntimeProgressDeadline(
      {
        firstEventMs: RUNTIME_FIRST_EVENT_TIMEOUT_MS,
        quietMs: RUNTIME_QUIET_NOTICE_MS,
        totalMs: this.timeoutMs,
      },
      (phase) => {
        if (!failed && !control.canceled) {
          failed = true;
          failWithDiagnostic(
            publicError('RUNTIME_TIMEOUT', claudeTimeoutMessage(phase), true),
            `${phase}_timeout`,
          );
        }
        void control.stop();
      },
      (sinceMs) => {
        if (!failed && !control.canceled) emit({ type: 'quiet', sinceMs });
      },
    );
    control.deadline = deadline;
    deadline.start();
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    // A CLI that finished, or can no longer be heard, must not outlive its Turn.
    const boundExit = (graceMs: number): void => {
      clearTimeout(exitTimer);
      exitTimer = setTimeout(() => {
        if (!failed && !control.canceled && !sawCompletion) {
          failed = true;
          failWithDiagnostic(
            publicError('RUNTIME_FAILED', 'Claude runtimeとの接続が切れました。', true),
            'abnormal_exit',
          );
        }
        void control.stop();
      }, graceMs);
      exitTimer.unref?.();
    };
    let ended = false;
    const disconnected = (): void => {
      if (ended) return;
      deadline.stop();
      boundExit(RUNTIME_DISCONNECT_GRACE_MS);
    };
    child.stdout.once('close', disconnected);
    child.stdin.on('error', () => {
      if (failed || control.canceled || sawCompletion) return;
      failed = true;
      failWithDiagnostic(
        publicError('RUNTIME_FAILED', 'Claude CLIへの入力送信に失敗しました。', true),
        'startup_error',
      );
      void control.stop();
    });

    createInterface({ input: child.stdout }).on('line', (line) => {
      if (failed || control.canceled || line.trim() === '') return;
      deadline.progress();
      try {
        for (const event of normalizer.push(line)) {
          if (event.type === 'completed') sawCompletion = true;
          emit(event);
        }
        if (sawCompletion) {
          deadline.stop();
          boundExit(CLAUDE_EXIT_AFTER_COMPLETION_MS);
        }
      } catch (error) {
        failed = true;
        if (error instanceof ClaudeCapabilityViolationError)
          diagnostics.recordCapabilityMismatch(error.missingTools, error.unexpectedTools);
        failWithDiagnostic(claudeOutputErrorToPublicError(error), 'protocol_error');
        void control.stop();
      }
    });
    // Keep only presence/size metadata; provider stderr text never crosses the Runtime boundary.
    child.stderr.on('data', (chunk: Buffer) => diagnostics.recordStderr(chunk));
    child.once('error', (error) => {
      if (failed || control.canceled) return;
      failed = true;
      failWithDiagnostic(
        publicError(
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'RUNTIME_CLI_MISSING'
            : 'RUNTIME_FAILED',
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'Claude CLIが見つかりません。'
            : 'Claude runtimeを起動できませんでした。',
          false,
        ),
        'spawn_error',
      );
    });
    let stopUnconfirmedReported = false;
    const reportUnconfirmedStop = (): void => {
      if (stopUnconfirmedReported) return;
      stopUnconfirmedReported = true;
      failed = true;
      failWithDiagnostic(
        publicError(
          'RUNTIME_STOP_UNCONFIRMED',
          'Runtime process tree stop could not be confirmed',
          false,
        ),
        'abnormal_exit',
      );
    };
    if (runtimeCliStopOnRootExitSupported())
      child.once('exit', () => {
        // Owned descendants can keep inherited pipes open after the root exits, delaying close.
        disconnected();
        void control.stop().then((confirmed) => {
          if (!confirmed) reportUnconfirmedStop();
        });
      });
    child.once('close', (code) => {
      ended = true;
      clearTimeout(exitTimer);
      deadline.stop();
      void control.stop().then((confirmed) => {
        if (!confirmed) {
          reportUnconfirmedStop();
          return;
        }
        deadline.stop();
        this.active.delete(turnId);
        cleanup();
        const exitCode = code ?? -1;
        if (!control.canceled && !failed && (exitCode !== 0 || !sawCompletion)) {
          failed = true;
          failWithDiagnostic(
            publicError('RUNTIME_FAILED', 'Claude runtimeが正常に完了しませんでした。', true),
            'abnormal_exit',
          );
        }
        exited(exitCode, control.canceled);
      });
    });
    child.stdin.end(
      nativeSkillInvocation === '' ? prompt : `${nativeSkillInvocation}\n\n${prompt}`,
    );
  }

  setHostToolsRunning(turnId: string, running: boolean): void {
    this.active.get(turnId)?.deadline?.setHostToolsRunning(running);
  }

  async cancel(turnId: string): Promise<boolean> {
    const control = this.active.get(turnId);
    if (control === undefined) return false;
    control.canceled = true;
    return !(await control.stop());
  }

  dispose(): void {
    for (const [turnId] of this.active) void this.cancel(turnId);
  }
}

function claudeTimeoutMessage(phase: RuntimeProgressTimeoutPhase): string {
  if (phase === 'first_event')
    return 'Claude runtimeから3分間応答がなかったため、このTurnを終了しました。接続とCLI実行環境を確認して、もう一度お試しください。';
  return 'Claude runtimeがタイムアウトしました。';
}

export function claudeOutputErrorToPublicError(error: unknown): PublicError {
  if (error instanceof ClaudeRateLimitError) {
    return publicError(
      'RUNTIME_RATE_LIMIT',
      `Claude Codeの利用上限に達しました。${claudeRateLimitResetMessage(error.resetAtEpochSeconds)}`,
      false,
      claudeRateLimitRetryAt(error.resetAtEpochSeconds),
    );
  }
  if (error instanceof ClaudeAuthenticationError)
    return publicError(
      'RUNTIME_CLI_AUTH_REQUIRED',
      'Claude Codeへのログインが必要です。ターミナルでclaudeを起動し、/loginを実行してください。',
      false,
    );
  if (error instanceof ClaudeCapabilityViolationError)
    return publicError(
      'RUNTIME_FAILED',
      'Claude runtimeが読み取り専用プロファイルを逸脱したため停止しました。',
      false,
    );
  return publicError(
    'RUNTIME_PROTOCOL_ERROR',
    'Claude runtimeの出力を解釈できませんでした。',
    false,
  );
}

function claudeRateLimitResetMessage(resetAtEpochSeconds: number | null): string {
  if (resetAtEpochSeconds === null) return 'リセット後にもう一度お試しください。';
  const resetAt = new Date(resetAtEpochSeconds * 1_000);
  if (!Number.isFinite(resetAt.getTime())) return 'リセット後にもう一度お試しください。';
  const formatted = new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(resetAt);
  return `${formatted}にリセット予定です。`;
}

function claudeRateLimitRetryAt(resetAtEpochSeconds: number | null): string | undefined {
  if (resetAtEpochSeconds === null) return undefined;
  const retryAt = new Date(resetAtEpochSeconds * 1_000);
  return Number.isFinite(retryAt.getTime()) ? retryAt.toISOString() : undefined;
}

// Kept as a small local constant rather than importing team-tools.ts's tool name list: the
// Runtime Host boundary is deliberately self-contained (see the ADR's rationale for duplicating
// terminateProcessTree/signalTree instead of sharing a cross-file utility), and the MCP server
// under `mcpServers.team` always fully-qualifies its tool names as `mcp__team__<name>` per the
// MCP naming convention — verified directly against the installed CLI.
const TEAM_MCP_SERVER_NAME = 'team';

function claudeExpectedCapabilities(
  teamMcpToolNames: readonly string[] | undefined,
): ClaudeExpectedCapabilities {
  return {
    builtInTools: [],
    ...(teamMcpToolNames !== undefined
      ? {
          teamMcp: {
            serverName: TEAM_MCP_SERVER_NAME,
            toolNames: teamMcpToolNames.map((name) => `mcp__${TEAM_MCP_SERVER_NAME}__${name}`),
          },
        }
      : {}),
  };
}

export function buildClaudePrompt(
  input: string,
  contextFragments: readonly RuntimeContextFragment[],
  projectItems: readonly RuntimeProjectContextItem[] = [],
): string {
  return serializeCliExecutionPayload({
    kind: 'claude',
    request: input,
    contextFragments,
    projectItems,
  }).text;
}

// Immutable per-turn invocation profile (see the ADR for the verified rationale behind each
// flag). `--tools ""` and `--strict-mcp-config` are the read-only/no-tools guarantee;
// `--safe-mode` drops hooks/plugins/CLAUDE.md/custom commands the way Codex's
// `--ignore-user-config --ignore-rules` do; `--no-session-persistence` keeps the turn ephemeral.
// Plan mode is deliberately NOT used: with `--tools ""` no tool exists anyway, and plan mode
// makes the model narrate planning mechanics (ExitPlanMode, plan files) into its answers.
//
// `teamMcp` (Leader MCP milestone, see the ADR amendment) is the one case where `--safe-mode`
// cannot be used: verified directly against the installed CLI, `--safe-mode` disables MCP server
// loading entirely (its own `--help` text lists "MCP servers" among what it turns off), which
// would make the Leader's team_* tools permanently unreachable. `--setting-sources ""` +
// `--disable-slash-commands` are the verified substitute — empirically confirmed (real `claude`
// process, no mocking) to reproduce every other property `--safe-mode` provides for this profile:
// no CLAUDE.md auto-discovery (`system/init`'s effective context did not include a project/user
// CLAUDE.md marker used as a probe), no plugins (`"plugins":[]`), no hooks/custom commands
// (loaded only from the user/project/local settings sources this flag empties), and no slash
// commands (`"slash_commands":[]`) — while `--mcp-config`'s explicit server (not a "setting
// source") still connects and `--tools ""` still empties the built-in tool set exactly as
// without `--safe-mode`. `--strict-mcp-config` then pins the MCP surface to exactly that one
// server, and `--allowedTools` further pins it to the sealed per-Turn Team/Managed catalog.
//
// `effort` (reasoning effort control, see the ADR amendment) maps straight to `--effort <level>`.
// Verified directly against the installed CLI: `claude --help` documents "Effort level for the
// current session (low, medium, high, xhigh, max)", plus the undocumented-but-accepted
// `ultracode` (see the probe log on `claudeEffortSchema`), and a probe with an invalid value emits
// a non-fatal warning and falls back to the CLI's own default rather than erroring — so an
// out-of-range value here degrades gracefully even if it ever reached the CLI unvalidated (Main
// still validates against `claudeEffortSchema` before it gets this far).
// Native Claude tools stay empty at every Access preset. The authenticated per-turn MCP bridge is
// the only model-visible tool surface and delegates every operation to Main's Managed Harness.

export function buildClaudeTeamMcpConfig(
  nodeCommand: string,
  scriptPath: string,
  socketPath: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    mcpServers: {
      team: {
        type: 'stdio',
        command: nodeCommand,
        args: [scriptPath],
        // The bearer token is inherited from the verified CLI process instead of being copied
        // into this settings file. The socket path is not a credential and remains declarative.
        env: { TEAM_BRIDGE_SOCKET: socketPath },
      },
    },
  });
}

export function materializeClaudeSkillPlugin(
  pluginRoot: string,
  skills: readonly RuntimeSkillInput[],
): string {
  const manifestDirectory = join(pluginRoot, '.claude-plugin');
  const skillsDirectory = join(pluginRoot, 'skills');
  mkdirSync(manifestDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(skillsDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(manifestDirectory, 'plugin.json'),
    `${JSON.stringify({ name: 'sprint-coder-selected', version: '1.0.0' }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const commands = skills
    .filter(({ selected }) => selected !== false)
    .map((skill, index) => {
      const commandName = `selected-${index + 1}-${skill.name}`;
      const destination = join(skillsDirectory, commandName);
      cpSync(skill.path, destination, {
        recursive: true,
        dereference: false,
        errorOnExist: true,
        force: false,
      });
      if (skill.runtimeSupport === 'portable' || skill.arguments !== undefined) {
        const skillPath = join(destination, 'SKILL.md');
        const content = readFileSync(skillPath);
        if (skill.runtimeSupport === 'portable') {
          rmSync(join(destination, 'agents', 'openai.yaml'), { force: true });
        }
        const text = (
          skill.runtimeSupport === 'portable' ? createPortableSkillFile(content) : content
        ).toString('utf8');
        writeFileSync(
          skillPath,
          skill.arguments === undefined ? text : expandSkillArguments(text, skill.arguments),
          { mode: 0o600 },
        );
      }
      return `/sprint-coder-selected:${commandName}`;
    });
  return commands.join(' ');
}

export function buildClaudeArgs(
  model: string,
  teamMcp?: {
    configPath: string;
    guidance: string;
    toolNames: readonly string[];
  },
  effort?: string,
  workspaceRoots: readonly string[] = [],
  skillPluginDirectory: string | null = null,
  ambientSkillNames: readonly string[] = [],
): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools',
    '',
    '--permission-mode',
    'default',
    // Pins writable paths to the Workspace even at workspace-write. Without it the CLI's own notion
    // of the project root is the cwd, which is the same directory — this makes the intent explicit
    // and survives a future change to how cwd is chosen.
    ...workspaceRoots.flatMap((path) => ['--add-dir', path]),
    '--strict-mcp-config',
    ...(teamMcp === undefined && skillPluginDirectory === null
      ? ['--safe-mode']
      : [
          '--setting-sources',
          '',
          ...(skillPluginDirectory === null ? ['--disable-slash-commands'] : []),
        ]),
    ...(skillPluginDirectory === null
      ? []
      : [
          '--plugin-dir',
          skillPluginDirectory,
          '--settings',
          JSON.stringify({
            disableSkillShellExecution: true,
            skillOverrides: Object.fromEntries(
              ambientSkillNames.map((name) => [name, 'off'] as const),
            ),
          }),
        ]),
    '--no-session-persistence',
    ...(teamMcp === undefined
      ? []
      : [
          '--mcp-config',
          teamMcp.configPath,
          '--allowedTools',
          teamMcp.toolNames.map((name) => `mcp__team__${name}`).join(','),
          '--append-system-prompt',
          teamMcp.guidance,
        ]),
    ...(model === 'auto' ? [] : ['--model', model]),
    ...(effort === undefined ? [] : ['--effort', effort]),
  ];
}

export function discoverAmbientClaudeSkillNames(
  workspaceRoots: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): string[] {
  const roots = new Set<string>();
  const userHome = environment['HOME'] ?? environment['USERPROFILE'] ?? homedir();
  roots.add(join(environment['CLAUDE_CONFIG_DIR'] ?? join(userHome, '.claude'), 'skills'));
  for (const workspaceRoot of workspaceRoots) {
    let current = resolve(workspaceRoot);
    const filesystemRoot = parse(current).root;
    while (true) {
      roots.add(join(current, '.claude', 'skills'));
      if (current === filesystemRoot || hasGitBoundary(current)) break;
      current = dirname(current);
    }
  }
  const names = new Set<string>();
  for (const root of roots) collectSkillNames(root, names, 0);
  return [...names].sort();
}

function collectSkillNames(root: string, names: Set<string>, depth: number): void {
  if (depth > 2 || names.size >= 4_096) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const directory = join(root, entry.name);
    try {
      if (!statSync(directory).isDirectory()) continue;
      if (statSync(join(directory, 'SKILL.md')).isFile()) names.add(entry.name);
    } catch {
      collectSkillNames(directory, names, depth + 1);
    }
  }
}

function hasGitBoundary(path: string): boolean {
  try {
    const item = statSync(join(path, '.git'));
    return item.isDirectory() || item.isFile();
  } catch {
    return false;
  }
}

export function resolveClaudeCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  searchPath: string | undefined = process.env['PATH'],
  appData: string | null | undefined = process.env['APPDATA'],
  userHome: string = homedir(),
): string {
  return (
    resolveClaudeCommandCandidates(
      command,
      {
        PATH: searchPath,
        APPDATA: appData ?? undefined,
        HOME: userHome,
        USERPROFILE: userHome,
      },
      platform,
    )[0]?.executable ?? command
  );
}

export function resolveClaudeCommandCandidates(
  command: string,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): CliCommandCandidate[] {
  if (command !== 'claude') return [{ executable: command, source: 'explicit' }];
  const searchPath = environmentValue(environment, 'PATH', platform);
  const appData = environmentValue(environment, 'APPDATA', platform);
  const userHome =
    environmentValue(environment, 'HOME', platform) ??
    environmentValue(environment, 'USERPROFILE', platform) ??
    homedir();
  const candidates: CliCommandCandidate[] = [];
  if (platform === 'darwin') {
    const roots = [
      ...(searchPath ?? '').split(delimiter).filter((entry) => entry.length > 0),
      join(userHome, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const root of new Set(roots)) {
      const candidate = join(root, command);
      try {
        // Claude's native installer exposes the versioned binary through this user-local symlink.
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        candidates.push({
          executable: candidate,
          source: root === join(userHome, '.local', 'bin') ? 'user-local' : 'path',
        });
      } catch {
        // Continue through the macOS locations a Finder-launched app does not inherit in PATH.
      }
    }
    return candidates.length === 0 ? [{ executable: command, source: 'fallback' }] : candidates;
  }
  if (platform !== 'win32') return [{ executable: command, source: 'fallback' }];
  const roots = [
    ...(searchPath ?? '')
      .split(delimiter)
      .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1'))
      .filter((entry) => entry.length > 0),
    ...(appData == null ? [] : [join(appData, 'npm')]),
    join(userHome, 'AppData', 'Roaming', 'npm'),
  ];
  const userLocal = join(userHome, '.local', 'bin', 'claude.exe');
  try {
    if (lstatSync(userLocal).isFile())
      candidates.push({ executable: userLocal, source: 'user-local' });
  } catch {
    // Continue through PATH and npm locations.
  }
  for (const root of new Set(roots)) {
    for (const candidate of [
      join(root, 'claude.exe'),
      join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    ]) {
      try {
        if (lstatSync(candidate).isFile())
          candidates.push({
            executable: candidate,
            source: candidate.includes(`${join('node_modules', '@anthropic-ai', 'claude-code')}`)
              ? 'npm'
              : 'path',
          });
      } catch {
        // Continue searching the same locations Windows uses for npm global executables.
      }
    }
  }
  return candidates;
}

function minimalEnvironment(source: Readonly<NodeJS.ProcessEnv> = process.env): NodeJS.ProcessEnv {
  const allowlist = [
    'PATH',
    'HOME',
    'CLAUDE_CONFIG_DIR',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
  ];
  return Object.fromEntries(
    allowlist.flatMap((key) => {
      const value = source[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

async function terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<boolean> {
  return terminateRuntimeProcessTree(child, minimalEnvironment());
}

function publicError(
  code: PublicError['code'],
  userMessage: string,
  retryable: boolean,
  retryAt?: string,
): PublicError {
  return { code, userMessage, retryable, ...(retryAt === undefined ? {} : { retryAt }) };
}
