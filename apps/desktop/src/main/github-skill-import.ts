import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { PermissionPolicyRecord } from './persistence';
import {
  containsSkillCredential,
  MAX_EXECUTABLE_SKILL_CHARACTERS,
  type CreatedSkillFile,
} from './skill-store';
import { githubRestCredential } from './github-issue';
import { analyzeSkillPackage } from './skill-compatibility';

const githubRepo =
  /https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})(?:\/(?![a-z\d._/%?#-]))?(?![a-z\d._/%?#@:-])/giu;
const skillName = '[a-z0-9][a-z0-9._-]{0,127}';
const requestPattern = new RegExp(
  '^(?:(?:この|指定の|こちらの)?(?:GitHubの)?(?:Skillの)?(?:リポジトリ|repository)(?:から|内の|の))?' +
    '(?:から)?(?:Sprint\\s*Coderに)?(実装(?:系|用|向け)?(?:の)?|フロントエンド(?:実装)?(?:用|系|の)?|' +
    skillName +
    '(?:の)?)?' +
    '(?:skills?|スキル)(?:を)?(?:一つ|ひとつ|1つ|1件)?(?:Sprint\\s*Coderに)?(?:原文のまま)?(?:(?:取得|ダウンロード)して)?' +
    '(?:入れて|取り込んで|導入して|インストールして|登録して)(?:ください|下さい|ほしい|欲しい)?[。！!]?$',
  'iu',
);

export type GithubSkillRequest = {
  repo: string;
  selector: string;
  another?: boolean;
  exactName?: { platform?: string };
  path?: string;
  ref?: string;
};

export const githubSkillLocationSchema = z
  .object({
    repo: z
      .string()
      .regex(/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/iu)
      .refine((repo) => !['.', '..'].includes(repo.split('/')[1]!)),
    path: z
      .string()
      .max(1024)
      .regex(/^(?:[^\\/\p{C}]+\/)*SKILL\.md$/u)
      .refine((path) => !path.split('/').some((part) => part === '.' || part === '..'))
      .optional(),
    ref: z
      .string()
      .max(255)
      .regex(/^[\w.-]+(?:\/[\w.-]+)*$/u)
      .refine((ref) => !ref.includes('..') && ref !== '.')
      .optional(),
  })
  .strict();

function repositoryIn(text: string) {
  const normalized = text.trim().replace(/\[(https:\/\/github\.com\/[^\s\]]+)\]\(\1\)/giu, '$1');
  const urls = [...normalized.matchAll(githubRepo)];
  const match = urls[0];
  if (urls.length !== 1 || !match) return null;
  const repository = match[2]!.replace(/\.git$/iu, '');
  if (!repository || repository === '.' || repository === '..') return null;
  return { repo: match[1] + '/' + repository, rest: normalized.replace(match[0], '') };
}

export function githubSkillRequest(
  text: string,
  previousUserMessage?: () => string | undefined,
  immediatelyPreviousUserMessage?: () => string | undefined,
): GithubSkillRequest | null {
  const direct = repositoryIn(text);
  const rest = (direct?.rest ?? text).replace(/\s+/gu, '');
  if (direct === null && /^入れて(?:ください|下さい|ほしい|欲しい)?[。！!]?$/u.test(rest)) {
    const previous = repositoryIn(immediatelyPreviousUserMessage?.() ?? '');
    if (!previous) return null;
    const action = previous.rest
      .replace(/\s+/gu, '')
      .replace(/入れ(?:られ|れ)ますか[？?。]?$/u, '入れて');
    const precedingRequest = requestPattern.exec(action);
    return precedingRequest
      ? { repo: previous.repo, selector: (precedingRequest[1] ?? '').replace(/の$/u, '') }
      : null;
  }
  const another = /^(?:(?:このリポジトリ)?から)?(?:ほか|他|別)の/u.test(rest);
  const intent = requestPattern.exec(another ? rest.replace(/(?:ほか|他|別)の/u, '') : rest);
  if (!intent) return null;
  // Only a repository named by the person in this chat may resolve a follow-up.
  const source =
    direct ??
    (another || rest.startsWith('このリポジトリ')
      ? repositoryIn(previousUserMessage?.() ?? '')
      : null);
  if (!source) return null;
  return {
    repo: source.repo,
    selector: (intent[1] ?? '').replace(/の$/u, ''),
    ...(another ? { another: true } : {}),
  };
}

const batchIntent =
  /^(?:さっき|先ほど|直前|前述)の(?:実装系の?)?(?:skills?|スキル)(?:を)?([1-9]\d?)(?:つ|件|個)(?:とも|全部|すべて)(?:入れて|導入して|インストールして|取り込んで)(?:ください)?[。！!]?$/iu;

// Only use a list from this conversation and the repository named by its user.
// An unanswered follow-up or an unrelated subsequent discussion adds no candidates.
export function previousGithubSkillBatch(
  text: string,
  history: () => ReadonlyArray<{ author: string; content: string; turnId: string | null }>,
): GithubSkillRequest[] | null {
  const intent = batchIntent.exec(text.trim().replace(/\s+/gu, ''));
  if (!intent) return null;
  const messages = history();
  const count = Number(intent[1]);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.author !== 'assistant' || !/(?:skill|スキル)/iu.test(message.content)) continue;
    const rows = [
      ...message.content.matchAll(
        /^\s*[-*]\s+(?:\*\*)?\x60([a-z0-9][a-z0-9._-]{0,127})\x60(?:\*\*)?(.*)$/gimu,
      ),
    ];
    if (!rows.length) continue;
    const source = messages
      .slice(0, i)
      .reverse()
      .find((m) => m.author === 'user' && m.turnId === message.turnId);
    const repo = source && repositoryIn(source.content)?.repo;
    if (
      !source ||
      !repo ||
      !/(?:skill|スキル)/iu.test(source.content) ||
      rows.length !== count ||
      new Set(rows.map((row) => row[1]?.toLowerCase())).size !== count
    )
      return [];
    const platform = /\b([a-z][a-z\d_-]+)\s*(?:向け|用)の?/iu
      .exec(message.content)?.[1]
      ?.toLowerCase();
    const requests: GithubSkillRequest[] = [];
    for (const row of rows) {
      const name = row[1]!;
      const links = [
        ...row[2]!.matchAll(
          /https:\/\/github\.com\/([^/\s)]+\/[^/\s)]+)\/blob\/([^/\s)]+)\/([^\s)]+)/giu,
        ),
      ];
      if (links.length) {
        const link = links[0]!;
        const location = githubSkillLocationSchema.safeParse({
          repo: link[1],
          ref: link[2],
          path: link[3],
        });
        if (
          links.length !== 1 ||
          !location.success ||
          location.data.repo.toLowerCase() !== repo.toLowerCase() ||
          location.data.path?.split('/').at(-2) !== name
        )
          return [];
        requests.push({
          repo,
          selector: name,
          ...(location.data.ref ? { ref: location.data.ref } : {}),
          path: link[3]!,
        });
      } else {
        if (/https?:\/\//iu.test(row[2]!)) return [];
        requests.push({ repo, selector: name, exactName: platform ? { platform } : {} });
      }
    }
    return requests;
  }
  return [];
}

export class GithubSkillImportError extends Error {}
class UnsupportedPackageError extends GithubSkillImportError {}

export function githubSkillImportAllowed(
  policy: Pick<PermissionPolicyRecord, 'preset' | 'policyEpoch' | 'revokedCapabilities'>,
  epoch: number,
  fullAccessAcknowledged: boolean,
) {
  return (
    policy.preset === 'full' &&
    policy.policyEpoch === epoch &&
    fullAccessAcknowledged &&
    !policy.revokedCapabilities.includes('network.fetch') &&
    !policy.revokedCapabilities.includes('skill.draft.write')
  );
}

const hash = z.string().regex(/^[a-f0-9]{40}$/u);
const treeSchema = z.object({
  truncated: z.literal(false),
  tree: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
      mode: z.string(),
      sha: hash,
      size: z.number().int().nonnegative().optional(),
    }),
  ),
});
type ApiRead = (path: string, signal: AbortSignal) => Promise<unknown>;

export function createGithubSkillReader(
  readToken = githubRestCredential,
  fetchRequest = fetch,
): ApiRead {
  let credential: Promise<string | undefined> | undefined;
  // A single installation resolves a mutable branch once, even for a batch.
  const metadata = new Map<string, unknown>();
  return async (path, signal) => {
    signal.throwIfAborted();
    const url = new URL('https://api.github.com/' + path);
    if (url.origin !== 'https://api.github.com' || !url.pathname.startsWith('/repos/'))
      throw new GithubSkillImportError('GitHubの取得先を確認できません。');
    if (metadata.has(path)) return metadata.get(path);
    credential ??= readToken(signal).catch(() => undefined);
    const token = await credential;
    signal.throwIfAborted();
    try {
      const response = await fetchRequest(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new GithubSkillImportError(
          'GitHubから取得できませんでした（HTTP ' + response.status + '）。',
        );
      }
      const result: unknown = await response.json();
      if (!path.includes('/git/blobs/')) metadata.set(path, result);
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GithubSkillImportError) throw error;
      throw new GithubSkillImportError('GitHubからSkillを読み込めませんでした。');
    }
  };
}

type TreeEntry = z.infer<typeof treeSchema>['tree'][number];
export type SkillCandidate = { name: string; description: string };
export type SkillComparison = { index: number; reason: string };
export type SkillReviewer = (
  candidates: SkillCandidate[],
  purpose: string,
) => Promise<SkillComparison>;
function packageEntries(tree: TreeEntry[], dir: string) {
  return tree.filter((e) => e.path.startsWith(dir) && e.type !== 'tree');
}
function supported(entries: TreeEntry[], dir: string) {
  return (
    entries.length > 0 &&
    entries.length <= 256 &&
    entries.every(
      (e) =>
        !e.path.includes('\\') &&
        !/^(?:manifest|revision)\.json(?:\/|$)/iu.test(e.path.slice(dir.length)) &&
        e.type === 'blob' &&
        /^100(?:644|755)$/u.test(e.mode) &&
        e.size !== undefined &&
        e.size <= 1024 * 1024,
    ) &&
    entries.reduce((sum, e) => sum + (e.size ?? 0), 0) <= 8 * 1024 * 1024
  );
}
async function readOriginal(base: string, entry: TreeEntry, signal: AbortSignal, read: ApiRead) {
  signal.throwIfAborted();
  const blob = z
    .object({ encoding: z.literal('base64'), content: z.string() })
    .parse(await read(base + '/git/blobs/' + entry.sha, signal));
  const bytes = Buffer.from(blob.content, 'base64');
  if (
    bytes.length !== entry.size ||
    createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex') !== entry.sha
  )
    throw new GithubSkillImportError('取得したファイルがGitHubの原本と一致しません。');
  const content = bytes.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(bytes) || content.includes('\0'))
    throw new UnsupportedPackageError('バイナリファイルを含むSkillを原文のまま登録できません。');
  return content;
}
async function githubSkillTree(
  repo: string,
  ref: string | undefined,
  signal: AbortSignal,
  read: ApiRead,
) {
  const base = 'repos/' + repo;
  const revision = z
    .object({ sha: hash })
    .parse(await read(base + '/commits/' + encodeURIComponent(ref ?? 'HEAD'), signal)).sha;
  const tree = treeSchema.safeParse(
    await read(base + '/git/trees/' + revision + '?recursive=1', signal),
  );
  if (!tree.success)
    throw new GithubSkillImportError('GitHubのファイル一覧を完全に取得できません。');
  const entries = tree.data.tree;
  const manifests = entries.filter((e) => /(?:^|\/)SKILL\.md$/u.test(e.path) && e.type === 'blob');
  return { base, revision, entries, manifests };
}

export async function listGithubSkillPaths(
  repo: string,
  ref: string | undefined,
  signal: AbortSignal,
) {
  const { revision, manifests } = await githubSkillTree(
    repo,
    ref,
    signal,
    createGithubSkillReader(),
  );
  return { revision, paths: manifests.map((entry) => entry.path) };
}

export async function downloadGithubSkill(
  request: GithubSkillRequest,
  signal: AbortSignal,
  options: {
    read?: ApiRead;
    review?: SkillReviewer;
    progress?: (text: string) => void;
    acceptsPackage?: (skillId: string, files: readonly CreatedSkillFile[]) => Promise<boolean>;
    includeSharedReferences?: boolean;
    installed?: readonly string[];
    checkPermission?: () => void;
  } = {},
) {
  const { review, progress, installed = [] } = options;
  const sessionRead = options.read ?? createGithubSkillReader();
  const read: ApiRead = (path, signal) => {
    signal.throwIfAborted();
    options.checkPermission?.();
    return sessionRead(path, signal);
  };
  const { base, revision, entries, manifests } = await githubSkillTree(
    request.repo,
    request.ref,
    signal,
    read,
  );
  const directory = (entry: TreeEntry) => entry.path.slice(0, -'SKILL.md'.length);
  const folderName = (entry: TreeEntry) =>
    directory(entry).split('/').at(-2) || request.repo.split('/')[1]!;
  const canonical = new Map<string, TreeEntry>();
  for (const entry of manifests.sort(
    (a, b) =>
      Number(!a.path.startsWith('skills/')) - Number(!b.path.startsWith('skills/')) ||
      a.path.length - b.path.length,
  )) {
    const id = folderName(entry).toLowerCase();
    if (!canonical.has(id)) canonical.set(id, entry);
  }
  const materials = new Map<string, string>();
  async function downloadPackage(chosen: TreeEntry, reason: string, compared: number) {
    const dir = directory(chosen);
    const selected = packageEntries(entries, dir);
    if (!supported(selected, dir))
      throw new UnsupportedPackageError(
        'Skillに管理用の予約名・リンク・特殊ファイルがあるか、サイズの上限を超えています。',
      );
    const skillId = folderName(chosen);
    progress?.('「' + skillId + '」の全ファイルを原本と照合します。');
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const locations = new Map(selected.map((entry) => [entry.path, entry.path.slice(dir.length)]));
    const queue = [...selected];
    const files: CreatedSkillFile[] = [];
    let totalBytes = selected.reduce((total, file) => total + (file.size ?? 0), 0);
    for (const entry of queue) {
      const local = locations.get(entry.path)!;
      let content = materials.get(entry.sha) ?? (await readOriginal(base, entry, signal, read));
      materials.set(entry.sha, content);
      if (
        (options.includeSharedReferences ?? request.path !== undefined) &&
        entry.path.endsWith('.md')
      ) {
        // Keep relative links to shared instructions usable after moving a package out of its repository.
        content = content.replace(
          /(\]\()([^\s():#?]+)(#[^\s)]*)?(\))/gu,
          (link, start: string, target: string, anchor: string | undefined, end: string) => {
            if (target.startsWith('/') || target.startsWith('~')) return link;
            const source = posix.join(posix.dirname(entry.path), target);
            const dependency = byPath.get(source);
            if (!dependency || dependency.type !== 'blob') return link;
            let destination = locations.get(source);
            if (destination === undefined) {
              if (
                !supported([dependency], posix.dirname(source) + '/') ||
                source.split('/').some((segment) => segment.startsWith('.'))
              )
                throw new UnsupportedPackageError('参照ファイルを読み込めません。');
              totalBytes += dependency.size ?? 0;
              if (queue.length >= 256 || totalBytes > 8 * 1024 * 1024)
                throw new UnsupportedPackageError(
                  '関連ファイルを含めたSkillが上限を超えています。',
                );
              destination =
                'references/github/' +
                createHash('sha256').update(source).digest('hex').slice(0, 16) +
                '-' +
                posix.basename(source);
              locations.set(source, destination);
              queue.push(dependency);
            }
            if (source.startsWith(dir) && entry.path.startsWith(dir)) return link;
            return start + posix.relative(posix.dirname(local), destination) + (anchor ?? '') + end;
          },
        );
      }
      files.push({ path: local, content });
    }
    if (
      files.some((f) => f.path === 'SKILL.md' && f.content.length > MAX_EXECUTABLE_SKILL_CHARACTERS)
    )
      throw new UnsupportedPackageError('SKILL.mdがSprint Coderで実行できる文字数を超えています。');
    return { skillId, files, revision, dir, reason, compared };
  }
  if (request.path !== undefined) {
    const manifest = manifests.find((entry) => entry.path === request.path);
    if (!manifest) throw new GithubSkillImportError('指定された場所にSKILL.mdが見つかりません。');
    return downloadPackage(manifest, '', 0);
  }
  if (request.exactName) {
    const matches = manifests.filter((entry) => folderName(entry) === request.selector);
    const platform = request.exactName.platform;
    const variants =
      platform && matches.length > 1
        ? matches.filter((entry) => entry.path.split('/').includes(platform))
        : matches;
    if (variants.length !== 1 || !variants[0])
      throw new GithubSkillImportError(
        '「' + request.selector + '」の取得元を一意に特定できません。',
      );
    return downloadPackage(variants[0], '', 0);
  }
  if (/^(?:実装|フロントエンド)/u.test(request.selector)) {
    if (!review) throw new GithubSkillImportError('候補の説明を比較するモデルを利用できません。');
    const available = [...canonical.values()];
    const published = available.filter((e) => /(?:^|\/)skills\/[^/]+\/SKILL\.md$/u.test(e.path));
    const inventory = (
      published.length
        ? published
        : available.filter((e) => !/(?:^|[/_-])archive(?:d|s)?(?:[/_-]|$)/iu.test(e.path))
    ).filter((e) => !request.another || !installed.includes(folderName(e)));
    if (
      inventory.length > 512 ||
      inventory.reduce((sum, e) => sum + (e.size ?? 0), 0) > 32 * 1024 * 1024
    )
      throw new GithubSkillImportError(
        '候補が調査の上限を超えています。Skill名を指定してください。',
      );
    progress?.(
      inventory.length + '件のSkill候補を見つけました。SKILL.mdの説明と対応形式を調べます。',
    );
    const candidates: { entry: TreeEntry; metadata: SkillCandidate }[] = [];
    for (let offset = 0; offset < inventory.length; offset += 5) {
      const batch = await Promise.all(
        inventory.slice(offset, offset + 5).map(async (entry) => {
          const dir = directory(entry);
          const files = packageEntries(entries, dir);
          if (
            !supported(files, dir) ||
            files.some((e) => e.path.slice(dir.length) === 'team/blueprint.json')
          )
            return;
          let content: string;
          try {
            content = await readOriginal(base, entry, signal, read);
          } catch (error) {
            if (error instanceof UnsupportedPackageError) return;
            throw error;
          }
          try {
            const parsed = analyzeSkillPackage(Buffer.from(content));
            if (
              content.length > MAX_EXECUTABLE_SKILL_CHARACTERS ||
              parsed.compatibility.requiresConversion ||
              containsSkillCredential(content) ||
              containsSkillCredential(parsed.name + '\n' + parsed.description)
            )
              return;
            const relevant = request.selector.startsWith('フロントエンド')
              ? /front.?end|user interface|web (?:app|page)|フロントエンド|画面(?:設計|実装)/iu
              : /実装|コーディング|開発|アプリ.{0,8}(?:構築|作成)|implement|coding|front.?end|build.{0,40}(?:apps?|interfaces?|websites?)/iu;
            if (!relevant.test(parsed.description)) return;
            materials.set(entry.sha, content);
            return { entry, metadata: { name: parsed.name, description: parsed.description } };
          } catch {
            return;
          }
        }),
      );
      for (const candidate of batch) if (candidate) candidates.push(candidate);
    }
    if (!candidates.length)
      throw new GithubSkillImportError('原文のまま取り込めるChat Skillが見つかりません。');
    const compared = candidates.length;
    progress?.(compared + '件の名前と説明を、選択中のモデルで比較します。');
    while (candidates.length) {
      const decision = await review(
        candidates.map((c) => c.metadata),
        request.selector,
      );
      const chosen = candidates[decision.index - 1];
      if (!chosen) break;
      try {
        const candidate = await downloadPackage(chosen.entry, decision.reason, compared);
        if (
          !options.acceptsPackage ||
          (await options.acceptsPackage(candidate.skillId, candidate.files))
        )
          return candidate;
      } catch (error) {
        if (!(error instanceof UnsupportedPackageError)) throw error;
      }
      candidates.splice(decision.index - 1, 1);
      progress?.(
        '「' + folderName(chosen.entry) + '」は原文のまま登録できないため、候補から除きました。',
      );
    }
    throw new GithubSkillImportError('依頼に合う登録可能な候補が見つかりませんでした。');
  }
  const chosen = request.selector
    ? canonical.get(request.selector.toLowerCase())
    : canonical.size === 1
      ? [...canonical.values()][0]
      : undefined;
  if (!chosen)
    throw new GithubSkillImportError(
      '対象を特定できません。リポジトリのURLとSkill名を指定してください。',
    );
  return downloadPackage(chosen, '', 0);
}
