import type { FileChange, TeamExecutionSummary, WorkerSummary } from '../types/sprint-coder';
import {
  formatWorkspaceDisplayPath,
  normalizeWorkspaceDisplayRelativePath,
} from '../../workspace-display-path';
import { WORKER_ACTIVITY_LOG_LIMIT } from '../../worker-activity-log-limit';
import { epoch } from './live-stage-records';

// The files a stage says were changed, read from the three records there are of them: the Leader's
// own changes, a Worker's collected result, and — until that is there — the Worker's work log.

export type StageFile = {
  /** Unique among the files of one lane. */
  key: string;
  /** Named with its workspace folder wherever the record says which one, as the conversation does. */
  label: string;
  /** A file that was there before the work, and is gone. */
  deleted: boolean;
  at: number | null;
};

/** What the records count without naming. */
export type UnnamedFiles = {
  /** Certain to be files other than the named ones. */
  count: number;
  /** Whether there may be more than that. */
  atLeast: boolean;
};

/** Files already listed from collected results, and the paths the work log would name them by. */
export type ListedFiles = { count: number; paths: ReadonlySet<string> };

type ChangeRecord = { seq: number; turnId: string; changes: readonly FileChange[] };

/** A path as the work log's steps are keyed by it. */
export function logPath(path: string): string {
  return normalizeWorkspaceDisplayRelativePath(path, 'win32') ?? path;
}

/**
 * How many files a list names, each counted once however many lanes changed it. The same path
 * with and without its workspace folder is one file; in two named folders it is two. Every count
 * of named files over several lanes is this one.
 */
export function distinctFiles(artifacts: readonly { label: string }[]): number {
  const folders = new Map<string, Set<string>>();
  for (const { label } of artifacts) {
    const cut = label.indexOf(' › ');
    const path = cut < 0 ? label : label.slice(cut + 3).replaceAll('››', '›');
    const key = logPath(path);
    const found = folders.get(key) ?? new Set<string>();
    if (cut >= 0) found.add(label.slice(0, cut));
    folders.set(key, found);
  }
  return [...folders.values()].reduce((sum, { size }) => sum + Math.max(1, size), 0);
}

/**
 * The Leader's changes, each file as it stands after the last of them — the conversation's own
 * count (`summarizeRuntimeChanges`), over every Turn on the stage. A deletion is a change; only a
 * file that this work both made and removed leaves nothing to tell.
 */
export function leaderFiles(records: readonly ChangeRecord[]): StageFile[] {
  const files = new Map<string, StageFile>();
  const madeHere = new Map<string, boolean>();
  for (const { changes } of [...records].sort((a, b) => a.seq - b.seq))
    for (const { rootId, rootLabel, path, kind } of changes) {
      const key = `${rootId}:${path}`;
      if (!madeHere.has(key)) madeHere.set(key, kind === 'add');
      files.delete(key);
      const deleted = kind === 'delete';
      if (deleted && madeHere.get(key) === true) continue;
      files.set(key, {
        key,
        label: formatWorkspaceDisplayPath(rootLabel, path),
        deleted,
        at: null,
      });
    }
  return [...files.values()];
}

type Isolation = NonNullable<TeamExecutionSummary['isolation']>;

/** The label Main gives a folder: numbered when there are several, which may share a name. */
function rootLabelOf({ roots }: Isolation, index: number): string {
  const label = roots[index]?.rootLabel ?? '';
  return roots.length <= 1 ? label : `${label} [${String(index + 1).padStart(2, '0')}]`;
}

const slashed = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/u, '');

/** A path of a repository, named by the workspace folder it is in. */
function repositoryFileLabel(
  isolation: Isolation,
  repository: Isolation['repositories'][number],
  path: string,
): { label: string; inRoot: string } {
  const repoPath = slashed(repository.repoPath);
  let best: { index: number; prefix: string } | null = null;
  let own = 0;
  isolation.roots.forEach(({ repositoryOrdinal, sourcePath }, index) => {
    if (repositoryOrdinal !== repository.ordinal) return;
    own += 1;
    const source = slashed(sourcePath);
    const prefix = source.startsWith(`${repoPath}/`) ? `${source.slice(repoPath.length + 1)}/` : '';
    // The deepest folder that holds the file.
    if (path.startsWith(prefix) && (best === null || prefix.length > best.prefix.length))
      best = { index, prefix };
  });
  const found = best as { index: number; prefix: string } | null;
  // A folder at the root of its repository, or copied into one of its own, has no prefix. With
  // several folders in one repository, a file outside all of them is named by its path alone.
  if (own === 0 || found === null) return { label: path, inRoot: path };
  const inRoot = path.slice(found.prefix.length);
  return {
    label: formatWorkspaceDisplayPath(rootLabelOf(isolation, found.index), inRoot),
    inRoot,
  };
}

/** The files of a job's collected result. The record names them without saying how they changed. */
export function executionFiles(
  execution: TeamExecutionSummary,
): { key: string; label: string; inRoot: string }[] {
  const { isolation, worktree } = execution;
  const files = new Map<string, { key: string; label: string; inRoot: string }>();
  for (const repository of isolation?.repositories ?? [])
    for (const path of repository.changedFiles) {
      const key = `${repository.repoPath}:${path}`;
      files.set(key, { key, ...repositoryFileLabel(isolation!, repository, path) });
    }
  // The older record of the same result: only where there is no newer one.
  if (files.size === 0)
    for (const path of worktree?.changedFiles ?? [])
      files.set(`:${path}`, { key: `:${path}`, label: path, inRoot: path });
  return [...files.values()];
}

type LogStep = {
  kind: 'add' | 'update' | 'delete';
  path: string;
  key: string;
  rest: number;
  /** The label was too long for the log and lost its end, and any count with it. */
  cut: boolean;
  at: number | null;
};

const LOG_KIND = { 作成: 'add', 編集: 'update', 削除: 'delete' } as const;
/** `describeFileChanges` in Main: the first file of a step, then how many more it changed. */
const LOG_STEP = /^(作成|編集|削除) (.+?)(?: ほか(\d+)件)?$/u;

function logSteps(worker: WorkerSummary): LogStep[] {
  return (worker.activityLog ?? []).flatMap(({ kind, label, at }) => {
    const found = kind === 'fileChange' ? LOG_STEP.exec(label) : null;
    const path = found?.[2];
    if (path === undefined) return [];
    return [
      {
        kind: LOG_KIND[found![1] as keyof typeof LOG_KIND],
        path,
        key: logPath(path),
        rest: Number(found![3] ?? 0),
        cut: path.endsWith('…'),
        at: epoch(at),
      },
    ];
  });
}

const isAbsolute = (path: string) => /^(?:[A-Za-z]:|[\\/])/u.test(path);

/**
 * What a Worker's work log says it changed. One entry names the first file of a step and counts
 * the rest, so the names can be fewer than the files; the count never says more than is certain.
 * What it counts can also be a file that is `listed` already.
 */
export function loggedFiles(
  worker: WorkerSummary,
  executions: readonly TeamExecutionSummary[],
  inWindow: (at: number | null) => boolean,
  listed: ListedFiles = { count: 0, paths: new Set() },
): { files: StageFile[]; unnamed: UnnamedFiles } {
  // The log names no folder. One there is only one of needs no name in the log to be known.
  const labels = new Map(
    executions.flatMap(({ isolation }) =>
      (isolation?.roots ?? []).map(({ rootId }, index) => [rootId, rootLabelOf(isolation!, index)]),
    ),
  );
  const folder = labels.size === 1 ? [...labels.values()][0]! : null;
  const steps = logSteps(worker).filter(({ at }) => inWindow(at));
  const files = new Map<string, StageFile>();
  const madeHere = new Map<string, boolean>();
  // Main keeps only the newest entries. Once full, the log may have let go of files changed before
  // its first one; a Worker that may only read has none to lose.
  const log = worker.activityLog ?? [];
  const lostSome =
    log.length >= WORKER_ACTIVITY_LOG_LIMIT &&
    inWindow(epoch(log[0]?.at)) &&
    (steps.length > 0 || executions.some(({ accessMode }) => accessMode !== 'read-only'));
  let unsure = lostSome;
  for (const { kind, path, key, cut, at } of steps) {
    if (cut) unsure = true;
    const known = madeHere.get(key);
    if (known === undefined) madeHere.set(key, kind === 'add');
    // Of several folders the same path can be two files: neither is said to be gone.
    const twofold = known !== undefined && labels.size > 1;
    if (twofold) unsure = true;
    files.delete(key);
    const deleted = kind === 'delete' && !twofold;
    // With its first entries lost, a file whose removal is all there is may have been made here.
    if (deleted && (madeHere.get(key) === true || (lostSome && known === undefined))) continue;
    files.set(key, {
      key,
      label: folder === null || isAbsolute(path) ? path : formatWorkspaceDisplayPath(folder, path),
      deleted,
      at,
    });
  }
  // A file counted in one step can be the one another step names, or counts again, or removes. So
  // only the count of a single step adds to the names, and only by what they and the listed files
  // cannot account for.
  const counted = steps.filter(({ rest }) => rest > 0);
  const known = listed.count + [...madeHere.keys()].filter((key) => !listed.paths.has(key)).length;
  return {
    files: [...files.values()],
    unnamed: {
      count: counted.length === 1 ? Math.max(0, 1 + counted[0]!.rest - known) : 0,
      atLeast: unsure || counted.length > 1 || (counted.length === 1 && known > 1),
    },
  };
}

/**
 * The files whose last step in the Worker's log removed them, by their path in the folder. A
 * collected result lists a file that is gone like any other; this is what tells it apart. Empty
 * where the log cannot say so for certain: with several folders, and for a file that a later step
 * may have changed without naming it.
 */
export function removedInLog(
  worker: WorkerSummary,
  executions: readonly TeamExecutionSummary[],
): ReadonlySet<string> {
  const removed = new Set<string>();
  if (executions.some(({ isolation }) => (isolation?.roots.length ?? 0) > 1)) return removed;
  for (const { kind, key, rest, cut } of logSteps(worker)) {
    if (rest > 0 || cut) removed.clear();
    if (kind === 'delete') removed.add(key);
    else removed.delete(key);
  }
  return removed;
}
