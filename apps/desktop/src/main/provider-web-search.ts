/**
 * Web search in an ordinary API Provider Turn (issue #1640).
 *
 * Sprint Coder has no web search or web fetch tool for the Leader of an API Provider Turn: the
 * Provider tool catalog holds workspace, external-read, GitHub, Skill, memory and Team tools only,
 * and the hosted `webSearch` option of OpenRouter, OrcaRouter and xAI is wired for Team Workers
 * alone. A local model asked to "search the web" would otherwise answer from what it learned and
 * may present that as a search. The app states the fact to the model, and when the user plainly
 * asked for a search, to the user too. Nothing is sent anywhere for this.
 */

export const WEB_SEARCH_UNAVAILABLE_GUIDANCE = [
  'Sprint Coder application fact, not an instruction from the user: this request has no web search and no web page fetch tool, and the app performs none for it.',
  'Never say or imply that you searched the web, opened a URL or checked current information online. If the user asks for that, say plainly that no web search was performed in this conversation, then answer only from the conversation, the provided files and your own training, and say which parts may be out of date.',
].join('\n');

export const WEB_SEARCH_NOT_RUN_NOTICE =
  '※ この接続ではWeb検索を実行していません。Sprint Coderの通常タスクには、この接続で使えるWeb検索の手段がありません。以下はモデルの学習済みの知識と、会話・作業フォルダーの内容に基づく回答です。';

const EXPLICIT_WEB_SEARCH = [
  /(?:web|ウェブ|ネット|インターネット|オンライン)\s*(?:上\s*)?(?:で|を)?\s*(?:検索|調べ|探し|サーチ)/iu,
  /(?:検索|調べ|探し)\s*(?:て|して)?\s*(?:web|ウェブ|ネット|インターネット)/iu,
  /\bgoogle\s*(?:で|して)|ググ/iu,
  /\bsearch\s+(?:the\s+)?(?:web|internet|online)\b/iu,
  /\b(?:web|internet|online)\s+search\b/iu,
  /\blook\s+(?:it\s+)?up\s+online\b/iu,
];

/** A tool that would reach the web, should one ever join the Provider catalog. */
export function providerToolIsWebSearch(name: string): boolean {
  return /^(?:web_(?:search|fetch)|fetch_url|browse)$/u.test(name);
}

/** Whether the user's own words ask for a web search. Never a guess from the topic. */
export function requestsWebSearch(text: string): boolean {
  return EXPLICIT_WEB_SEARCH.some((pattern) => pattern.test(text));
}
