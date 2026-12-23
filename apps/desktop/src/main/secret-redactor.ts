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

/**
 * How the text that `redactSecrets` hides can begin, for a reader that must not lose its first
 * letter. A web address is hidden without it too, unless what is left is no scheme (`s3://`).
 */
export const SECRET_START = new RegExp(
  `^(?:(?:\\\\[nrt])?${CREDENTIAL_NAME}|login\\s|Bearer\\s|A(?:KI|SI)A|(?:sk|gh[pousr]|github_pat)[_-]|eyJ|xox[baprs]-|glpat-|[a-z](?:[0-9+.-][a-z0-9+.-]*)?://)`,
  'i',
);

class Redactor implements StreamingSecretRedactor {
  private pending = '';
  private discardingPrivateKey = false;
  private openNetrcEntry = '';

  write(chunk: string): string {
    return this.remember(this.advance(chunk));
  }

  end(): string {
    const output = this.finish();
    this.openNetrcEntry = '';
    return output;
  }

  private remember(output: string): string {
    if (output === '') return output;
    // Collapsed first, so padding longer than the carry does not push the entry out of it.
    const tail = (this.openNetrcEntry + output).replace(/\s+/g, ' ').slice(-CARRY_CHARACTERS);
    this.openNetrcEntry = OPEN_NETRC_ENTRY.exec(tail)?.[0] ?? '';
    return output;
  }

  /**
   * Redacts `input`, and the password of an entry that earlier output began. The latter runs on
   * text that is already redacted, so it cannot undo what the rules in `redactSecrets` hid.
   */
  private redact(input: string): string {
    const redacted = redactSecrets(input);
    if (this.openNetrcEntry === '') return redacted;
    return (this.openNetrcEntry + redacted)
      .replace(NETRC_PASSWORD, '$1[REDACTED]')
      .slice(this.openNetrcEntry.length);
  }

  private advance(chunk: string): string {
    this.pending += chunk;
    if (this.discardingPrivateKey) {
      const end = PRIVATE_KEY_END.exec(this.pending);
      if (end === null) {
        this.pending = this.pending.slice(-128);
        return '';
      }
      this.discardingPrivateKey = false;
      this.pending = this.pending.slice(end.index + end[0].length);
      this.openNetrcEntry = '';
      return `[REDACTED_PRIVATE_KEY]${this.advance('')}`;
    }
    const begin = PRIVATE_KEY_BEGIN.exec(this.pending);
    const privateKeyOpen = begin !== null;
    const privateKeyClosed = PRIVATE_KEY_END.test(this.pending);
    if (privateKeyOpen && !privateKeyClosed && this.pending.length > CARRY_CHARACTERS) {
      const safePrefix = this.redact(this.pending.slice(0, begin.index));
      this.pending = this.pending.slice(-128);
      this.discardingPrivateKey = true;
      return safePrefix;
    }
    if (!privateKeyOpen || privateKeyClosed) {
      const newline = Math.max(this.pending.lastIndexOf('\n'), this.pending.lastIndexOf('\r'));
      if (newline >= 0) {
        const output = this.redact(this.pending.slice(0, newline + 1));
        this.pending = this.pending.slice(newline + 1);
        return output;
      }
    }
    if (this.pending.length <= CARRY_CHARACTERS) return '';
    const redacted = this.redact(this.pending);
    const emitLength = Math.max(0, redacted.length - CARRY_CHARACTERS);
    const output = redacted.slice(0, emitLength);
    this.pending = redacted.slice(emitLength);
    return output;
  }

  private finish(): string {
    if (
      this.discardingPrivateKey ||
      (PRIVATE_KEY_BEGIN.test(this.pending) && !PRIVATE_KEY_END.test(this.pending))
    ) {
      this.pending = '';
      this.discardingPrivateKey = false;
      return '[REDACTED_PRIVATE_KEY]';
    }
    const output = this.redact(this.pending);
    this.pending = '';
    return output;
  }
}

/** `labels`: also mask the value after a credential name. A caller that masks those itself says no. */
export function redactSecrets(input: string, labels = true): string {
  // No key is closed after the last end, and each beginning there would be read to the end of the text.
  const last = [...input.matchAll(new RegExp(PRIVATE_KEY_END, 'gi'))].at(-1);
  const closed = last === undefined ? 0 : last.index + last[0].length;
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
