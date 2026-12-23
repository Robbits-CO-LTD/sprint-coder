export type TerminalOutputSanitizer = {
  write(chunk: string): string;
  end(): string;
};

type State = 'text' | 'escape' | 'csi' | 'osc' | 'oscEscape' | 'string' | 'stringEscape';

/**
 * What the redaction rules need to find anything, looked for in the ASCII characters alone, so that
 * spaces or unreadable characters inside a name do not hide it. Broader than the rules on purpose,
 * but not so broad that `1 passed` or `keyboard` counts. `://` alone counts: the `@` that makes it
 * a credential can come much later.
 */
const CREDENTIAL_HINT =
  /passw|token|secret|private|(?:api|access)[_-]?key|cookie|bearer|login|:\/\/|eyj|akia|asia|sk[_-]|gh[pousr][_-]|github_pat|xox|glpat/iu;
/** Longer than every hint, for one that two chunks share. */
const HINT_CARRY = 16;
const MAX_HELD_CHARACTERS = 16 * 1024;

class StreamingTerminalOutputSanitizer implements TerminalOutputSanitizer {
  private state: State = 'text';
  private controlBytes = 0;
  private readonly maxControlBytes = 64 * 1024;
  /** The character before, if it was shown: a removed one does not part what is around it. */
  private previous = '';
  /** The line so far has a byte that UTF-8 cannot read. */
  private unreadableLine = false;
  /** The line of a suspect control sequence so far; undefined outside such a sequence. */
  private held: string | undefined;
  /** The end of the ASCII characters that were shown or given back. */
  private hintTail = '';
  private hinted = false;

  /**
   * `codePageText`: the input is read as UTF-8 but can be code page text. A C1 character that opens
   * a sequence right after a character beyond ASCII, on a line with unreadable bytes, is then
   * usually not a control: in Japanese, つ人 is read that way. ASCII right before it is never taken
   * for that, so a name that the sequence cuts in two stays cut as it was. The sequence is still
   * left out as before, except that its complete lines are given back as long as neither they nor
   * anything before them looks like it names a credential. The first one that does ends this for
   * the rest of the stream.
   */
  constructor(private readonly codePageText = false) {}

  write(chunk: string): string {
    let output = '';
    // Shown but not yet noted; kept apart so that noting it never reads `output` again.
    let fresh = '';
    const note = (): void => {
      this.noteShown(fresh);
      output += fresh;
      fresh = '';
    };
    for (const character of chunk) {
      const previous = this.previous;
      this.previous = '';
      const unreadableLine = this.unreadableLine;
      if (character === '\n' || character === '\r') this.unreadableLine = false;
      else if (character === '\ufffd') this.unreadableLine = true;
      if (this.held !== undefined) {
        note();
        output += this.hold(character);
      }
      switch (this.state) {
        case 'text':
          if (this.codePageText && unreadableLine && isCodePageOpener(previous, character)) {
            note();
            if (!this.hinted) this.held = '';
          }
          if (character === '\u001b') this.enter('escape');
          else if (character === '\u009b') this.enter('csi');
          else if (character === '\u009d') this.enter('osc');
          else if (character === '\u0090' || character === '\u009e' || character === '\u009f')
            this.enter('string');
          else if (
            character === '\n' ||
            character === '\r' ||
            character === '\t' ||
            (!isControl(character) && !isBidiOverride(character))
          ) {
            fresh += character;
            this.previous = character;
          }
          break;
        case 'escape':
          if (character === '[') this.enter('csi');
          else if (character === ']') this.enter('osc');
          else if (character === 'P' || character === '^' || character === '_')
            this.enter('string');
          else this.reset();
          break;
        case 'csi':
          if (isCsiFinal(character)) this.reset();
          else this.countControlByte();
          break;
        case 'osc':
          if (character === '\u0007' || character === '\u009c') this.reset();
          else if (character === '\u001b') this.state = 'oscEscape';
          else this.countControlByte();
          break;
        case 'oscEscape':
          if (character === '\\') this.reset();
          else {
            this.state = 'osc';
            this.countControlByte();
          }
          break;
        case 'string':
          if (character === '\u009c') this.reset();
          else if (character === '\u001b') this.state = 'stringEscape';
          else this.countControlByte();
          break;
        case 'stringEscape':
          if (character === '\\') this.reset();
          else {
            this.state = 'string';
            this.countControlByte();
          }
          break;
      }
      // The control sequence ended after all: the unfinished line stays left out. A name in it
      // counts all the same: such a start takes the first letter of `password`.
      if (this.state === 'text' && this.held !== undefined) {
        this.release();
        this.held = undefined;
      }
    }
    note();
    return output;
  }

  end(): string {
    const rest = this.held === undefined ? '' : this.release();
    this.reset();
    this.held = undefined;
    return rest;
  }

  /** Collects a suspect sequence; returns its line once it is complete and may be shown. */
  private hold(character: string): string {
    this.held += character;
    if (this.held!.length > MAX_HELD_CHARACTERS) {
      this.hinted = true;
      this.held = undefined;
      return '';
    }
    if (character !== '\n' && character !== '\r') return '';
    const line = this.release();
    if (!this.hinted) this.held = '';
    else this.held = undefined;
    return line;
  }

  /** The held line without its controls, or nothing if it is not to be shown. */
  private release(): string {
    const line = this.held!;
    this.noteShown(line);
    const reader = new StreamingTerminalOutputSanitizer();
    let text = '';
    let previous = '';
    for (const character of line) {
      if (!isCodePageOpener(previous, character)) text += reader.write(character);
      previous = character;
    }
    // A real control sequence that does not end in the line: how a name in it reads is not known,
    // so nothing is given back from here on.
    if (reader.state !== 'text') {
      this.hinted = true;
      return '';
    }
    this.noteShown(text);
    return this.hinted ? '' : text;
  }

  private noteShown(text: string): void {
    if (!this.codePageText || this.hinted || text === '') return;
    const seen = this.hintTail + text.replace(/[^!-~]+/gu, '');
    this.hinted = CREDENTIAL_HINT.test(seen);
    this.hintTail = seen.slice(-HINT_CARRY);
  }

  private enter(state: State): void {
    this.state = state;
    this.controlBytes = 0;
  }

  private reset(): void {
    this.state = 'text';
    this.controlBytes = 0;
  }

  private countControlByte(): void {
    // Once a control string exceeds the inspection budget, keep discarding it
    // until its real terminator. Resetting to text here would fail open and
    // expose the tail of an unterminated OSC/DCS payload.
    if (this.controlBytes <= this.maxControlBytes) this.controlBytes += 1;
  }
}

/** A C1 character that opens a sequence, right after a character that is not ASCII. */
function isCodePageOpener(previous: string, character: string): boolean {
  return previous.charCodeAt(0) > 0x7f && /^[\u0090\u009b\u009d-\u009f]$/u.test(character);
}

function isControl(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function isCsiFinal(character: string): boolean {
  const code = character.charCodeAt(0);
  return code >= 0x40 && code <= 0x7e;
}

function isBidiOverride(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

export const sanitizeTerminalOutput = Object.assign(
  (input: string): string => {
    const sanitizer = new StreamingTerminalOutputSanitizer();
    return sanitizer.write(input) + sanitizer.end();
  },
  {
    createStream: (options?: { codePageText?: boolean }): TerminalOutputSanitizer =>
      new StreamingTerminalOutputSanitizer(options?.codePageText),
  },
);
