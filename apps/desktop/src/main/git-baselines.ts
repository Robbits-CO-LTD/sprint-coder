import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import {
  isHarmlessSetting,
  nestedId,
  readGitState,
  readRepositories,
  repositoryPlace,
  settingName,
  type GitBaseline,
  type GitState,
} from './command-review-git';
import { claimsSetting } from './command-review-request';
import { commandEnvironmentFor } from './command-runner';

/** How far the time a file system notes may be from the clock's: Windows counts in steps of 16 ms. */
const CLOCK_MS = 20;

type Note = {
  /** What the user set, as far as Main can tell. */
  trusted: GitState;
  /** The settings as the last Turn left them, or null while the app may still change them. */
  seen: GitState | null;
};
type Turn = {
  taskId: string;
  roots: readonly string[];
  /** What the user started it with. */
  said: string;
  /** What changed after it may be the app's work. */
  since: number;
  /** The settings the Turns before it left, for as long as nobody compared them. */
  left: Map<string, GitState>;
  /** The repositories compared with those, or being compared. */
  repositories: Map<string, Promise<void>>;
  /** Once `left` is known. */
  open: Promise<void>;
  /** Where the user had a push sent to in this Turn. */
  sentTo: Set<string>;
  over: boolean;
  /** Over, and what it left is about to be read. */
  settling: boolean;
};

/**
 * One note for each repository, of digests only: a setting may hold a password. And one for each
 * folder a Turn is at work in: since when, until what the Turn left there has been read.
 */
type GitNoteStore = Readonly<{
  readGitNote(repository: string): string | null;
  writeGitNote(repository: string, note: string | null): void;
}>;

/**
 * Tells the Git settings of the user from those that appeared while the app was at work. What changed
 * between two Turns is the user's. What a Turn added stays unknown, in later Turns, in other Tasks and
 * after a restart; a destination is known once the user had a push sent there, a setting once the
 * user has said it is theirs.
 */
export class GitBaselines implements GitBaseline {
  private readonly notes = new Map<string, Note>();
  private readonly turns = new Map<string, Turn>();
  /** The repositories the user had made. */
  private readonly madePlaces = new Set<string>();
  /** Git is asked without holding the app up; what is asked keeps its order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: GitNoteStore,
    /** Whether something the Turn started, or a Runtime that did not stop, may still write. */
    private readonly isBusy: (taskId: string, turnId: string) => boolean,
    /** What a command of the app would run Git with. */
    private readonly environmentFor: (
      roots: readonly string[],
    ) => Promise<Readonly<Record<string, string>>> = commandEnvironmentFor,
  ) {}

  /** Once all that was noted so far has been read. */
  ready(): Promise<void> {
    return this.queue;
  }

  /** What a command of this Turn is held against. */
  of(turnId: string): GitBaseline {
    return {
      get: (repository) => this.get(repository),
      made: (url) => this.made(url),
      prepare: (state, signal) => this.compareNow(turnId, state, signal),
    };
  }

  /**
   * Compares this one repository now: among many it may not have had its turn yet, and Git may not
   * have answered as the Turn began. Files that did not change since then still tell.
   */
  private async compareNow(
    turnId: string,
    { folder, commonDir }: GitState,
    signal?: AbortSignal,
  ): Promise<void> {
    const turn = this.turns.get(turnId);
    if (turn === undefined) return;
    await turn.open;
    if (!turn.repositories.has(commonDir)) {
      const env = await this.environmentFor(turn.roots);
      const read = await readGitState(folder, env, turn.since, signal);
      if (read?.state && !turn.settling) this.compare(turn, read.state);
    }
    await turn.repositories.get(commonDir)?.catch(() => {});
  }

  get(repository: string): GitState | undefined {
    return this.notes.get(repository)?.trusted;
  }

  made(url: string): boolean {
    return this.madePlaces.has(repositoryPlace(url));
  }

  /** `said` is what the user starts the Turn with, before the app does anything in it. */
  begin(taskId: string, turnId: string, folders: readonly string[], said = ''): void {
    this.settle();
    // What changes from here on may be the app's; what the user wrote just now is theirs.
    const since = Date.now() + CLOCK_MS;
    const roots = folders.map(real);
    const turn: Turn = {
      taskId,
      roots,
      said,
      since,
      left: new Map(),
      repositories: new Map(),
      open: Promise.resolve(),
      sentTo: new Set(),
      over: false,
      settling: false,
    };
    this.turns.set(turnId, turn);
    turn.open = this.later(async () => {
      // Whatever waits for this may write next: by then the files, too, tell a later time.
      // A clock put back would have it wait long: twice is enough.
      for (let i = 0; i < 2 && Date.now() < since + CLOCK_MS; i++)
        await setTimeout(Math.min(since + CLOCK_MS - Date.now(), 3 * CLOCK_MS));
      for (const [repository, note] of this.notes) {
        if (note.seen === null || !holds(turn, repository, note.seen)) continue;
        turn.left.set(repository, note.seen);
        note.seen = null;
      }
    });
    this.later(async () => {
      const found = await readRepositories(roots, await this.environmentFor(roots), { since });
      await Promise.all([...found.values()].map((now) => this.compare(turn, now)));
    });
    // Last: should it fail, the Turn is still known to be at work.
    for (const note of roots.map(workNote))
      if (this.store.readGitNote(note) === null)
        this.store.writeGitNote(note, JSON.stringify({ since }));
  }

  /** Notes what of a repository's settings, as they were when the Turn began, is the user's. */
  private compare(turn: Turn, now: GitState): Promise<void> {
    const repository = now.commonDir;
    const comparing =
      turn.repositories.get(repository) ??
      (async () => {
        const trusted = await this.trustedAtStart(turn, now);
        const own = idsOf(trusted);
        const claimed = now.entries.filter(
          (entry) =>
            !own.has(entryId(entry)) &&
            !isHarmlessSetting(entry.key, entry.value) &&
            claimsSetting(turn.said, settingName(entry.key)),
        );
        const all = { ...trusted, entries: [...trusted.entries, ...claimed] };
        this.notes.set(repository, { trusted: all, seen: null });
        // Should the app end without seeing this Turn's end, only this much is the user's.
        this.write(repository, { known: [...idsOf(all)].map(digest) });
      })();
    turn.repositories.set(repository, comparing);
    // Without the note it stays unknown.
    comparing.catch(() => {});
    return comparing;
  }

  /** The user asked for a push to these addresses, and it was let through. */
  sent(turnId: string, urls: readonly string[]): void {
    for (const url of urls) this.turns.get(turnId)?.sentTo.add(url);
  }

  /** The user asked for this repository on GitHub to be made, and that was let through. */
  makes(repository: string): void {
    this.madePlaces.add(`github.com/${repository.toLowerCase()}`);
  }

  end(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (turn === undefined) return;
    turn.over = true;
    this.settle();
  }

  /** The app is closing, and what the Turns started has stopped. */
  endAll(): Promise<void> {
    for (const turn of this.turns.values()) turn.over = true;
    this.settle();
    return this.ready();
  }

  private later(work: () => Promise<void>): Promise<void> {
    // What could not be read stays unknown.
    this.queue = this.queue.then(work).catch(() => {});
    return this.queue;
  }

  private async trustedAtStart(turn: Turn, now: GitState): Promise<GitState> {
    const repository = now.commonDir;
    const note = this.notes.get(repository);
    if (note !== undefined) {
      const left = turn.left.get(repository) ?? note.seen;
      return left === null ? note.trusted : withChanges(note.trusted, left, now);
    }
    const stored = this.read(repository);
    if (stored?.known !== undefined) {
      const known = new Set(stored.known);
      return pick(now, (id) => known.has(digest(id)));
    }
    const unknown = new Set(stored?.unknown);
    const since = stored === null ? this.atWorkSince(turn, now) : turn.since;
    // Under a Turn whose end nobody saw, only what has not changed since it began is the user's.
    const made =
      since < turn.since &&
      !(await readGitState(now.folder, await this.environmentFor(turn.roots), since))?.state;
    return pick(now, (id) => !made && !unknown.has(digest(id)));
  }

  /** When the first of the Turns that may still have written to the repository began. */
  private atWorkSince(turn: Turn, now: GitState): number {
    const from = [turn.since];
    for (const other of this.turns.values())
      if (!other.settling && holds(other, now.commonDir, now)) from.push(other.since);
    for (let folder = now.top; ; folder = dirname(folder)) {
      const note = this.store.readGitNote(workNote(folder));
      if (note !== null) from.push((JSON.parse(note) as { since?: number }).since ?? 0);
      if (dirname(folder) === folder) return Math.min(...from);
    }
  }

  /** Reads what the Turns that are over left behind, once nothing of them can write any more. */
  private settle(): void {
    for (const [turnId, turn] of this.turns) {
      if (!turn.over || turn.settling || this.isBusy(turn.taskId, turnId)) continue;
      turn.settling = true;
      this.later(async () => {
        try {
          await this.settleTurn(turn);
        } finally {
          this.turns.delete(turnId);
        }
      });
    }
  }

  private async settleTurn(turn: Turn): Promise<void> {
    let late = false;
    const found = await readRepositories(turn.roots, await this.environmentFor(turn.roots), {
      onLate: () => (late = true),
    });
    const others = () => [...this.turns.values()].filter((other) => other !== turn);
    for (const [repository, now] of found) {
      // Git may not have answered before. What has not changed since then was the user's all along.
      if (!turn.repositories.has(repository)) {
        const env = await this.environmentFor(turn.roots);
        const read = await readGitState(now.folder, env, turn.since);
        if (read?.state) this.compare(turn, read.state);
      }
      await turn.repositories.get(repository)?.catch(() => {});
      const before = this.notes.get(repository)?.trusted ?? pick(now, () => false);
      const trusted = {
        ...before,
        remotes: joined(
          before.remotes,
          withUrls(now.remotes, (_name, url) => turn.sentTo.has(url) || this.made(url)),
        ),
      };
      const quiet = !others().some((other) => holds(other, repository, now));
      this.notes.set(repository, { trusted, seen: quiet ? now : null });
      if (!quiet) continue;
      const known = idsOf(trusted);
      const unknown = [...idsOf(now)].filter((id) => !known.has(id)).map(digest);
      // Where some were not read, one without a note would count among those.
      this.write(repository, unknown.length === 0 && !late ? null : { unknown });
    }
    // A repository of the Turn's may be left unread.
    for (const root of late ? [] : turn.roots)
      if (!others().some(({ roots }) => roots.includes(root)))
        this.store.writeGitNote(workNote(root), null);
  }

  private read(repository: string): { known?: string[]; unknown?: string[] } | null {
    const note = this.store.readGitNote(digest(repository));
    return note === null ? null : (JSON.parse(note) as { known?: string[]; unknown?: string[] });
  }

  private write(repository: string, note: { known: string[] } | { unknown: string[] } | null) {
    this.store.writeGitNote(digest(repository), note === null ? null : JSON.stringify(note));
  }
}

const entryId = ({ key, value, local }: GitState['entries'][number]) =>
  `${local ? 'local' : 'global'}:${key}=${value}`;
const hookId = ({ name, digest }: GitState['hooks'][number]) => `hook:${name}:${digest}`;
const remoteId = (name: string, url: string) => `remote:${name}=${url}`;
const idsOf = (state: GitState): Set<string> =>
  new Set([
    ...state.entries.map(entryId),
    ...[...state.remotes].flatMap(([name, urls]) => urls.map((url) => remoteId(name, url))),
    ...state.nested.map((entry) => `nested:${nestedId(entry)}`),
    ...state.hooks.map(hookId),
  ]);
type Remotes = GitState['remotes'];
const withUrls = (remotes: Remotes, keep: (name: string, url: string) => boolean): Remotes =>
  new Map([...remotes].map(([name, urls]) => [name, urls.filter((url) => keep(name, url))]));
const joined = (some: Remotes, more: Remotes): Remotes =>
  new Map(
    [...some.keys(), ...more.keys()].map((name) => [
      name,
      [...new Set([...(some.get(name) ?? []), ...(more.get(name) ?? [])])],
    ]),
  );
const pick = (state: GitState, keep: (id: string, ofWorktree: boolean) => boolean): GitState => ({
  ...state,
  entries: state.entries.filter((entry) => keep(entryId(entry), entry.ofWorktree)),
  remotes: withUrls(state.remotes, (name, url) => keep(remoteId(name, url), false)),
  nested: state.nested.filter((entry) => keep(`nested:${nestedId(entry)}`, false)),
  hooks: state.hooks.filter((hook) => keep(hookId(hook), true)),
});

/** The user's settings with what the user changed since `seen`. */
function withChanges(trusted: GitState, seen: GitState, now: GitState): GitState {
  const own = idsOf(trusted);
  const left = idsOf(seen);
  const present = idsOf(now);
  // Overwritten or removed by the Turn: it may put them back.
  const missing = pick(trusted, (id) => !left.has(id) && !present.has(id));
  // Another worktree has settings and hooks of its own, which nobody read when that Turn ended.
  const elsewhere = seen.gitDir !== now.gitDir;
  const here = pick(
    now,
    (id, ofWorktree) => own.has(id) || (!left.has(id) && !(elsewhere && ofWorktree)),
  );
  return {
    ...now,
    entries: [...missing.entries, ...here.entries],
    remotes: joined(missing.remotes, here.remotes),
    nested: [...missing.nested, ...here.nested],
    hooks: [...missing.hooks, ...here.hooks],
  };
}

const holds = (turn: Turn, repository: string, { top }: GitState): boolean =>
  turn.repositories.has(repository) ||
  turn.roots.some((root) => {
    const from = relative(root, top);
    return !isAbsolute(from) && !/^\.\.(?:[\\/]|$)/u.test(from);
  });

const real = (folder: string): string => {
  try {
    return realpathSync.native(folder);
  } catch {
    // Not there: no repository is read below it either.
    return resolve(folder);
  }
};
const workNote = (folder: string): string => digest(`work:${folder}`);

const digest = (text: string): string =>
  createHash('sha256').update(text).digest('base64url').slice(0, 22);
