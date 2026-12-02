import type { SkillCompatibilityReport, SkillProfile } from '@sprint-coder/contracts';
import { parseDocument, stringify } from 'yaml';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const MAX_FRONTMATTER_BYTES = 64 * 1024;
const markdownParser = unified().use(remarkParse);
type MarkdownNode = {
  type: string;
  position?: ReturnType<typeof markdownParser.parse>['position'];
  children?: readonly MarkdownNode[];
};
const STANDARD_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);
const CLAUDE_FIELDS = new Set([
  'when_to_use',
  'argument-hint',
  'arguments',
  'disable-model-invocation',
  'user-invocable',
  'disallowed-tools',
  'context',
  'agent',
  'model',
  'shell',
]);

export type ParsedSkillMetadata = Readonly<{
  name: string;
  description: string;
  frontmatter: Readonly<Record<string, unknown>>;
  body: string;
  compatibility: SkillCompatibilityReport;
}>;

export class SkillMetadataError extends Error {}

export function portableSkillCompatibility(): SkillCompatibilityReport {
  return {
    profile: 'portable',
    runtimeSupport: { codex: 'full', claude: 'full', grok: 'full', provider: 'full' },
    features: ['standard:description', 'standard:name'],
    requestedTools: [],
    warnings: [],
    blockers: [],
    requiresConversion: false,
    nativeModeConsentRequired: false,
  };
}

export function createPortableSkillFile(skillFile: Buffer): Buffer {
  const parsed = analyzeSkillPackage(skillFile);
  const frontmatter = Object.fromEntries(
    [...STANDARD_FIELDS]
      .filter((key) => key in parsed.frontmatter)
      .map((key) => [key, parsed.frontmatter[key]]),
  );
  return Buffer.from(
    `---\n${stringify(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n${parsed.body}`,
    'utf8',
  );
}

export function analyzeSkillPackage(
  skillFile: Buffer,
  files: readonly { path: string; bytes?: Buffer; content?: string }[] = [],
): ParsedSkillMetadata {
  const text = decodeUtf8(skillFile, 'SKILL.md');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (match === null)
    throw new SkillMetadataError('SKILL.mdの先頭に---で囲んだ項目（frontmatter）が必要です。');
  if (Buffer.byteLength(match[1]!, 'utf8') > MAX_FRONTMATTER_BYTES)
    throw new SkillMetadataError('SKILL.mdの先頭の項目（frontmatter）は64 KiB以下にしてください。');

  const document = parseDocument(match[1]!, {
    schema: 'failsafe',
    prettyErrors: false,
    uniqueKeys: true,
  });
  if (document.errors.length > 0 || document.warnings.length > 0)
    throw new SkillMetadataError(
      'SKILL.mdの先頭の項目（frontmatter）を有効なYAMLに直してください。重複した項目名や独自のタグは使えません。',
    );

  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: 0, mapAsMap: false });
  } catch {
    throw new SkillMetadataError('SKILL.mdの先頭の項目にはYAMLのエイリアス（alias）を使えません。');
  }
  if (!isPlainRecord(parsed))
    throw new SkillMetadataError(
      'SKILL.mdの先頭の項目（frontmatter）を項目名と値の組にしてください。',
    );
  try {
    assertJsonLike(parsed, 'frontmatter');
  } catch {
    throw new SkillMetadataError('SKILL.mdの先頭の項目は、値の種類や階層を簡素にしてください。');
  }

  const name = requiredText(parsed['name'], 'name', 200);
  const description = requiredText(parsed['description'], 'description', 2_000);
  const body = text.slice(match[0].length);
  const compatibility = buildCompatibility(parsed, body, files);
  return { name, description, frontmatter: parsed, body, compatibility };
}

function buildCompatibility(
  frontmatter: Readonly<Record<string, unknown>>,
  body: string,
  files: readonly { path: string; bytes?: Buffer; content?: string }[],
): SkillCompatibilityReport {
  const features = new Set<string>();
  const warnings: string[] = [];
  const blockers: string[] = [];
  const unknownFields: string[] = [];

  for (const key of Object.keys(frontmatter)) {
    if (STANDARD_FIELDS.has(key)) features.add(`standard:${key}`);
    else if (CLAUDE_FIELDS.has(key)) features.add(`claude:${key}`);
    else unknownFields.push(key);
  }
  if (unknownFields.length > 0)
    blockers.push(`未対応のfrontmatter field: ${unknownFields.sort().join(', ')}`);

  const hasCodexMetadata = files.some(({ path }) => path === 'agents/openai.yaml');
  const hasPackageResources = files.some(
    ({ path }) =>
      ![
        'SKILL.md',
        'team/blueprint.json',
        'agents/openai.yaml',
        'manifest.json',
        'revision.json',
      ].includes(path),
  );
  if (hasCodexMetadata) features.add('codex:openai-metadata');
  if (hasPackageResources) features.add('package:resources');
  const hasArguments = /\$(?:ARGUMENTS(?:\[\d+\])?|\d+)\b/u.test(body);
  const hasFileReferences = /(^|[\s(])@[.\w/-]+/mu.test(withoutMarkdownExamples(body));
  const hasDynamicCommand = /^\s*!`[^`\r\n]+`\s*$/mu.test(body);
  if (hasArguments) features.add('claude:arguments');
  if (hasFileReferences) {
    features.add('claude:file-reference');
    warnings.push(
      'SKILL.mdの@によるファイル参照を、ファイルを読む通常の手順に書き換えてください。',
    );
  }
  if (hasDynamicCommand) {
    features.add('claude:dynamic-command');
    blockers.push('!commandはManaged Harnessを迂回するため実行できません');
  }

  const requestedTools = normalizeStringList(frontmatter['allowed-tools']);
  const deniedTools = normalizeStringList(frontmatter['disallowed-tools']);
  if (requestedTools.length > 0)
    warnings.push('allowed-toolsは権限を付与せず、Sprint CoderのTool catalogが上限です');
  if (deniedTools.length > 0) features.add('claude:disallowed-tools');

  if (hasCodexMetadata) validateCodexMetadata(files);

  const hasClaudeFeature =
    [...features].some((feature) => feature.startsWith('claude:')) ||
    Object.keys(frontmatter).some((key) => CLAUDE_FIELDS.has(key));
  const profile: SkillProfile = hasClaudeFeature
    ? 'claude-native'
    : hasCodexMetadata
      ? 'codex-native'
      : 'portable';
  const unknownBlocked = unknownFields.length > 0;
  const claudeBlocked = hasDynamicCommand || unknownBlocked;
  const claudeOnlyFields = ['context', 'agent', 'model', 'shell'].filter(
    (key) => key in frontmatter,
  );
  if (claudeOnlyFields.length > 0)
    warnings.push(
      `Claude Code専用の項目を通常の手順に書き換えてください（${claudeOnlyFields.join('、')}）。`,
    );
  const crossRuntimeBlocked = unknownBlocked || hasDynamicCommand || claudeOnlyFields.length > 0;

  const runtimeSupport: SkillCompatibilityReport['runtimeSupport'] = {
    grok:
      crossRuntimeBlocked || hasFileReferences
        ? 'blocked'
        : profile === 'portable' && !hasPackageResources
          ? 'full'
          : 'portable',
    codex:
      profile === 'claude-native' && crossRuntimeBlocked
        ? 'blocked'
        : profile === 'claude-native'
          ? 'portable'
          : 'full',
    claude:
      claudeBlocked || (profile === 'claude-native' && crossRuntimeBlocked && hasDynamicCommand)
        ? 'blocked'
        : profile === 'codex-native' || (profile === 'portable' && hasPackageResources)
          ? 'portable'
          : 'full',
    provider:
      profile === 'portable'
        ? hasPackageResources
          ? 'portable'
          : 'full'
        : crossRuntimeBlocked || hasFileReferences
          ? 'blocked'
          : 'portable',
  };
  return {
    profile,
    runtimeSupport,
    features: [...features].sort(),
    requestedTools: [...new Set([...requestedTools, ...deniedTools])].sort(),
    warnings,
    blockers,
    requiresConversion:
      blockers.length > 0 || Object.values(runtimeSupport).some((support) => support === 'blocked'),
    nativeModeConsentRequired: profile === 'claude-native' && !claudeBlocked,
  };
}

function withoutMarkdownExamples(body: string): string {
  if (!body.includes('@')) return body;
  const nodes: MarkdownNode[] = [markdownParser.parse(body)];
  const ranges: { start: number; end: number }[] = [];
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'blockquote') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push({ start, end });
    } else if (node.children !== undefined) {
      nodes.push(...node.children);
    }
  }
  let cursor = 0;
  const segments = [];
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    segments.push(body.slice(cursor, start), ' ');
    cursor = end;
  }
  segments.push(body.slice(cursor));
  return segments.join('');
}

function validateCodexMetadata(
  files: readonly { path: string; bytes?: Buffer; content?: string }[],
): void {
  const file = files.find(({ path }) => path === 'agents/openai.yaml');
  if (file === undefined) return;
  const text =
    file.content ?? (file.bytes === undefined ? '' : decodeUtf8(file.bytes, 'agents/openai.yaml'));
  if (Buffer.byteLength(text, 'utf8') > MAX_FRONTMATTER_BYTES)
    throw new SkillMetadataError('agents/openai.yamlは64 KiB以下にしてください。');
  const document = parseDocument(text, {
    schema: 'failsafe',
    prettyErrors: false,
    uniqueKeys: true,
  });
  if (document.errors.length > 0 || document.warnings.length > 0)
    throw new SkillMetadataError('agents/openai.yamlを有効なYAMLに直してください。');
  try {
    const value: unknown = document.toJS({ maxAliasCount: 0, mapAsMap: false });
    if (!isPlainRecord(value)) throw new Error('not a mapping');
    assertJsonLike(value, 'agents/openai.yaml');
  } catch {
    throw new SkillMetadataError(
      'agents/openai.yamlは、エイリアスのない項目名と値の組にしてください。',
    );
  }
}

function decodeUtf8(bytes: Buffer, label: 'SKILL.md' | 'agents/openai.yaml'): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes))
    throw new SkillMetadataError(`${label}をUTF-8で保存してください。`);
  return text;
}

function requiredText(value: unknown, field: 'name' | 'description', maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new SkillMetadataError(`SKILL.mdの先頭に${field}を文字列で指定してください。`);
  if (value.length > maxLength)
    throw new SkillMetadataError(`SKILL.mdの${field}を${maxLength}文字以下にしてください。`);
  return value.trim();
}

function normalizeStringList(value: unknown): string[] {
  if (value === undefined) return [];
  const values = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/u)
      : [];
  return values
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 64);
}

function assertJsonLike(value: unknown, label: string, depth = 0): void {
  if (depth > 16) throw new Error(`${label} is too deeply nested`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    if (value.length > 256) throw new Error(`${label} contains too many values`);
    for (const item of value) assertJsonLike(item, label, depth + 1);
    return;
  }
  if (!isPlainRecord(value)) throw new Error(`${label} contains an unsupported YAML value`);
  if (Object.keys(value).length > 256) throw new Error(`${label} contains too many keys`);
  for (const item of Object.values(value)) assertJsonLike(item, label, depth + 1);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
