export type StreamingSecretRedactor = {
  write(chunk: string): string;
  end(): string;
};

const CARRY_CHARACTERS = 4_096;
// Any armored private key: PKCS#8 (`PRIVATE KEY`), `ENCRYPTED`, `RSA`, `EC`, `DSA`, `OPENSSH`, and
// the PGP `PRIVATE KEY BLOCK`. A public key or a certificate has no `PRIVATE` and is left alone.
export const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gi;

// The credential names, in one place. A COMPOUND name counts wherever it appears; a WHOLE one only
// when no letter or digit comes before it (`token`, not `mytoken`).
const COMPOUND = 'api[_-]?key|(?:access|auth)[_-]?token|password|passwd';
const COMPOUND_FIELD = `${COMPOUND}|refresh[_-]?token|client[_-]?secret|private[_-]?key|cookie`;
const WHOLE = 'token|secret|(?:aws[_-]?)?(?:access[_-]?key[_-]?id|secret[_-]?access[_-]?key)';
// In source text `\n` before a name is a line break, not a letter of it.
export const CREDENTIAL_NAME = `(?:(?:(?<![a-z0-9])|(?<=\\\\[nrt]))(?:${WHOLE})|${COMPOUND_FIELD})`;
const QUOTED = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'`;
const LABELLED_VALUE = new RegExp(
  `(?<![a-z0-9])(${COMPOUND}|${WHOLE})\\s*([:=])\\s*(?:${QUOTED}|[^\\s,;]{4,})`,
  'gi',
);
/** The names that a file or a send is also checked for, with a quoted name as in JSON. */
export const CREDENTIAL_FIELD = new RegExp(
  `["']?(?:${COMPOUND_FIELD})["']?\\s*[:=]\\s*(?:${QUOTED}|[^\\s,;}]{4,})`,
  'giu',
);

// `.netrc` entries use `login <name> password <value>` with no `:`/`=` separator.
const NETRC_PASSWORD = /\b(login\s+\S+\s+password\s+)\S+/gi;
// The entry may be emitted in parts: its words may be on separate lines, and a long line is cut
// anywhere. This matches output, with its whitespace collapsed, that ends inside an entry.
const OPEN_NETRC_ENTRY =
  /\bl(?:o(?:g(?:i(?:n(?: (?:\S+(?: (?:p(?:a(?:s(?:s(?:w(?:o(?:r(?:d ?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;

// A name's value may be on a later line. This matches text, with its whitespace collapsed, that ends
// between the two.
const OPEN_LABEL = new RegExp(
  `(?:(?<![a-z0-9])(?:${COMPOUND}|${WHOLE})(?: | ?[:=] ?)|\\bBearer )$`,
  'i',
);

/** A secret, after what is shown of it (group 1). Group 2 is there when only the text ended. */
type SecretShape = {
  pattern: RegExp;
  mark: string;
  /** Where a secret too long to hold ends. One with no `end` cannot be that long. */
  end?: RegExp;
  /** What of the dropped text is kept, for an `end` that may be split. */
  keep?: RegExp;
};
// A key right after a run of token characters is not a part of that run.
const runEnd = (other: string) => ({
  end: new RegExp(`(?=${other}|-----BEGIN )`, 'i'),
  keep: /-{1,5}(?:B(?:E(?:G(?:IN?)?)?)?)?$/i,
});
type Cut = { at: number; secret?: SecretShape | undefined };
const LABEL = `((?<![a-z0-9])(?:${COMPOUND}|${WHOLE})\\s*[:=]\\s*)`;
const NETRC_SHAPE: SecretShape = {
  pattern: /(\blogin\s+\S+\s+password\s+)\S+/gi,
  mark: '[REDACTED]',
  ...runEnd('\\s'),
};
// Of two that begin at the same place, the first here says where the secret ends.
const SECRET_SHAPES: readonly SecretShape[] = [
  {
    pattern: new RegExp(
      `()${PRIVATE_KEY_BEGIN.source}[\\s\\S]*?(?:${PRIVATE_KEY_END.source}|($))`,
      'gi',
    ),
    mark: '[REDACTED_PRIVATE_KEY]',
    end: PRIVATE_KEY_END,
    keep: /[\s\S]{0,128}$/,
  },
  ...['"', "'"].map((quote) => ({
    pattern: new RegExp(`${LABEL}${quote}(?:\\\\.|[^${quote}\\\\])*(?:${quote}|(\\\\?$))`, 'gi'),
    mark: '[REDACTED]',
    // A quote that is still open after that much text may never close, and must not take the rest of
    // the output with it: the value also ends before a line of words, or before a key.
    end: new RegExp(
      `^(?:\\\\(?:[^\\r\\n]|(?=[\\r\\n]))|[^${quote}\\\\])*?(?:${quote}|(?=\\r?\\n[^\\n${quote}]*[^\\s${quote}][ \\t][^\\s${quote}]|-----BEGIN ))`,
      'i',
    ),
    // A line that may still turn out to be one of words, the start of a key, or half an escape.
    keep: /\r?\n[^\n]{0,4096}$|\r$|-{1,5}(?:B(?:E(?:G(?:IN?)?)?)?)?$|\\$(?<=(?<!\\)(?:\\\\)*\\)/i,
  })),
  { pattern: new RegExp(`${LABEL}[^\\s,;]{4,}`, 'gi'), mark: '[REDACTED]', ...runEnd('[\\s,;]') },
  {
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    mark: '[REDACTED]',
    ...runEnd('[^A-Za-z0-9._~+/=-]'),
  },
  {
    pattern: /()\b(?:(?:sk|gh[pousr]|github_pat|glpat)[_-]|xox[baprs]-)[A-Za-z0-9_-]{10,}/g,
    mark: '[REDACTED_TOKEN]',
    ...runEnd('[^A-Za-z0-9_-]'),
  },
  {
    // Without a dot by then it is other base64 of JSON, such as an inline source map.
    pattern: /()\beyJ[A-Za-z0-9_-]{8,4000}(?:\.[A-Za-z0-9_.-]*|$)/g,
    mark: '[REDACTED_JWT]',
    ...runEnd('[^A-Za-z0-9_.-]'),
  },
  // These are short, so one that is cut is only held.
  { pattern: /()-----BEGIN [A-Z0-9 ]{0,200}-{0,4}($)/gi, mark: '' },
  { pattern: /()\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, mark: '' },
  {
    pattern: /()\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]{1,256}(?::[^\s/@]{0,256})?@/gi,
    mark: '',
  },
];

class Redactor implements StreamingSecretRedactor {
  // As it arrived: redacted text put back here would hide the beginning of a secret from its rest.
  private pending = '';
  private dropping: SecretShape | undefined;
  private openNetrcEntry = '';
  private openLabel = '';

  write(chunk: string): string {
    this.pending += chunk;
    let output = '';
    for (;;) {
      if (this.dropping !== undefined) {
        const end = this.dropping.end?.exec(this.pending);
        if (end == null) {
          this.pending = this.dropping.keep?.exec(this.pending)?.[0] ?? '';
          return output;
        }
        output += this.emit(this.dropping.mark);
        this.dropping = undefined;
        this.pending = this.pending.slice(end.index + end[0].length);
      }
      const { at, secret } = this.cut();
      if (at > 0) {
        output += this.redact(this.pending.slice(0, at));
        this.pending = this.pending.slice(at);
      } else if (secret?.end !== undefined && this.pending.length > CARRY_CHARACTERS) {
        this.dropping = secret;
        // Without its first character, an opening quote is not taken for the closing one.
        this.pending = this.pending.slice(1);
      } else return output;
    }
  }

  end(): string {
    let output: string;
    if (this.dropping !== undefined) output = this.dropping.mark;
    else {
      const closed = lastPrivateKeyEnd(this.pending);
      const open = PRIVATE_KEY_BEGIN.exec(this.pending.slice(closed));
      output =
        open === null
          ? this.redact(this.pending)
          : `${this.redact(this.pending.slice(0, this.before(closed + open.index).at))}[REDACTED_PRIVATE_KEY]`;
    }
    this.pending = '';
    this.dropping = undefined;
    this.openNetrcEntry = '';
    this.openLabel = '';
    return output;
  }

  /** How much of `pending` may go out, and the secret that begins there if one stopped it. */
  private cut(): Cut {
    const { pending } = this;
    let at = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r')) + 1;
    if (at === 0) {
      if (pending.length <= CARRY_CHARACTERS) return { at };
      // No secret but a quoted value or a key has whitespace in it, so that is the best place.
      // Without any, half is kept: far more than shows what a cut would split, and each cut is worth
      // its cost when the text comes in small pieces.
      const least = pending.length - CARRY_CHARACTERS / 2;
      at = pending.length;
      while (at > least && !/\s/.test(pending[at - 1]!)) at -= 1;
    }
    return this.before(at);
  }

  /** The last place up to `at` that is not inside a secret. */
  private before(at: number): Cut {
    const { pending } = this;
    const spans: { start: number; end: number; secret?: SecretShape }[] = [];
    const find = (secret: SecretShape, before: string) => {
      for (const match of (before + pending).matchAll(secret.pattern)) {
        const start = match.index - before.length;
        const value = start + match[1]!.length;
        const end = match[2] === undefined ? start + match[0].length : Infinity;
        spans.push({ start: value, end, secret });
        // What was shown up to whitespace is remembered. A name that is cut in two is not.
        if (secret !== NETRC_SHAPE && value > start) spans.push({ start, end: value });
      }
    };
    find(NETRC_SHAPE, this.openNetrcEntry);
    for (const shape of SECRET_SHAPES) find(shape, this.openLabel);
    // From the last to begin, so that moving back never enters one that was already passed.
    spans.sort((a, b) => b.start - a.start);
    let secret: SecretShape | undefined;
    for (const span of spans) {
      if (span.start >= at || span.end <= at) continue;
      if (span.secret === undefined && /\s/.test(pending[at - 1]!)) continue;
      at = Math.max(0, span.start);
      secret = span.secret;
    }
    return { at, secret };
  }

  /** Remembers the entry or the name that `output` leaves open. */
  private emit(output: string, input = output): string {
    // Collapsed first, so padding longer than the carry does not push the entry out of it.
    const tail = (this.openNetrcEntry + output).replace(/\s+/g, ' ').slice(-CARRY_CHARACTERS);
    // The login name is shown, and only that there is one matters: a long one is not kept.
    this.openNetrcEntry = (OPEN_NETRC_ENTRY.exec(tail)?.[0] ?? '').replace(
      /^(login \S{9})\S+/i,
      '$1',
    );
    const label = OPEN_LABEL.exec((this.openLabel + input).replace(/\s+/g, ' ').slice(-64));
    this.openLabel = (label?.[0] ?? '').replace(/ (?=[:=])/, '');
    return output;
  }

  /**
   * Redacts `input`, and the value of a name or an entry that earlier output began. The entry's runs
   * on text that is already redacted, so it cannot undo what the rules in `redactSecrets` hid.
   */
  private redact(input: string): string {
    if (input === '') return '';
    const label = this.openLabel;
    const joined = redactSecrets(label + input);
    // Redacting a value also takes the whitespace before it.
    let output = joined.slice(joined.startsWith(label) ? label.length : label.trimEnd().length);
    if (this.openNetrcEntry !== '')
      output = (this.openNetrcEntry + output)
        .replace(NETRC_PASSWORD, '$1[REDACTED]')
        .slice(this.openNetrcEntry.length);
    return this.emit(output, input);
  }
}

function lastPrivateKeyEnd(input: string): number {
  const last = [...input.matchAll(new RegExp(PRIVATE_KEY_END, 'gi'))].at(-1);
  return last === undefined ? 0 : last.index + last[0].length;
}

/** `labels`: also mask the value after a credential name. A caller that masks those itself says no. */
export function redactSecrets(input: string, labels = true): string {
  // No key is closed after the last end, and each beginning there would be read to the end of the text.
  const closed = lastPrivateKeyEnd(input);
  return (
    `${input.slice(0, closed).replace(PRIVATE_KEY_BLOCK, '[REDACTED_PRIVATE_KEY]')}${input.slice(closed)}`
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]')
      // AWS long-term/temporary access key IDs are self-identifying by prefix and fixed length,
      // so this catches one embedded inline in output with no surrounding `KEY=` label at all.
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
      // Provider secret-key prefixes. The separator is `[_-]` (not just `_`) so this also catches
      // Anthropic (`sk-ant-...`) and OpenAI (`sk-proj-...`) hyphenated key shapes, not only the
      // underscore-separated GitHub/legacy OpenAI shape.
      .replace(/\b(?:sk|gh[pousr]|github_pat)[_-][A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
      .replace(
        // The lookbehind (rather than `\b`) is deliberate: `\b` treats `_`/`-` as word characters,
        // so it cannot see a keyword boundary inside `DB_PASSWORD` or `AWS_SECRET_ACCESS_KEY` — the
        // overwhelmingly common .env/CI naming convention. Requiring "not directly preceded by an
        // alnum" still rejects an unrelated compound word like `mypasswordfield`.
        labels ? LABELLED_VALUE : /(?!)/gu,
        '$1$2[REDACTED]',
      )
      // The labelled rule above cannot see a `.netrc` entry.
      .replace(NETRC_PASSWORD, '$1[REDACTED]')
      // A bare JWT (three dot-separated base64url segments, header starting `eyJ`) can appear
      // without any `token=`/`Authorization:` label at all (e.g. a cookie value, a URL fragment).
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]')
      .replace(/\bglpat-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_GITLAB_TOKEN]')
      .replace(
        /\b([a-z][a-z0-9+.-]{0,31}:\/\/)(?:[^\s/@:]{1,256})(?::[^\s/@]{0,256})?@/gi,
        '$1[REDACTED]@',
      )
  );
}

export function createStreamingSecretRedactor(): StreamingSecretRedactor {
  return new Redactor();
}
