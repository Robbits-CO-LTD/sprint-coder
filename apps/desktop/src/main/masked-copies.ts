import { readFile } from 'node:fs/promises';
import type { FileRevisionRegistry } from './file-revision';
import { CREDENTIAL_NAME } from './secret-redactor';

type WrittenFile = Readonly<{
  path: string;
  canonicalPath: string;
  canonicalDestination: string | null;
  destination: string | null;
  preImage: string | null;
  postImage: string | null;
}>;
type Copy = { path: string; lines: ReadonlySet<string> };

const MAX_TASKS = 100;
const MAX_FILES = 500;
const MASK = '[REDACTED';
/** The name of a credential right before a mask, however its line is written. */
const NAMED_MASK = new RegExp(
  `([\\w-]{0,64}${CREDENTIAL_NAME})["'\`\\])]{0,3}[ \\t]{0,20}(?:=>|:?=|:)[ \\t]{0,20}["'\`]?\\[REDACTED`,
  'giu',
);

export const MASKED_COPY_NOTE =
  '書いた文に伏せ字 [REDACTED…] があります。秘密を伏せて読んだファイルの写しなら、本当の値は元のファイルにしかありません。元のファイルを消さないでください。移す時は apply_patch の rename を使ってください。';

/**
 * The files of a Task that masks were written to. The value behind such a mask may be left only in the
 * file it was read from, so that file may not go while the copy stands. One patch that does both is
 * refused where it is made (`assertNoRedactionWrittenBack`); this is for two calls, one after the other.
 */
export class MaskedCopies {
  private static readonly all = new WeakMap<FileRevisionRegistry, MaskedCopies>();
  private readonly tasks = new Map<string, Map<string, Copy>>();

  /** Those of the tools that share one registry of what was read. */
  static of(revisions: FileRevisionRegistry): MaskedCopies {
    const copies = this.all.get(revisions) ?? new MaskedCopies();
    this.all.set(revisions, copies);
    return copies;
  }

  /** Remembers what a committed patch wrote, and returns what to tell whoever wrote a mask. */
  record(taskId: string, files: readonly WrittenFile[]): string | undefined {
    const task = this.tasks.get(taskId) ?? new Map<string, Copy>();
    let isWritten = false;
    for (const file of files) {
      const { canonicalPath, canonicalDestination, preImage, postImage } = file;
      const known = task.get(canonicalPath);
      if (canonicalDestination !== null) {
        if (known === undefined) continue;
        task.delete(canonicalPath);
        task.set(canonicalDestination, { ...known, path: file.destination ?? file.path });
        continue;
      }
      if (postImage === null) {
        task.delete(canonicalPath);
        continue;
      }
      const held = new Set(maskedLines(preImage ?? ''));
      const lines = maskedLines(postImage).filter((line) => !held.has(line));
      if (lines.length === 0) continue;
      isWritten = true;
      task.set(canonicalPath, {
        path: file.path,
        lines: new Set([...(known?.lines ?? []), ...lines]),
      });
      if (task.size > MAX_FILES) task.delete(task.keys().next().value!);
    }
    if (task.size > 0) {
      this.tasks.delete(taskId);
      this.tasks.set(taskId, task);
      if (this.tasks.size > MAX_TASKS) this.tasks.delete(this.tasks.keys().next().value!);
    }
    return isWritten ? MASKED_COPY_NOTE : undefined;
  }

  has(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  /**
   * The file that still holds one of `masks`, the lines another file was shown with, once the patch
   * of `files` is done: what it deletes or corrects itself holds no copy any more.
   */
  async find(
    taskId: string,
    masks: ReadonlySet<string>,
    files: readonly Pick<WrittenFile, 'canonicalPath' | 'postImage'>[],
  ): Promise<string | undefined> {
    const after = new Map(files.map((file) => [file.canonicalPath, file.postImage ?? '']));
    const names = new Set([...masks].flatMap(namesOf));
    for (const [canonicalPath, { path, lines }] of this.tasks.get(taskId) ?? []) {
      const alike = [...lines].filter(
        (line) =>
          (masks.has(line) && !isBareMask(line)) || namesOf(line).some((name) => names.has(name)),
      );
      if (alike.length === 0) continue;
      // It may have been changed or removed since, by hand or by a command.
      const now =
        after.get(canonicalPath) ?? (await readFile(canonicalPath, 'utf8').catch(() => ''));
      const left = new Set(maskedLines(now));
      if (alike.some((line) => left.has(line))) return path;
    }
    return undefined;
  }
}

const maskedLines = (text: string): string[] =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.includes(MASK));

/** `# [REDACTED]` stands in any masked file, and tells nothing of which one was copied. */
const isBareMask = (line: string): boolean =>
  !/[\p{L}\p{N}]/u.test(line.replaceAll('[REDACTED]', ''));

const namesOf = (line: string): string[] =>
  [...line.matchAll(NAMED_MASK)].map(([, name]) => name!.replace(/[_-]/gu, '').toLowerCase());
