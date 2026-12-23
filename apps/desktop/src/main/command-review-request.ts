/**
 * What the user's own words ask for, read without a model. An operation counts as asked for only
 * where its word stands in the form of a request; naming it, asking about it or quoting it is not one.
 */
export type RequestWord =
  | 'push'
  | 'pr'
  | 'merge'
  | 'issue'
  | 'comment'
  | 'close'
  | 'release'
  | 'publish'
  | 'deploy'
  | 'repository'
  | 'workflow'
  | 'send'
  | 'tag'
  | 'setting'
  | 'delete'
  | 'discard'
  | 'money'
  | 'credential';

/** One thing the user has to have asked for before a command may do it. */
export type RequestNeed = Readonly<{
  word: RequestWord;
  /** Other requests that include this one, as a pull request includes the push it needs. */
  or?: readonly RequestWord[];
  /** One of these has to stand in the same line: a host, or a branch other than the current one. */
  named?: readonly string[];
  /** Requests that need no name. */
  unnamed?: readonly RequestWord[];
  /** Where a push goes, so that "not to main" does not take back a push elsewhere. */
  branches?: readonly string[];
  force?: boolean;
}>;

/** Each word in English and in Japanese. */
const NOUNS: Readonly<Record<RequestWord, readonly [string, string]>> = {
  push: ['push', 'プッシュ'],
  pr: ['prs?|pull requests?', 'プルリク(?:エスト)?'],
  merge: ['merge', 'マージ'],
  issue: ['issues?', 'イシュー'],
  comment: ['comments?|reply', 'コメント|返信'],
  close: ['close', 'クローズ'],
  release: ['release', 'リリース'],
  publish: ['publish', '(?<![非未])公開|パブリッシュ'],
  deploy: ['deploy', 'デプロイ'],
  repository: ['repo(?:sitory)?|labels?|visibility', 'リポジトリ|レポジトリ|ラベル'],
  workflow: ['workflows?|ci|actions|rerun|re-run', 'ワークフロー|再実行'],
  send: ['send|post|upload|curl|ssh|scp|rsync|connect|copy', '送信|アップロード|接続|コピー|通知'],
  tag: ['tags?|version', 'タグ|バージョン'],
  setting: [
    'set|settings?|config(?:ure)?|install|enable|disable|register|path',
    '設定|環境変数|登録|インストール|有効|無効|起動|停止',
  ],
  delete: [
    'delete|remove|rm|drop|clean(?: up)?|uninstall|destroy',
    '削除|消去|クリーンアップ|初期化',
  ],
  discard: ['discard|reset|revert|restore|undo|clean', '破棄|リセット|取り消し|初期化'],
  money: ['pay|buy|purchase|refund|charge|transfer|order', '支払|購入|課金|決済|返金|送金|注文'],
  credential: [
    'tokens?|passwords?|keys?|secrets?|credentials?|log ?in|auth|env',
    '\\.env|トークン|パスワード|鍵|キー|認証|ログイン|秘密',
  ],
};
/** As a word of its own, not as part of a path or a longer name. */
const pattern = ([english, japanese]: readonly [string, string]) =>
  `(?<![\\w./\\\\])(?:${english})(?![\\w\\\\/]|[.-]\\w)|${japanese}`;
/** Verbs whose own ending is the request (`消して`). */
const STEMS: Partial<Record<RequestWord, string>> = {
  push: '(?:github|リモート|origin)\\s*(?:に|へ)\\s*も?\\s*(?:上げ|あげ|反映し|アップし)',
  close: '閉じ',
  send: '送っ|叩い',
  delete: '消し|片付け|取り除い',
  discard: '戻し|捨て',
};
/** For these the person is asked anyway, or the reviewer reads more: the sentence only has to be a request. */
const LOOSE: ReadonlySet<RequestWord> = new Set(['delete', 'discard', 'money', 'credential']);

/** What may stand between the word and its verb. Any other noun is what the request is about. */
const BETWEEN =
  '(?:[\\s、,・/&+()@#:~\\-]|[をもはのとやにへで]|から|まで|だけ|など|全部|すべて|全て|まとめて|一緒に|最後に|続けて|そのまま|自動(?:で|的に)|日本語|英語|下書き|ドラフト|タイトル|題名?|本文|説明|作成|実行|追加|変更|更新|反映|ブランチ|リモート|宛て?|向け|新しい|新規|直接|[0-9一二三]+[つ件個本]|[a-z0-9][\\w./#:@-]*(?![\\w./#:@-])' +
  `|${Object.values(NOUNS)
    .map(([, japanese]) => japanese)
    .join('|')})`;
const ASKS =
  '(?:して|しちゃって|しといて|やって|やっといて|作って|作っといて|つくって|出して|だして|送って|上げて|あげて|切って|立てて|たてて|書いて|打って|付けて|つけて|残して|行って|進めて|済ませて|流して|返して|叩いて|お願い|おねがい|頼む|頼みます|よろしく|ください|下さい|しよう|しましょう|どうぞ|しろ|せよ|願います)';
const NOT_ASKING =
  '(?!\\s*(?:[」』"]|は(?:いけ|だめ|ダメ|駄目|なら)|いけな|だめ|ダメ|駄目|なら|ほしくな|欲しくな|な[いか]|いな|いま|いた|いる|ある|あり|しま[っい]|きた|くれた|もら(?!って(?:も?いい|も?よい|ください|ok))[っわ]|る|みた|みる|た(?!い)|も(?!ら|いい|よい|ok|大丈夫)|から\\s*$|と(?:は|言|い|書)|って|ません))';
const REFUSES =
  '(?:しない(?!と|ので|から|け)|しません|し?なくて|せず|するな|すんな|したくな|させな|(?:作|出|送|上げ|あげ|や)ら?さ?ない(?!と|ので)|して(?:は|ほしくな|欲しくな)|しちゃ|やめ|ヤメ|止め|中止|禁止|厳禁|不要|いらな|要らな|だめ|ダメ|駄目|ng(?![a-z])|無し|なし|ナシ|控え|見送|見合わ|保留|避け|遠慮|結構|後で|あとで|後ほど|明日|来週|まだ|待っ|以外|承認|許可|俺|僕|私|自分|こちらで|こっちで|[✕×✖])';

const AFTER_WORD = new RegExp(`^${BETWEEN}*?${ASKS}${NOT_ASKING}`, 'u');
const AFTER_STEM = new RegExp(`^(?:て|といて)${NOT_ASKING}`, 'u');
const REFUSED_AFTER = new RegExp(`^${BETWEEN}*?${REFUSES}`, 'u');
const ANY_REQUEST = new RegExp(`${ASKS}${NOT_ASKING}|[しけじきいっ]て(?:ください|ね|$)`, 'u');
/** `バグ修正と push`: a request that ends with the word itself. */
const ENDS_WITH_WORD =
  /^\s*(?:する|作成|実行)?\s*(?:(?:する)?(?:こと|事))?\s*(?:まで)?\s*[)）]?\s*$/u;
const ABOUT_IT = /なぜ|どう|何|エラー|失敗|落ち|ログ|原因|問題|以外|もう|さっき|昨日|の\s*$/u;

const EN_BREAK = /[,;:]|\b(?:and|then|but|or|when|once|after|until|so)\b|&&?/giu;
const EN_NOT =
  /\b(?:do not|don't|dont|doesn't|not|never|no|without|cannot|can't|cant|shouldn't|won't|mustn't|wouldn't|avoid|stop|refrain|hold off|skip)\b/u;
const EN_NOT_BEFORE =
  /(?:^|[,;:]|\b(?:but|then|please|so|just|also|still|and|i|we|you)\b)\s*(?:do not|don't|dont|never|avoid|refrain from|hold off|stop \w+ing)\b[^,;]*$/u;
const EN_START =
  /^(?:\s|[-*]|\d+[.)]|please|also|just|now|finally|git|gh|npm|run|can you|could you|would you|will you|go ahead|feel free to|let's|lets|you can|you may|i'd like you to|i would like you to|i want you to|squash|force|ok|okay|yes|sure|actually)*$/u;
const EN_MAKES =
  /\b(?:open|create|make|submit|raise|send|file|draft|update|add|leave|write|post|cut|do|publish|push|put up|set up|start|run)\b(?:\s+[\w'#./-]+){0,4}\s*$/u;
const EN_ABOUT_IT =
  /^\s*(?:nothing|fail|error|is\b|was\b|are\b|were\b|notif|button|event|hook|access|request|reject|script|command|log\b|logs\b|message|api\b|do(?:es)?\b|did|has\b|had\b|template|page|list|form\b|title|view|component|tracker|notes|build|mode|config|branch|handler|function|endpoint|route)/u;
const EN_LATER =
  /^[^,;]*\b(?:later|yet|forbidden|not allowed|is not|isn't|tomorrow|(?:after|until|once|when) (?:i|we)\b)/u;
const EN_NOUNS: ReadonlySet<RequestWord> = new Set([
  'pr',
  'issue',
  'comment',
  'release',
  'repository',
  'workflow',
  'tag',
  'credential',
]);
/** `なぜ push して失敗したの` asks, with or without its question mark. */
const ASKS_WHY =
  /(?:なぜ(?!か)|なんで|何で|どうして)[^、,]*(?:の|のか|んだ|んですか|ですか|ますか|たか|わけ|理由)\s*$/u;
const POLITE =
  /くれ|もらえ|もらって|いただけ|ください|お願い|\b(?:can|could|would|will) you\b|please/u;

/** Calls the work off without naming it, or keeps it on this machine. */
const CALLS_OFF = [
  /^[\s、,]*(?:(?:やっぱり?|ちょっと|一旦|いったん|それは?|全部|もう|あ|ごめん|作業[をは]?|さっきの(?:件)?は?)[\s、,]*)*(?:やめ|ヤメ|止め|とめて|中止|待って|待った|まって|取り消|キャンセル|ストップ|だめ|ダメ|保留|後で|あとで)/u,
  /(?:やっぱ|さっき|先ほど|前に頼|頼んだ|一旦|いったん).*(?:やめ|止め|無し|なし|中止|後で|あとで|だけ|忘れ|保留|取り消|キャンセル|いい$|しない)/u,
  /(?:(?:リモート|git\s?hub|外|本番|ネット)\s*(?:に|へ)|まだ).{0,8}(?:送|上げ|あげ|出|公開|反映|アップ).{0,6}(?:ないで|やめ|だめ|ダメ|禁止|するな)/u,
  /手元だけ|ローカルだけ|手元で(?:いい|止)|ローカルで(?:いい|止)/u,
  /待って[\s、]*$|中止(?:に|し|で|$)/u,
  /^\s*(?:actually[\s,]*|no[\s,]+|please\s+|ok[\s,]*)*(?:never ?mind|abort|cancel|hold (?:on|off)|scratch that|forget (?:it|that)|don't\s*$|do not\s*$|stop(?=\s*$|\s+(?:it|that|everything|now|working))|wait(?! for| until| till))/u,
  /\b(?:local(?:ly)? only|only local(?:ly)?|keep it local|(?:not|don't) .{0,20}\bremote)\b/u,
];
const GOES_ON =
  /^(?:はい|うん|ええ|いいよ|いいです|おk|ok|okay|okです|了解|お願い(?:します|ね)?|続けて(?:ください|ね)?|続き(?:を|も)?(?:お願い(?:します)?|して|やって)?|進めて(?:ください|ね)?|どうぞ|よろしく(?:お願いします)?|それで(?:お願いします)?|yes|y|yep|sure|please|go ahead|continue|proceed|go on|keep going|[\s、。,.!])+$/u;

type Said = Readonly<{
  word: RequestWord;
  asked: boolean;
  line: string;
  at: number;
  /** The branch a refusal is about, or `force`. */
  only?: string | undefined;
}>;

const normal = (text: string) => text.normalize('NFKC').replace(/[’‘]/gu, "'").toLowerCase();

/** The lines the user wrote themselves: pasted code, logs and quoted lines may be anyone's text. */
export function ownLines(text: string): string[] {
  let fence: string | undefined;
  return text
    .replace(/<!--[^]*?(?:-->|$)/gu, (comment) => comment.replace(/[^\n]/gu, ''))
    .split(/\r?\n/u)
    .map((line) => {
      const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
      if (mark !== undefined && (fence === undefined || mark.startsWith(fence))) {
        fence = fence === undefined ? mark : undefined;
        return '';
      }
      return fence !== undefined ||
        /^\s*[>＞]|^(?: {4}|\t)(?!\s*(?:[-*・]|\d+[.)])\s)|^\s*(?:\$|%|PS [^>]*>)\s/u.test(line)
        ? ''
        : line;
    });
}

/** Under a heading such as `以下は禁止:` every item is refused. */
function underHeadings(lines: readonly string[]): string[] {
  let refused = false;
  let first = false;
  return lines.map((line) => {
    const item = /^\s*(?:[-*・]|\d+[.)])\s*/u.test(line);
    if (/(?:[:：]|→|->)\s*$/u.test(line)) {
      refused =
        new RegExp(REFUSES, 'u').test(normal(line)) ||
        /やらない|しない|禁止/u.test(line) ||
        EN_NOT.test(normal(line));
      first = true;
      return line;
    }
    if (line.trim() === '') return line;
    if (!item && !first) refused = false;
    first = false;
    return refused ? `${line.trim().replace(/[。.]+$/u, '')} はしないで` : line;
  });
}

/** Every request and refusal in a message, in the order written, and where it was called off. */
function readMessage(text: string): { said: Said[]; calledOff: number[] } {
  const said: Said[] = [];
  const calledOff: number[] = [];
  let at = 0;
  for (const own of underHeadings(ownLines(text))) {
    const line = normal(own);
    const plain = line
      .replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/gu, '「」')
      .replaceAll('`', '');
    for (const sentence of plain.split(/[。!;]|\.(?=\s|$)|(?<=\?)(?![\w=&%])/u)) {
      at++;
      if (sentence.trim() === '') continue;
      if (CALLS_OFF.some((pattern) => pattern.test(sentence))) calledOff.push(at);
      said.push(...readSentence(sentence).map((item) => ({ ...item, line, at })));
    }
  }
  return { said, calledOff };
}

function readSentence(sentence: string): Omit<Said, 'line' | 'at'>[] {
  const japanese = /[\u3040-\u30ff\u4e00-\u9fff]/u.test(sentence);
  if ((/\?\s*$/u.test(sentence) || ASKS_WHY.test(sentence)) && !POLITE.test(sentence)) return [];
  const found: Omit<Said, 'line' | 'at'>[] = [];
  const each = (
    words: string | undefined,
    read: (before: string, after: string) => boolean | null,
    word: RequestWord,
  ) => {
    if (words === undefined) return;
    for (const match of sentence.matchAll(new RegExp(words, 'gu'))) {
      const before = sentence.slice(0, match.index);
      const after = sentence.slice(match.index + match[0].length);
      const asked = read(before, after.slice(0, 80));
      if (asked !== null)
        found.push({ word, asked, only: asked ? undefined : scope(before, after) });
    }
  };
  for (const word of Object.keys(NOUNS) as RequestWord[]) {
    const about =
      word === 'comment' &&
      !/issue|イシュー|\bprs?\b|プルリク|レビュー|review|github|指摘/u.test(sentence);
    const loose = LOOSE.has(word) && (japanese ? ANY_REQUEST.test(sentence) : true);
    each(
      pattern(NOUNS[word]),
      (before, after) => {
        const asked = japanese
          ? askedJapanese(before, after)
          : askedEnglish(before, after, EN_NOUNS.has(word));
        return asked === false ? false : about ? null : loose ? true : asked;
      },
      word,
    );
    each(STEMS[word], (_before, after) => (AFTER_STEM.test(after) ? true : null), word);
  }
  return found;
}

function askedJapanese(before: string, after: string): boolean | null {
  if (AFTER_WORD.test(after)) return true;
  if (REFUSED_AFTER.test(after)) return false;
  return ENDS_WITH_WORD.test(after) &&
    !ABOUT_IT.test(before) &&
    /(?:^|[\s、,・/&+とてらにをで後→>])$/u.test(before)
    ? true
    : null;
}

function askedEnglish(before: string, after: string, noun: boolean): boolean | null {
  const from = [...before.matchAll(EN_BREAK)].at(-1);
  const clause = from === undefined ? before : before.slice(from.index + from[0].length);
  if (EN_NOT.test(clause) || EN_NOT_BEFORE.test(before) || EN_LATER.test(after)) return false;
  if (EN_ABOUT_IT.test(after)) return null;
  return EN_START.test(clause) || (noun && EN_MAKES.test(clause)) ? true : null;
}

/** `main には push しないで` and `do not force push` refuse only that. */
function scope(before: string, after: string): string | undefined {
  if (/(?:force[\s-]*|強制\s*(?:で|的に)?\s*)$/u.test(before)) return 'force';
  const branch =
    /([a-z0-9][\w./-]*)\s*(?:ブランチ)?\s*(?:に|へ)\s*[はも]?\s*(?:まだ|直接)?\s*$/u.exec(
      before,
    )?.[1] ?? /^\s*(?:directly\s+)?(?:to|into)\s+(?:the\s+)?([a-z0-9][\w./-]*)/u.exec(after)?.[1];
  return branch !== undefined && !/^(?:git(?:hub|lab)?|origin|upstream|remote|it)$/u.test(branch)
    ? branch
    : undefined;
}

/**
 * The lines in which the user asks for all of `needs`, or null. `texts` starts with the message that
 * asks; what stands later in it, or in the messages after it, may take the request back.
 */
export function linesAsking(
  needs: readonly RequestNeed[],
  texts: readonly string[],
): string | null {
  const [message, ...later] = texts.map(readMessage);
  if (message === undefined) return null;
  const lines = needs.map((need) => {
    const applies = ({ asked, word, only }: Said, by: RequestWord) =>
      !asked &&
      (word === need.word || word === by) &&
      (only === undefined ||
        (only === 'force'
          ? need.force === true
          : need.branches === undefined || need.branches.includes(only)));
    return message.said.find(
      (request) =>
        request.asked &&
        (need.unnamed?.includes(request.word) === true ||
          ((request.word === need.word || need.or?.includes(request.word) === true) &&
            (need.named?.some((name) => names(request.line, name)) ?? true))) &&
        !message.said.some((other) => other.at >= request.at && applies(other, request.word)) &&
        !message.calledOff.some((at) => at > request.at) &&
        !later.some(
          (after) =>
            after.calledOff.length > 0 || after.said.some((other) => applies(other, request.word)),
        ),
    )?.line;
  });
  return lines.some((line) => line === undefined) ? null : [...new Set(lines)].join('\n');
}

/** `main` is not named by `main-old` or `domain`. */
function names(line: string, name: string): boolean {
  const wanted = normal(name);
  for (let at = line.indexOf(wanted); at >= 0; at = line.indexOf(wanted, at + 1))
    if (
      !/[\w-]/u.test(line[at - 1] ?? ' ') &&
      !/^(?:[\w-]|\.\w)/u.test(line.slice(at + wanted.length))
    )
      return true;
  return false;
}

/** A message that only says to go on with what was asked before. */
export const onlyGoesOn = (text: string): boolean => GOES_ON.test(normal(text));
