import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  entriesFor,
  isHarmlessSetting,
  readRepositories,
  type GitBaseline,
  type GitState,
} from './command-review-git';
import { claimsSetting } from './command-review-request';

type Note = {
  /** What the user set, as far as Main can tell. */
  trusted: GitState;
  /** The settings as the last Turn left them, or null while the app may still change them. */
  seen: GitState | null;
};
type Turn = {
  taskId: string;
  roots: readonly string[];
  repositories: Set<string>;
  /** Where the user had a push sent to in this Turn. */
  sentTo: Set<string>;
  over: boolean;
};

/**
 * One note for each repository, of digests only: a setting may hold a password. And one for each
 * folder a Turn is at work in, until what the Turn left there has been read.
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

  constructor(
    private readonly store: GitNoteStore,
    /** Whether something the Turn started, or a Runtime that did not stop, may still write. */
    private readonly isBusy: (taskId: string, turnId: string) => boolean,
  ) {}

  get(repository: string): GitState | undefined {
    return this.notes.get(repository)?.trusted;
  }

  /** `said` is what the user starts the Turn with, before the app does anything in it. */
  begin(taskId: string, turnId: string, roots: readonly string[], said = ''): void {
    this.settle();
    const found = readRepositories(roots);
    const starts = [...found].map(([repository, now]) => {
      const trusted = this.trustedAtStart(repository, now);
      const own = idsOf(trusted);
      const claimed = now.entries.filter(
        (entry) =>
          !own.has(entryId(entry)) &&
          !isHarmlessSetting(entry.key, entry.value) &&
          claimsSetting(said, entry.key),
      );
      return [repository, { ...trusted, entries: [...trusted.entries, ...claimed] }] as const;
    });
    for (const root of roots) this.store.writeGitNote(workNote(root), '{}');
    for (const [repository, trusted] of starts) {
      this.notes.set(repository, { trusted, seen: null });
      // Should the app end without seeing this Turn's end, only this much is the user's.
      this.write(repository, { known: [...idsOf(trusted)].map(digest) });
    }
    this.turns.set(turnId, {
      taskId,
      roots,
      repositories: new Set(found.keys()),
      sentTo: new Set(),
      over: false,
    });
  }

  /** The user asked for a push to these addresses, and it was let through. */
  sent(turnId: string, urls: readonly string[]): void {
    for (const url of urls) this.turns.get(turnId)?.sentTo.add(url);
  }

  end(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (turn === undefined) return;
    turn.over = true;
    this.settle();
  }

  /** The app is closing, and what the Turns started has stopped. */
  endAll(): void {
    for (const turn of this.turns.values()) turn.over = true;
    this.settle();
  }

  private trustedAtStart(repository: string, now: GitState): GitState {
    const note = this.notes.get(repository);
    if (note !== undefined)
      return note.seen === null ? note.trusted : withChanges(note.trusted, note.seen, now);
    const stored = this.read(repository);
    if (stored?.known !== undefined) {
      const known = new Set(stored.known);
      return pick(now, (id) => known.has(digest(id)));
    }
    const unknown = new Set(stored?.unknown);
    // One that appeared under a Turn at work, or one whose end nobody saw, is that Turn's.
    let made = [...this.turns.values()].some((turn) => holds(turn, repository, now));
    for (let folder = now.top; !made; folder = dirname(folder)) {
      made = stored === null && this.store.readGitNote(workNote(folder)) !== null;
      if (dirname(folder) === folder) break;
    }
    return pick(now, (id) => !made && !unknown.has(digest(id)));
  }

  /** Reads what the Turns that are over left behind, once nothing of them can write any more. */
  private settle(): void {
    const settled = [...this.turns].filter(
      ([turnId, turn]) => turn.over && !this.isBusy(turn.taskId, turnId),
    );
    for (const [turnId] of settled) this.turns.delete(turnId);
    for (const [, turn] of settled) {
      let late = false;
      for (const [repository, now] of readRepositories(turn.roots, () => (late = true))) {
        const before = this.notes.get(repository)?.trusted ?? pick(now, () => false);
        const own = idsOf(before);
        const trusted = {
          ...before,
          entries: [
            ...before.entries,
            ...entriesFor(now, turn.sentTo).filter((entry) => !own.has(entryId(entry))),
          ],
        };
        const quiet = ![...this.turns.values()].some((other) => holds(other, repository, now));
        this.notes.set(repository, { trusted, seen: quiet ? now : null });
        if (!quiet) continue;
        const known = idsOf(trusted);
        const unknown = [...idsOf(now)].filter((id) => !known.has(id)).map(digest);
        this.write(repository, unknown.length === 0 ? null : { unknown });
      }
      // A repository of the Turn's may be left unread.
      for (const root of late ? [] : turn.roots)
        if (![...this.turns.values()].some(({ roots }) => roots.includes(root)))
          this.store.writeGitNote(workNote(root), null);
    }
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
const nestedId = (setting: string) => `nested:${setting}`;
const hookId = ({ name, digest }: GitState['hooks'][number]) => `hook:${name}:${digest}`;
const idsOf = (state: GitState): Set<string> =>
  new Set([
    ...state.entries.map(entryId),
    ...state.nested.map(nestedId),
    ...state.hooks.map(hookId),
  ]);
const pick = (state: GitState, keep: (id: string) => boolean): GitState => ({
  ...state,
  entries: state.entries.filter((entry) => keep(entryId(entry))),
  nested: state.nested.filter((setting) => keep(nestedId(setting))),
  hooks: state.hooks.filter((hook) => keep(hookId(hook))),
});

/** The user's settings with what the user changed since `seen`. */
function withChanges(trusted: GitState, seen: GitState, now: GitState): GitState {
  const own = idsOf(trusted);
  const left = idsOf(seen);
  const present = idsOf(now);
  // Overwritten or removed by the Turn: it may put them back.
  const missing = pick(trusted, (id) => !left.has(id) && !present.has(id));
  const here = pick(now, (id) => own.has(id) || !left.has(id));
  // Another worktree has settings and hooks of its own, which nobody read when that Turn ended.
  const elsewhere = seen.gitDir !== now.gitDir;
  return {
    ...now,
    entries: [
      ...missing.entries,
      ...here.entries.filter((entry) => !elsewhere || !entry.ofWorktree || own.has(entryId(entry))),
    ],
    nested: [...missing.nested, ...here.nested],
    hooks: [...missing.hooks, ...here.hooks.filter((hook) => !elsewhere || own.has(hookId(hook)))],
  };
}

const holds = (turn: Turn, repository: string, { top }: GitState): boolean =>
  turn.repositories.has(repository) ||
  turn.roots.some((root) => {
    const from = relative(root, top);
    return !isAbsolute(from) && !/^\.\.(?:[\\/]|$)/u.test(from);
  });

const workNote = (folder: string): string => {
  let real = resolve(folder);
  try {
    real = realpathSync.native(real);
  } catch {
    // Not there: no repository is read below it either.
  }
  return digest(`work:${real}`);
};

const digest = (text: string): string =>
  createHash('sha256').update(text).digest('base64url').slice(0, 22);
