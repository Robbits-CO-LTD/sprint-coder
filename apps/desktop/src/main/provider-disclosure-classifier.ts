import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  BLOCK_VALUE,
  FILE_PATH,
  WIDE_KEY,
  findCredentialLabels,
  findValuesAround,
  hideHarmlessLabels,
  isCodeFile,
  maskLikelyValues,
  maskNamedWords,
  maskValues,
  widenLabels,
  type CredentialText,
} from './code-credential-values';
import { strictFileCopy, valuelessFileCopy } from './strict-file-copy';
import { valuelessIn, withPlainSigns } from './valueless-source';
import {
  CREDENTIAL_FIELD,
  CREDENTIAL_NAME,
  PRIVATE_KEY_BEGIN,
  redactSecrets,
} from './secret-redactor';

export const PROVIDER_DISCLOSURE_CLASSIFIER_VERSION = 'provider-disclosure-v7';
/** The masked text is the strict copy, which may be handed over without asking. */
export const STRICT_DISCLOSURE_VERSION = 'provider-disclosure-v7-strict';

export type ProviderDisclosureClassification = 'safe' | 'sensitive' | 'uncertain';

export type ProviderDisclosureAssessment = Readonly<{
  classification: ProviderDisclosureClassification;
  reasons: readonly string[];
  sourceDigest: string;
  disclosedDigest: string;
  redactedContent: string;
  preview: string;
  classifierVersion:
    typeof PROVIDER_DISCLOSURE_CLASSIFIER_VERSION | typeof STRICT_DISCLOSURE_VERSION;
  /** The masked text is a strict copy of code: a word left after a credential name is a name. */
  copiedAs?: 'code';
}>;

/** What stands for a file that is not handed over at all. */
export const WITHHELD_FILE = '[REDACTED_UNCERTAIN_CREDENTIAL_FILE]';
const DOCUMENT = /\.(?:md|markdown|txt|html?)$/iu;
const CREDENTIAL_FILENAME =
  /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|credentials?|secrets?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|service[-_.]?account(?:\.json)?)$/iu;
// A user name this app already masked (`://[REDACTED]@`) is not one.
const URI_USERINFO =
  /\b([a-z][a-z0-9+.-]{0,31}:\/\/)(?!\[REDACTED\]@)([^\s/@:]{1,256})(?::([^\s/@]{0,256}))?@/giu;
/**
 * A private key whose end is missing: nothing after it can be told from the key. Code that only looks
 * for the marker (`includes('-----BEGIN PRIVATE KEY-----')`) loses the marker alone.
 */
const OPEN_PRIVATE_KEY = new RegExp(
  `${PRIVATE_KEY_BEGIN.source}(?:(?=["'\`]\\s*[)\\];])|[^]*)`,
  'giu',
);
const SLACK_TOKEN = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu;
const GITLAB_TOKEN = /\bglpat-[A-Za-z0-9_-]{10,}\b/gu;
const PROVIDER_TOKEN =
  /\b(?:sk-(?:ant|proj)-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,})\b/gu;
const COOKIE_VALUE = /(?<![a-z0-9_-])(?:set-cookie|cookie)\s*[:=]\s*[^\r\n]{8,}/giu;
/**
 * A URL whose path is itself the credential: anyone holding it can post as the hook or the bot.
 * Named by its host and path shape, so it is stopped without guessing at how random it looks. The
 * scheme is optional (a bare `hooks.slack.com/services/…` works just as well), but the host must
 * start the token. A placeholder such as `{webhook.token}` or `bot<token>` is too short to match.
 */
const WEBHOOK_URL =
  /(?<![A-Za-z0-9.-])((?:https?:\/\/)?(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:www|canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/|api\.telegram\.org\/(?:file\/)?bot))[A-Za-z0-9_:/-]{8,}/giu;
/** An HTTP Basic credential in a header: the base64 after `Basic` is `user:password`. */
const BASIC_AUTHORIZATION =
  /(?<![A-Za-z0-9_-])(authorization\s*[:=]\s*["']?basic\s+)[A-Za-z0-9+/]{8,}={0,2}/giu;
/**
 * Service tokens identified by their own prefix and length: npm, Hugging Face, SendGrid, a Google
 * OAuth access token, and Stripe live secret and restricted keys. The lengths keep ordinary words
 * that share a prefix (`npm_config_cache`, `hf_hub_download`, `SG.` abbreviations) out.
 */
const SERVICE_TOKEN =
  /\b(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|ya29\.[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/gu;
/** The label rules look for a value on the line of its name; YAML may put it on the next one. */
const BLOCK_FIELD = new RegExp(`${CREDENTIAL_NAME}["']?\\s*:\\s*${BLOCK_VALUE}\\s*\\S`, 'giu');
const ENTROPY_CANDIDATE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_+/=-]{24,}(?![A-Za-z0-9_-])/gu;

/**
 * Classify file content before it is disclosed to a Provider as context. Besides the recognized
 * credential shapes, a long random-looking value is treated as a possible secret here: a file is
 * read without the user having typed it, so an unlabeled key in it would otherwise go unnoticed.
 */
export function assessProviderDisclosure(
  content: string,
  relativePath?: string,
): ProviderDisclosureAssessment {
  return assessDisclosure(content, relativePath, true, isCodeFile(relativePath) ? 'code' : 'plain');
}

/**
 * The same for a file handed over without asking anyone. What is found in it is judged alike, but
 * the copy of a file that holds a secret keeps only what is known to be no value, and there is none
 * where that cannot be told (`strictFileCopy`). A file with nothing but references where a value would
 * stand (`${DB_PASSWORD}`) holds no secret, and keeps the ordinary copy.
 * In the source of a game or a site that is less sure, so its other texts are masked (`valuelessFileCopy`).
 */
export function assessStrictProviderDisclosure(
  content: string,
  relativePath: string,
): ProviderDisclosureAssessment {
  const assessed = assessProviderDisclosure(content, relativePath);
  let { redactedContent } = assessed;
  let isCode = false;
  if (
    assessed.classification !== 'safe' &&
    redactedContent !== WITHHELD_FILE &&
    assessProviderDisclosure(withoutReferences(content, relativePath), relativePath)
      .classification !== 'safe'
  ) {
    const isValueless =
      assessProviderDisclosure(withoutReferences(content, relativePath, true), relativePath)
        .classification === 'safe';
    const copy = (isValueless ? valuelessFileCopy : strictFileCopy)(content, relativePath);
    if (copy !== undefined) {
      isCode = copy.code;
      redactedContent = redactForSend(copy.text, isCode ? 'code' : 'plain', relativePath);
    } else if (!DOCUMENT.test(relativePath) || assessed.reasons.join() !== 'high-entropy-value')
      redactedContent = WITHHELD_FILE;
    // A document where only a long path or hash was guessed at keeps the copy without that guess.
    // Beside a name it is no guess: the document holds a secret, and may hold more.
    else if (
      findValuesAround(content, randomParts(content, relativePath), 'plain', relativePath).length >
      0
    )
      redactedContent = redactForSend(redactedContent, 'plain', relativePath);
  }
  return Object.freeze({
    ...assessed,
    disclosedDigest: sha256(redactedContent),
    redactedContent,
    preview: boundedPreview(redactedContent),
    classifierVersion: STRICT_DISCLOSURE_VERSION,
    ...(isCode ? { copiedAs: 'code' as const } : {}),
  });
}

const CREDENTIAL_SIGN = new RegExp(`["']?(${CREDENTIAL_NAME})["']?\\s*[:=]\\s*`, 'giu');
const ID_TOKEN_SCOPE = /(?<![\w-])id-token[ \t]*:[ \t]*(?:write|read|none)(?=[ \t]*(?:[\r\n]|$))/gu;
/** What stands for a value and is none: a reference, a word to be replaced, a word on a screen. */
const REFERENCE = new RegExp(
  String.raw`(["'\x60]?)(?:${[
    String.raw`\$\{[A-Za-z_]\w*(?::?-|:?\?[\w ]{0,80})?\}|\$(?:\d|[A-Z_][A-Z\d_]*)|\$\{\{[\w\s.]{1,100}\}\}`,
    'your(?:[-_][a-z]+){1,5}|x{3,40}|<[a-z][a-z _-]{1,40}>',
    String.raw`[A-Za-z_]+(?:(?:\.|::?|->)[A-Za-z_]+){0,5}\((?:""|'')?\)`,
    // A field is read by its name, checked or described.
    `[A-Za-z_.]{1,60}(?:\\(["']${CREDENTIAL_NAME}["']\\)|\\[["']${CREDENTIAL_NAME}["']\\])`,
    String.raw`z(?:\.[a-z]{1,20}\(\d{0,3}\)){1,5}|type:[ \t]*["']?string["']?`,
    '(?<=["\'])([A-Za-z][A-Za-z ]{1,30}|パスワード|トークン)',
  ].join('|')})\1(?=[ \t]*[,;]?[ \t]*(?:[\r\n]|$|\x60))`,
  'uy',
);

/** The text without the names that stand before no value. `strict`: as for `valuelessFileCopy`. */
function withoutReferences(content: string, relativePath: string, strict = false): string {
  const plain = (words: string): string => words.replace(/[\s_-]/gu, '').toLowerCase();
  const text = withPlainSigns(content, relativePath, !strict).replace(ID_TOKEN_SCOPE, 'scope');
  const isValueless = strict ? valuelessIn(text, relativePath) : undefined;
  return text.replace(CREDENTIAL_SIGN, (label: string, name: string, index: number) => {
    REFERENCE.lastIndex = index + label.length;
    const found = REFERENCE.exec(text);
    const word = found?.[2];
    if (found === null)
      return isValueless?.(name, label, index + label.length) === true ? 'reference ' : label;
    // `"password": "Password"`
    return word === undefined || /[^ -~]/u.test(word) || plain(word) === plain(name)
      ? 'reference '
      : label;
  });
}

/**
 * Text as the send's secret scan reads it, by who wrote it: what Main already judged for this
 * Provider (`read_file`, `search_workspace`), what the model wrote, or anything else. Labels that
 * hold no value are hidden from the scan. Its lines end alike: escaped into JSON, the two characters
 * of the other end are as long as a value (`password:\r\n  - 必須`).
 */
export function textForEgressScan(content: string, kind: CredentialText): string {
  const text = content.replaceAll('\r\n', '\n');
  return hideHarmlessLabels(text, findCredentialLabels(text, kind, '', true));
}

/**
 * Text with everything the send's secret scan would stop masked, each value to its end, what
 * stands beside a wider set of names, and what looks like a value by itself. `around` is false for text whose file was already judged whole.
 */
export function redactForSend(
  content: string,
  kind: CredentialText,
  path?: string,
  around = true,
): string {
  const base = withoutTokens(withoutKeys(content));
  const read = withPlainSigns(base, path);
  const labels = findCredentialLabels(read, kind, path);
  if (!around) return maskValues(base, labels);
  return maskLikelyValues(
    maskValues(base, widenLabels(read, labels, kind, path)),
    kind === 'code' || kind === 'judged',
  );
}

/** Whether the send would stop this text, as it stands or escaped into the request. */
export function isStopped(text: string, kind: CredentialText): boolean {
  const scanned = textForEgressScan(text, kind);
  return (
    matches(BLOCK_FIELD, scanned) ||
    [scanned, JSON.stringify(scanned)].some(
      (form) => assessProviderEgressDisclosure(form).classification !== 'safe',
    )
  );
}

/** Text as it is, or masked when the send would stop it. */
export const carried = (text: string, kind: CredentialText): string =>
  isStopped(text, kind) ? redactForSend(text, kind) : text;

/**
 * A request, a report or a criterion the Team's models wrote for each other, as a Worker receives it
 * inside its prompt: unchanged, unless it holds a value, which is masked.
 */
export function sendableTeamText(text: string): string {
  return maskTeamTexts(text) as string;
}

/** What Main itself says of the work, and paths. A word that was masked elsewhere stays in them. */
const STATED = /^(?:ok|status|outcome|kind|role|path|reference|changedFiles|seq|\w*Id)$/u;

/**
 * What models wrote, each text and each field of a report by itself: a value in one must not take
 * along what stands in another. Only the value itself goes from the others too, and in a report that
 * holds one also the word after every other name.
 */
export function maskTeamTexts(value: unknown): unknown {
  const values = new Set<string>();
  const mask =
    (map: (text: string) => string) =>
    (text: string): string => {
      const sent = map(text);
      if (sent !== text) for (const found of maskedValues(text, sent)) values.add(found);
      return sent;
    };
  const maskText = mask((text) => carried(text, 'model'));
  const maskReport = (entry: unknown): unknown => {
    if (typeof entry === 'string') return maskText(entry);
    if (Array.isArray(entry)) return entry.map(maskReport);
    if (!isRecord(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).map(([key, field]) => {
        if (!isCredentialValue(key, field)) return [key, maskReport(field)];
        if (typeof field === 'string' && field.length >= MIN_REPEATED) values.add(field);
        return [key, '[REDACTED]'];
      }),
    );
  };
  const maskWhole = (report: unknown): unknown => {
    const masked = maskReport(report);
    return JSON.stringify(masked) === JSON.stringify(report)
      ? report
      : mapWritten(masked, mask(maskNamedWords));
  };
  const each =
    (map: (text: string) => string, whole: (entry: unknown) => unknown) =>
    (text: string): string => {
      const report = reportIn(text);
      return report === undefined ? map(text) : JSON.stringify(whole(report));
    };
  const masked = mapStrings(value, each(maskText, maskWhole));
  if (JSON.stringify(masked) === JSON.stringify(value)) return value;
  if (values.size === 0) return masked;
  const parts = [...new Set([...values].flatMap(linesOf))];
  const repeated = parts.length > MAX_REPEATED ? [/^[^]+$/u] : patternsOf(parts);
  const withoutRepeated = (text: string): string =>
    repeated.reduce((rest, pattern) => rest.replace(pattern, '[REDACTED]'), text);
  return mapWritten(
    masked,
    each(withoutRepeated, (report) => mapWritten(report, withoutRepeated)),
  );
}

/** One pattern can be too large to be read, so there may be more. */
const MAX_PATTERN = 16_000;
/** Of a longer value the rest of its line is masked with its start. */
const MAX_START = 1_000;

function patternsOf(values: readonly string[]): RegExp[] {
  const patterns: string[] = [];
  // The longest first: one may be the start of another.
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    // Not cut inside a character, which would match nothing.
    const start = value
      .slice(0, MAX_START)
      .replace(/[\uD800-\uDBFF]$/u, '')
      .replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&')
      // Not at its start: from there an open run of spaces is read again for each of them.
      .replace(/(?<=\S)\s*\n\s*(?=\S)/gu, '\\s+');
    const pattern = `(?<!\\w)${start}${value.length > MAX_START ? '.*' : '(?!\\w)'}`;
    const last = patterns.at(-1);
    if (last === undefined || last.length + pattern.length > MAX_PATTERN) patterns.push(pattern);
    else patterns[patterns.length - 1] = `${last}|${pattern}`;
  }
  return patterns.map((pattern) => new RegExp(pattern, 'giu'));
}

/**
 * A value too long for one pattern by its lines, so that none of them is left. One too short to be
 * looked for by itself goes with the line beside it.
 */
function linesOf(value: string): string[] {
  if (value.length <= MAX_START) return [value];
  const lines: string[] = [];
  let open = '';
  for (const line of value.split(/[\r\n]/u).map((text) => text.trim())) {
    if (line === '') continue;
    open += open === '' ? line : `\n${line}`;
    if (open.length < MIN_REPEATED) continue;
    lines.push(open);
    open = '';
  }
  if (open !== '') lines.push([lines.pop(), open].filter(Boolean).join('\n'));
  return lines;
}

/** The texts someone wrote, without what Main states. */
const mapWritten = (value: unknown, map: (text: string) => string): unknown =>
  mapStrings(value, map, STATED);

/** Shorter ones are left where they are repeated: they are found in too many other words. */
const MIN_REPEATED = 6;
/** With more no text is looked through for them: each goes whole. */
const MAX_REPEATED = 4_000;
/** A value after no name: the password in a URL or of a user argument, a bearer token, a cookie. */
const UNNAMED_VALUE =
  /:\/\/[^\s/@:]{1,256}:([^\s@]{1,256})@|\bBearer\s+([!-~]+)|(?<=cookie\b.{0,200})=([^\s;,"']+)|(?<![\w-])-[a-z]{0,8}u\s*["']?[^\s:"']{1,256}:["']?([^\s"']+)/giu;

/** The values that `text` lost in `sent`: after each name its first word, or all of a quoted one. */
function maskedValues(text: string, sent: string): string[] {
  const words = [...text.matchAll(/[\w-]{8,}/gu)]
    .map(([word]) => word)
    .filter((word) => maskLikelyValues(word, false) !== word);
  const unnamed = [...text.matchAll(UNNAMED_VALUE)].map(
    ([, ...parts]) => parts.find(Boolean) ?? '',
  );
  const named = findCredentialLabels(text, 'model')
    .filter(({ harmless }) => !harmless)
    .map(({ at, end }) => {
      const value = text.slice(at, end);
      const quoted = /^(["'`])([^\n]*?)\1/u.exec(value)?.[2];
      return quoted ?? /^["'`]?([!-~]*)/u.exec(value)![1]!.replace(/["'`,;.)\]}]+$/u, '');
    });
  return [...words, ...unnamed, ...named].filter(
    (found) => found.length >= MIN_REPEATED && !sent.includes(found) && !FILE_PATH.test(found),
  );
}

/**
 * That text as the send's secret scan reads it. The scan reads a prompt as strictly as what a user
 * wrote, so a prompt is built a second time from these, for the scan alone. It is never sent.
 */
export function scannedTeamText(text: string): string {
  return teamTextForEgressScan(sendableTeamText(text));
}

/** A text of the Team as the secret scan reads it: in a report, each field ends where it ends. */
export function teamTextForEgressScan(text: string): string {
  const report = reportIn(text);
  return textForEgressScan(
    report === undefined
      ? text
      : JSON.stringify(mapStrings(report, (field) => textForEgressScan(field, 'model'))),
    'model',
  );
}

/**
 * The report of a Worker, which is the JSON of its fields. Masked as one text, a value in its summary
 * took everything after it along. Only the exact form Main writes counts: no field can hide in it.
 */
function reportIn(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && JSON.stringify(parsed) === text ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a text of the Team loses a value on its way to a Worker (`sendableTeamText`). */
export function losesValue(text: string): boolean {
  return isStopped(text, 'model') || sendableTeamText(text) !== text;
}

/**
 * Whether a text the user wrote for a Worker holds a value. It is read as strictly as every other text
 * of the user, and never masked on its way: it stops before a Worker starts.
 */
export function userTextHoldsValue(text: string): boolean {
  return (
    [text, JSON.stringify(text)].some(
      (form) => assessProviderEgressDisclosure(form).classification !== 'safe',
    ) || losesValue(text)
  );
}

/** `left`: the fields that stay as they are. */
export function mapStrings(value: unknown, map: (text: string) => string, left?: RegExp): unknown {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, map, left));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      left?.test(key) === true ? entry : mapStrings(entry, map, left),
    ]),
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CREDENTIAL_KEY = new RegExp(`${CREDENTIAL_NAME}$`, 'iu');
/** Whether a field is itself the value its name tells. */
const isCredentialValue = (key: string, field: unknown): boolean =>
  CREDENTIAL_KEY.test(key) && field !== null && typeof field !== 'boolean';

/**
 * Every text of a result or a call, masked when the send would stop any of them: they belong
 * together, so a value that is only known by its field or by the text beside it goes as well.
 */
export function maskFields(value: unknown, kind: CredentialText): unknown {
  const holds = (entry: unknown): boolean => {
    if (typeof entry === 'string') return isStopped(entry, kind);
    if (Array.isArray(entry)) return entry.some(holds);
    if (!isRecord(entry)) return false;
    return Object.entries(entry).some(
      ([key, field]) => isCredentialValue(key, field) || holds(field),
    );
  };
  const mask = (entry: unknown): unknown => {
    if (typeof entry === 'string') return redactForSend(entry, kind);
    if (Array.isArray(entry)) return entry.map(mask);
    if (!isRecord(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).map(([key, field]) => [
        key,
        isCredentialValue(key, field) || (typeof field === 'string' && WIDE_KEY.test(key))
          ? '[REDACTED]'
          : mask(field),
      ]),
    );
  };
  return holds(value) ? mask(value) : value;
}

/**
 * Classify what a Turn is about to send to a Provider. Only recognized credential shapes stop the
 * send. A long random-looking value alone does not: URLs, hashes, IDs and base64 are ordinary in a
 * conversation, and guessing at them stopped ordinary requests and then every later Turn of the Task
 * that sent the same conversation again.
 */
export function assessProviderEgressDisclosure(content: string): ProviderDisclosureAssessment {
  return assessDisclosure(content, undefined, false, 'plain', withoutOwnMasks(content));
}

/** A mask this app wrote, quoted where the value was. */
const MASK = '(?:\\[REDACTED[A-Z_]{0,40}\\]|(\\\\*["\'])\\[REDACTED[A-Z_]{0,40}\\]\\2)';
/**
 * What shows that a masked value really ended: the line or the text around it does, or a bracket
 * closes. Anything else after a mask is the rest of a value that was cut at a space or a comma
 * (`password: correct horse battery`), unless the mask is quoted, as a whole field is.
 */
const MASK_ENDED = `(?=${[
  '[ \\t]*[,;]?[ \\t]*(?:$|[\\r\\n]|\\\\+[nr])',
  '[,;]?\\\\*["\'`](?:$|[\\s,;:.)}\\]\\\\。、）」|<>])',
  '[)\\]}<>|*。、）」]+(?![A-Za-z0-9])',
  '\\.(?:$|[\\s\\\\"])',
  '(?<=["\'])\\s*(?:[)\\]}]|,\\s*(?:\\\\*["\'])?[\\w.-]+(?:\\\\*["\'])?\\s*:)',
].join('|')})`;
const MASKED_FIELD = new RegExp(
  `${CREDENTIAL_NAME}(?<!cookie(?!["\\\\]))(\\\\*["'])?\\s*[:=]\\s*${MASK}${MASK_ENDED}`,
  'giu',
);
// The cookie rule reads to the end of the line, so a mask counts only when the line ends with it.
const MASKED_COOKIE = new RegExp(
  `(?:set-)?cookie\\s*[:=]\\s*\\[REDACTED\\][;,]?(?=\\s*(?:[\\r\\n]|$|\\\\+[nr]|\\\\*["'](?![A-Za-z0-9])))`,
  'giu',
);

/** A value this app has already masked is not a secret again (`password:[REDACTED]`). */
function withoutOwnMasks(content: string): string {
  if (!content.includes('[REDACTED')) return content;
  return content.replace(MASKED_COOKIE, 'masked field').replace(MASKED_FIELD, 'masked field');
}

/** Keys go first: a mask over one of their ends would hide the rest of the key. */
function withoutKeys(content: string): string {
  return redactSecrets(content, false).replace(OPEN_PRIVATE_KEY, '[REDACTED_PRIVATE_KEY]');
}

function withoutTokens(content: string): string {
  return content
    .replace(URI_USERINFO, '$1[REDACTED]@')
    .replace(SLACK_TOKEN, '[REDACTED_SLACK_TOKEN]')
    .replace(GITLAB_TOKEN, '[REDACTED_GITLAB_TOKEN]')
    .replace(PROVIDER_TOKEN, '[REDACTED_PROVIDER_TOKEN]')
    .replace(WEBHOOK_URL, '$1[REDACTED_WEBHOOK]')
    .replace(BASIC_AUTHORIZATION, '$1[REDACTED]')
    .replace(SERVICE_TOKEN, '[REDACTED_TOKEN]');
}

/** `scanned` is the content as the label rules read it, when that is not decided by its kind. */
function assessDisclosure(
  content: string,
  relativePath: string | undefined,
  scanEntropy: boolean,
  kind: CredentialText,
  scanned?: string,
): ProviderDisclosureAssessment {
  const reasons = new Set<string>();
  const base = withoutKeys(content);
  const found = kind === 'plain' ? undefined : findCredentialLabels(base, kind, relativePath);
  const labels =
    scanned ??
    (found === undefined ? withPlainSigns(content, relativePath) : hideHarmlessLabels(base, found));
  if (kind === 'code' && found!.some(({ harmless }) => !harmless)) reasons.add('credential-field');
  if (scanEntropy && kind === 'plain' && matches(BLOCK_FIELD, content))
    reasons.add('credential-field');
  if (relativePath !== undefined && CREDENTIAL_FILENAME.test(basename(relativePath)))
    reasons.add('credential-prone-filename');
  if (matches(URI_USERINFO, content)) reasons.add('uri-userinfo');
  if (matches(PROVIDER_TOKEN, content)) reasons.add('ai-provider-token');
  if (matches(SLACK_TOKEN, content)) reasons.add('slack-token');
  if (matches(GITLAB_TOKEN, content)) reasons.add('gitlab-token');
  if (PRIVATE_KEY_BEGIN.test(content)) reasons.add('private-key');
  if (matches(COOKIE_VALUE, labels)) reasons.add('cookie');
  if (matches(CREDENTIAL_FIELD, labels)) reasons.add('credential-field');
  if (matches(WEBHOOK_URL, content)) reasons.add('webhook-url');
  if (matches(BASIC_AUTHORIZATION, content)) reasons.add('authorization-header');
  if (matches(SERVICE_TOKEN, content)) reasons.add('service-token');
  if (redactSecrets(content, false) !== content || redactSecrets(labels) !== labels)
    reasons.add('known-secret-pattern');

  const random = scanEntropy ? randomParts(content, relativePath) : [];
  const highEntropy = random.length > 0;
  const recognized = [...reasons].some((reason) => reason !== 'credential-prone-filename');
  if (highEntropy) reasons.add('high-entropy-value');

  const directSensitive = recognized || highEntropy;
  const classification: ProviderDisclosureClassification = directSensitive
    ? 'sensitive'
    : reasons.has('credential-prone-filename')
      ? 'uncertain'
      : 'safe';
  let redactedContent = content;
  if (recognized) redactedContent = redactForSend(content, kind, relativePath);
  // A guess at a hash or an id tells nothing of the rest of the text.
  else if (highEntropy)
    redactedContent = maskValues(content, findValuesAround(content, random, kind, relativePath));
  if (highEntropy) {
    const redactedDocumentSpans = ordinaryDocumentSpans(redactedContent, relativePath);
    redactedContent = redactedContent.replace(ENTROPY_CANDIDATE, (candidate, offset: number) =>
      isSensitiveEntropyCandidate(candidate, offset, redactedDocumentSpans)
        ? '[REDACTED_HIGH_ENTROPY]'
        : candidate,
    );
  }
  // A credential-prone file with no recognized token is precisely the case where regex-based
  // redaction cannot establish that any preview or Provider payload is safe. Disclose only an
  // explicit placeholder until the classifier can prove which bytes are non-secret.
  // One value found in it says nothing about the rest, which is handed over without a card.
  if (reasons.has('credential-prone-filename')) redactedContent = WITHHELD_FILE;
  const sourceDigest = sha256(content);
  const disclosedDigest = sha256(redactedContent);
  return Object.freeze({
    classification,
    reasons: Object.freeze([...reasons].sort()),
    sourceDigest,
    disclosedDigest,
    redactedContent,
    preview: boundedPreview(redactedContent),
    classifierVersion: PROVIDER_DISCLOSURE_CLASSIFIER_VERSION,
  });
}

/** Where the random-looking texts are. */
function randomParts(
  content: string,
  relativePath: string | undefined,
): { from: number; to: number }[] {
  const spans = ordinaryDocumentSpans(content, relativePath);
  return [...content.matchAll(ENTROPY_CANDIDATE)]
    .filter((match) => isSensitiveEntropyCandidate(match[0], match.index, spans))
    .map(({ 0: found, index }) => ({ from: index, to: index + found.length }));
}

function boundedPreview(content: string): string {
  const value = content.slice(0, 2_048);
  return content.length > value.length ? `${value}\n…[preview truncated]` : value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function isHighEntropyCandidate(candidate: string): boolean {
  if (/^(?:[a-f0-9]{24,}|[A-Z0-9_]{24,})$/u.test(candidate)) return false;
  if (candidate === 'abcdefghijklmnopqrstuvwxyz') return false;
  if (
    /^(?:sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)$/u.test(
      candidate,
    )
  )
    return false;
  return shannonEntropy(candidate) >= 4.25;
}

type TextSpan = Readonly<{ start: number; end: number }>;

function ordinaryIdentifier(value: string): boolean {
  return (
    /^(?:[a-z]{3,}|[A-Z][a-z]{2,})(?:[A-Z][a-z]{2,}){2,}$/u.test(value) ||
    /^[a-z]{3,}(?:_[a-z]{3,}){2,}$/u.test(value) ||
    /^[a-z]{3,}(?:-[a-z]{3,}){2,}$/u.test(value)
  );
}

function ordinaryDocumentPath(value: string): boolean {
  if (!value.includes('/') || !/^[A-Za-z/._-]+$/u.test(value)) return false;
  return value
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        segment
          .split('.')
          .every(
            (name) =>
              name !== '' &&
              (!isHighEntropyCandidate(name) || ordinaryIdentifier(name)) &&
              (ordinaryIdentifier(name) ||
                name
                  .split(/[_-]/u)
                  .every((word) => /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]{2,})$/u.test(word))),
          ),
    );
}

/** File context alone is insufficient: accept only bounded document syntax and naming shapes. */
function ordinaryDocumentSpans(
  content: string,
  relativePath: string | undefined,
): readonly TextSpan[] {
  if (relativePath === undefined || !/\.(?:md|markdown|txt)$/iu.test(relativePath)) return [];
  const spans: TextSpan[] = [];
  for (const match of content.matchAll(/`([^`\r\n]+)`/gu)) {
    if (ordinaryIdentifier(match[1]!) || ordinaryDocumentPath(match[1]!))
      spans.push({ start: match.index + 1, end: match.index + match[0].length - 1 });
  }
  for (const match of content.matchAll(/https?:\/\/[^\s<>"'`()[\]]+/gu)) {
    try {
      const url = new URL(match[0]);
      if (url.username || url.password) continue;
      // Validate the original spelling too; URL normalization must not hide escaped bytes.
      // Only the host/path is eligible; query and fragment bytes always keep the strict scan.
      const suffix = match[0].search(/[?#]/u);
      const prefix = suffix < 0 ? match[0] : match[0].slice(0, suffix);
      const address = prefix.replace(/^https?:\/\//u, '').replace(/\/$/u, '');
      if (ordinaryDocumentPath(address))
        spans.push({ start: match.index, end: match.index + prefix.length });
    } catch {
      // Malformed URLs remain subject to the ordinary secret scan.
    }
  }
  return spans;
}

function isSensitiveEntropyCandidate(
  candidate: string,
  offset: number,
  documentSpans: readonly TextSpan[],
): boolean {
  if (!isHighEntropyCandidate(candidate)) return false;
  return !documentSpans.some(
    (span) => span.start <= offset && span.end >= offset + candidate.length,
  );
}

function matches(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(value);
}
