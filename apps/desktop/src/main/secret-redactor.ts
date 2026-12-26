export type StreamingSecretRedactor = {
  write(chunk: string): string;
  end(): string;
};

const CARRY_CHARACTERS = 4_096;
// A JWT header without a dot yet is held up to this many characters.
const HELD_JWT_HEADER = 4_000;
// What follows the first dot of a JWT: a payload of JSON, or another part and its dot (JWE, whose
// key part may be empty). A header longer than what is held, or one that went out in part, needs one
// of these: without it, it is as likely other base64 with a full stop after it.
const GOES_ON = 'ey[AJ]|ew[0ko]|[A-Za-z0-9_-]{8,}\\.|\\.[A-Za-z0-9_-]{8}';
const AFTER_DOT = new RegExp(`^(?:${GOES_ON})`);
const JWT_UP_TO_DOT = new RegExp(`^eyJ[A-Za-z0-9_-]{8,}\\.(?=${GOES_ON})`);
// The end of a hidden run may be the name of what follows it: `.password=`, `-Bearer `, `.https://`.
const HIDDEN_NAME_CHARACTERS = 48;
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
const FIELD_NAME = `(?:${COMPOUND_FIELD}|${WHOLE})`;
const QUOTED_NAME = `(?:"${FIELD_NAME}"|'${FIELD_NAME}'|\\\\"${FIELD_NAME}\\\\")`;
// In source text `\n` before a name is a line break, not a letter of it.
export const CREDENTIAL_NAME = `(?:(?:(?<![a-z0-9])|(?<=\\\\[nrt]))(?:${WHOLE})|${COMPOUND_FIELD})`;
const QUOTED = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'`;
const LABELLED_VALUE = new RegExp(
  `(?<![a-z0-9])(${COMPOUND}|${WHOLE})\\s*([:=])\\s*(?:${QUOTED}|[^\\s,;]{4,})`,
  'gi',
);
// A credential name, or a word that may be a URL scheme, `login` or `Bearer`, with its separator if
// that is there too. Of a quoted value that has begun, only up to the quote. As in `redactSecrets`,
// `_` may come before a name, but not before a word.
const HIDDEN_NAME = new RegExp(
  `(?:(?<![a-z0-9])(?:${COMPOUND}|${WHOLE})[:=]["'](?=[^"'\\s]*$)|(?:(?<![a-z0-9])(?:${COMPOUND}|${WHOLE})|\\b(?!AKIA|ASIA)[a-z][a-z0-9+]{0,31})[:=]?$)`,
  'i',
);
// A later line that begins with an assignment or an entry of its own is not the value of an open
// name: taken for one, its name would be hidden and its value shown.
const STARTS_ANOTHER = new RegExp(
  `^\\s*(?:(?:${QUOTED_NAME}|(?:export\\s+)?(?:[a-z0-9_.-]{0,64}[_.-])?(?:${COMPOUND}|${WHOLE})["']?)\\s*[:=]|(?:Bearer|login)\\s)`,
  'i',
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
  `(?:(?:${QUOTED_NAME}|(?<![a-z0-9])(?:${COMPOUND}|${WHOLE}))(?: | ?[:=] ?)|\\bBearer )$`,
  'i',
);

/** A secret, after what is shown of it (group 1). Group 2 is there when only the text ended. */
type SecretShape = {
  pattern: RegExp;
  mark: string;
  /** Where a secret too long to hold ends. Group 1, if present, is an incomplete escape to keep. */
  end?: RegExp;
  /** Skip the opening delimiter before looking for the end. */
  openingLength?: number;
  /** What of the dropped text is kept, for an `end` that may be split. */
  keep?: RegExp;
  /**
   * Whether a match of `pattern` in `text` is one. Every match is, without this. `continued`: it
   * began in output that is already gone.
   */
  accepts?: (match: RegExpMatchArray, text: string, continued: boolean) => boolean;
  /**
   * It is a run that may end in the name of the next secret, which must be seen after a drop. A name
   * that matches `takes` is not one: in `redactSecrets` this secret's rule runs first and takes it.
   */
  namesNext?: { takes?: RegExp };
};
// A key right after a run of token characters is not a part of that run.
// What is kept of it, its last characters, holds that name or the start of a key.
const runEnd = (other: string, takes: RegExp | undefined = /^login/i) => ({
  end: new RegExp(`(?=${other}|-----BEGIN )`, 'i'),
  namesNext: takes === undefined ? {} : { takes },
});
type Cut = { at: number; secret?: SecretShape | undefined };
const LABEL = `((?<![a-z0-9])(?:${COMPOUND}|${WHOLE})\\s*[:=]\\s*)`;
// Only string values of quoted names are masked. Keep both delimiters, including when the JSON
// itself was stringified: then \" closes the value, \\\" is data and four backslashes are data.
const QUOTED_FIELDS: readonly SecretShape[] = ['"', "'", '\\"'].map((quote) => {
  const escaped = quote.length === 2;
  const delimiter = escaped ? '\\\\"' : quote;
  const unit = escaped
    ? /(?:[^\\"]|\\{4}|\\{3}"|\\{1,3}[^\\"])/.source
    : `(?:\\\\[\\s\\S]|[^${quote}\\\\])`;
  const value = `${unit}*(?:${delimiter}|(\\\\{0,${escaped ? 3 : 1}}$))`;
  return {
    pattern: new RegExp(`(${QUOTED_NAME}\\s*[:=]\\s*)${delimiter}(?!${delimiter})${value}`, 'gi'),
    mark: `${quote}[REDACTED]${quote}`,
    openingLength: quote.length,
    end: new RegExp(`^${value}`),
  };
});
const NETRC_SHAPE: SecretShape = {
  pattern: /(\blogin\s+\S+\s+password\s+)\S+/gi,
  mark: '[REDACTED]',
  ...runEnd('\\s'),
};
const JWT_SHAPE: SecretShape = {
  // With its dot a header may be of any length (certificates are put in one). The last branch takes
  // a whole run, so no later `eyJ` in it is read to its end again.
  pattern: new RegExp(
    `()\\beyJ(?:(?:[A-Za-z0-9_-]{8,${HELD_JWT_HEADER}}\\.|[A-Za-z0-9_-]{8,}\\.(?=${GOES_ON}))[A-Za-z0-9_.-]*|[A-Za-z0-9_-]*)`,
    'g',
  ),
  mark: '[REDACTED_JWT]',
  // A long run without a dot is other base64 of JSON, such as an inline source map. A shorter one
  // that only the text ended may still get its dot.
  accepts: ([found], text, continued) => {
    const dot = found.indexOf('.');
    if (dot >= 0) return !continued || AFTER_DOT.test(found.slice(dot + 1));
    return (
      text.endsWith(found) &&
      found.length >= 'eyJ'.length + 8 &&
      found.length <= 'eyJ'.length + HELD_JWT_HEADER
    );
  },
  ...runEnd('[^A-Za-z0-9_.-]'),
  // Its rule runs after the others, so it takes no name from them.
  namesNext: {},
};
// Of two that begin at the same place, the first here says where the secret ends.
const SECRET_SHAPES: readonly SecretShape[] = [
  ...QUOTED_FIELDS,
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
    ...runEnd('[^A-Za-z0-9._~+/=-]', /^(?:login|bearer)/i),
  },
  {
    pattern: /()\b(?:(?:sk|gh[pousr]|github_pat|glpat)[_-]|xox[baprs]-)[A-Za-z0-9_-]{10,}/g,
    mark: '[REDACTED_TOKEN]',
    ...runEnd('[^A-Za-z0-9_-]'),
  },
  JWT_SHAPE,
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
  // Whether the line of `openLabel` has ended, so that its value is on a later one.
  private openLabelLineEnded = false;
  // The first letters of what may be a JWT header, when output ended inside it.
  private openHeader = '';

  write(chunk: string): string {
    this.pending += chunk;
    let output = '';
    for (;;) {
      if (this.dropping !== undefined) {
        const end = this.dropping.end?.exec(this.pending);
        if (end?.[1] !== undefined) {
          this.pending = end[1];
          return output;
        }
        if (end == null) {
          const { keep, namesNext } = this.dropping;
          this.pending =
            namesNext === undefined
              ? (keep?.exec(this.pending)?.[0] ?? '')
              : this.pending.slice(-HIDDEN_NAME_CHARACTERS);
          return output;
        }
        output += this.emit(this.dropping.mark);
        const next = this.dropping.namesNext;
        if (next !== undefined) this.openName(this.pending.slice(0, end.index), next.takes);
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
        this.pending = this.pending.slice(secret.openingLength ?? 1);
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
    this.openLabelLineEnded = false;
    this.openHeader = '';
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
      const text = before + pending;
      for (const match of text.matchAll(secret.pattern)) {
        const continued = this.openHeader !== '' && match.index === 0;
        if (secret.accepts?.(match, text, continued) === false) continue;
        const start = match.index - before.length;
        const value = start + match[1]!.length;
        const end = match[2] === undefined ? start + match[0].length : Infinity;
        spans.push({ start: value, end, secret });
        // What was shown up to whitespace is remembered. A name that is cut in two is not.
        if (secret !== NETRC_SHAPE && value > start) spans.push({ start, end: value });
      }
    };
    find(NETRC_SHAPE, this.openNetrcEntry);
    // A name and a header are never both open: a name ends with a space or its separator.
    for (const shape of SECRET_SHAPES) find(shape, this.openHeader || this.openLabel);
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

  /** Lets the rules see the name that `hidden` ends with, when what follows it comes. */
  private openName(hidden: string, takes?: RegExp): void {
    let name = HIDDEN_NAME.exec(hidden.slice(-HIDDEN_NAME_CHARACTERS))?.[0] ?? '';
    if (takes?.test(name) === true) name = '';
    this.openLabel = name;
    this.openLabelLineEnded = false;
    if (name.toLowerCase() === 'login') this.openNetrcEntry = name;
  }

  /** Remembers the entry, the name or the JWT header that `output` leaves open. */
  private emit(output: string, input = output): string {
    // Collapsed first, so padding longer than the carry does not push the entry out of it. A JWT
    // takes the `-login` right after it into its mark, so then the input is read too: without the
    // passwords, as one may end in `login`.
    const open = (text: string) =>
      OPEN_NETRC_ENTRY.exec(text.replace(/\s+/g, ' ').slice(-CARRY_CHARACTERS))?.[0];
    const entry =
      open(this.openNetrcEntry + output) ??
      (output.includes(JWT_SHAPE.mark)
        ? open((this.openNetrcEntry + input).replace(NETRC_PASSWORD, '$1[REDACTED]'))
        : undefined);
    // The login name is shown, and only that there is one matters: a long one is not kept.
    this.openNetrcEntry = (entry ?? '').replace(/^(login \S{9})\S+/i, '$1');
    const label = OPEN_LABEL.exec((this.openLabel + input).replace(/\s+/g, ' ').slice(-64));
    this.openLabel = (label?.[0] ?? '').replace(/ (?=[:=])/, '');
    this.openLabelLineEnded = this.openLabel !== '' && /[\r\n][^\S\r\n]*$/.test(input);
    this.openHeader = openJwtHeader(this.openHeader, input);
    return output;
  }

  /**
   * Redacts `input`, and the value of a name or an entry that earlier output began. The entry's runs
   * on text that is already redacted, so it cannot undo what the rules in `redactSecrets` hid. What
   * follows a header that went out in part is hidden here: `redactSecrets` needs all of a JWT.
   */
  private redact(input: string): string {
    if (input === '') return '';
    const header = this.openHeader;
    let hidden = 0;
    if (header !== '' && JWT_UP_TO_DOT.test(header + input)) {
      const text = header + input;
      hidden = (JWT_SHAPE.end!.exec(text)?.index ?? text.length) - header.length;
      this.openName(input.slice(0, hidden));
    }
    const another = this.openLabelLineEnded && STARTS_ANOTHER.test(input);
    const label = another ? '' : this.openLabel;
    const joined = redactSecrets(label + input.slice(hidden));
    // Redacting a value also takes the whitespace before it, or its opening quote.
    const kept = joined.startsWith(label) ? label : label.trimEnd().replace(/["']$/, '');
    let output = joined.slice(kept.length);
    if (this.openNetrcEntry !== '')
      output = (this.openNetrcEntry + output)
        .replace(NETRC_PASSWORD, '$1[REDACTED]')
        .slice(this.openNetrcEntry.length);
    // The mark goes on after the entry is remembered: it is not part of one.
    output = this.emit(output, input);
    return hidden > 0 ? `${JWT_SHAPE.mark}${output}` : output;
  }
}

/**
 * The first letters of a JWT header that `open` followed by `output` ends inside, or ''. No more is
 * kept than shows that there is a header, so what is carried stays small however long it is.
 */
function openJwtHeader(open: string, output: string): string {
  // Read from the end: an expression ending in `$` would try every place in a long run.
  let at = output.length;
  while (at > 0 && /[A-Za-z0-9_-]/.test(output[at - 1]!)) at -= 1;
  const run = at === 0 ? open + output : output.slice(at);
  const start = /\beyJ/.exec(run);
  return start === null ? '' : run.slice(start.index, start.index + 'eyJ'.length + 8);
}

function lastPrivateKeyEnd(input: string): number {
  const last = [...input.matchAll(new RegExp(PRIVATE_KEY_END, 'gi'))].at(-1);
  return last === undefined ? 0 : last.index + last[0].length;
}

/** `labels`: also mask the value after a credential name. A caller that masks those itself says no. */
export function redactSecrets(input: string, labels = true): string {
  // No key is closed after the last end, and each beginning there would be read to the end of the text.
  const closed = lastPrivateKeyEnd(input);
  let text = `${input.slice(0, closed).replace(PRIVATE_KEY_BLOCK, '[REDACTED_PRIVATE_KEY]')}${input.slice(closed)}`;
  if (labels) {
    for (const { pattern, mark } of QUOTED_FIELDS) text = text.replace(pattern, `$1${mark}`);
  }
  return (
    text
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
      // Consume even a failed header once: a later -eyJ in the same run has the same dots and tail.
      .replace(
        /\beyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)?/g,
        (match: string, tail?: string) => (tail === undefined ? match : '[REDACTED_JWT]'),
      )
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
