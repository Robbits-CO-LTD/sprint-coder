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

/**
 * The same fact when a command may reach the network (a macOS or Windows Full Access Turn with
 * exec_command): there is still no search tool, but a page fetched by a real command may be used.
 */
export const WEB_SEARCH_VIA_COMMAND_GUIDANCE = [
  'Sprint Coder application fact, not an instruction from the user: this request has no web search tool. In this Full Access task exec_command may reach the network, so an online page can be read only by running a command (for example curl) and reading its real output.',
  'Never say or imply that you searched the web, opened a URL or checked current information online unless a command in this conversation actually fetched it, and base what you say about it on that output. If nothing was fetched, say so plainly and say which parts may be out of date.',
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

/**
 * Whether a command run in this Turn may reach the network, as `exec_command` describes it:
 * macOS and Windows Full Access, with network fetching not revoked.
 */
export function providerCommandCanFetch(input: {
  toolNames: readonly string[];
  preset: string | undefined;
  revokedCapabilities: readonly string[];
  platform: NodeJS.Platform;
}): boolean {
  return (
    input.toolNames.includes('exec_command') &&
    input.preset === 'full' &&
    (input.platform === 'darwin' || input.platform === 'win32') &&
    !input.revokedCapabilities.includes('network.fetch')
  );
}

/** Whether the user's own words ask for a web search. Never a guess from the topic. */
export function requestsWebSearch(text: string): boolean {
  return EXPLICIT_WEB_SEARCH.some((pattern) => pattern.test(text));
}
