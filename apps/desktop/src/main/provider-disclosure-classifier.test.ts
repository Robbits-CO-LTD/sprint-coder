import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  assessProviderDisclosure,
  assessProviderEgressDisclosure,
  assessStrictProviderDisclosure,
  carried,
  isStopped,
  losesValue,
  maskTeamTexts,
  redactForSend,
  sendableTeamText,
  textForEgressScan,
} from './provider-disclosure-classifier';

describe('Provider send (egress) classification', () => {
  const opaque = '8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH';
  const pullRequest = 'https://github.com/Robbits-CO-LTD/sprint-coder/pull/1306';
  const root = '/private/tmp/sprint-coder-patrol-20260905/workspace';
  const isolationRoot =
    '/Users/dev/Library/Application Support/Sprint Coder/team-worker-worktrees/worktree-3f1c9a7e-5b2d-4e8a-9c04-7d6b1f2a8e35-1';
  // Assembled at run time so the fixtures never sit in the source as a literal webhook or token.
  const slackWebhook = [
    'https://hooks.slack.com/services',
    'T024BE7LD',
    'B01ABCDEF12',
    'aB3aB3cD4cD4eF5eF5gH6gH6',
  ].join('/');
  const discordWebhook = [
    'https://discord.com/api/webhooks',
    '123456789012345678',
    ['Zx8Kp2Qm7Lw4Nv9Rt3Ys6Hb1Jd5Fg0Ca', 'Qw7Er4Ty1Ui8Op5As2Df9Gh6Jk3Lz0Xc', 'Vb'].join('_'),
  ].join('/');
  const telegramBot = `https://api.telegram.org/bot${['123456789', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'].join(':')}/sendMessage`;
  const jwt = [
    'eyJhbGciOiJIUzI1NiJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'abcdefghijklmnopqrstuvwxyz012345',
  ].join('.');

  // Each of these used to stop the send as `high-entropy-value`: long, mixed, random-looking.
  it.each([
    'https://example.com/',
    'https://www.amazon.co.jp/dp/B09B8V1LZ3',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.google.com/search?q=bluetooth+speaker&sca_esv=5f1c2d3e4a5b6c7d&ei=AbCdEfGh',
    'https://www.amazon.co.jp/Echo-Dot-5th-Gen/dp/B09B8SZLLG/ref=sr_1_1',
    pullRequest,
    `${pullRequest} を見て`,
    `[PR 1306](${pullRequest})`,
    'https://github.com/Robbits-CO-LTD/sprint-coder/issues/1298#issuecomment-6892857211',
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd/edit',
    'https://zenn.dev/example/articles/2a9c1f0b7e3d4c5a6b',
    'https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml',
    `launch msedge --url ${pullRequest}`,
    JSON.stringify({ request: `この PR を見て\n${pullRequest}\n終わったら教えて` }),
    createHash('sha256').update('fixture').digest('hex'),
    createHash('sha256').update('fixture').digest('base64'),
    '3f1c9a7e-5b2d-4e8a-9c04-7d6b1f2a8e35',
    Buffer.from('a short image chunk for the test').toString('base64'),
    'quickBrownFoxJumpsOverLazyDog123',
    'realai-ws-codex-graph-Hnb2yq',
    // A Workspace root, a Worker's isolation worktree, and an opaque name under either.
    'F:/sc-real-ai-20260910/fixtures/qwen38',
    root,
    `隔離worktree: ${isolationRoot}（このディレクトリ内だけを変更してください）`,
    `${isolationRoot}/${opaque}`,
    `session ${opaque}`,
  ])('lets a value that only looks random through the send (%#)', (content) => {
    expect(assessProviderEgressDisclosure(content)).toMatchObject({
      classification: 'safe',
      reasons: [],
      redactedContent: content,
    });
  });

  it.each([
    ['an Anthropic key', 'sk-ant-abcdefghijklmnopqrstuvwxyz1234', 'ai-provider-token'],
    ['an OpenAI key', `key ${'sk-proj-abcdefghijklmnopqrstuvwxyz1234'}`, 'ai-provider-token'],
    ['a Google API key', 'AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUv', 'ai-provider-token'],
    [
      'a Slack token',
      ['xoxb', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('-'),
      'slack-token',
    ],
    ['a GitLab token', 'glpat-abcdefghijklmnopqrstuvwxyz', 'gitlab-token'],
    ['an AWS access key ID', 'AKIAIOSFODNN7EXAMPLE', 'known-secret-pattern'],
    ['a GitHub token', `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`, 'known-secret-pattern'],
    ['a JWT', `token is ${jwt}`, 'known-secret-pattern'],
    ['a bearer header', `Authorization: Bearer ${opaque}`, 'known-secret-pattern'],
    ['userinfo in a URL', 'https://alice:correct-horse@example.com/', 'uri-userinfo'],
    ['a cookie header', `Cookie: session=${opaque}`, 'cookie'],
    ['a password field', 'password = "correct horse battery staple"', 'credential-field'],
    [
      'an access token in a URL query',
      'https://example.com/callback?access_token=correct-horse',
      'credential-field',
    ],
    [
      'an API key field under a root',
      `${isolationRoot}/.env\nAPI_KEY=${opaque}`,
      'credential-field',
    ],
    [
      'a key inside a root',
      `/private/tmp/sk-proj-abcdefghijklmnopqrstuvwxyz1234/w`,
      'ai-provider-token',
    ],
    ['a PEM block', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', 'private-key'],
    ['a Slack webhook', slackWebhook, 'webhook-url'],
    ['a Discord webhook', discordWebhook, 'webhook-url'],
    ['a Telegram bot URL', telegramBot, 'webhook-url'],
  ])('still stops %s', (_label, content, reason) => {
    const assessment = assessProviderEgressDisclosure(content);
    expect(assessment.classification).toBe('sensitive');
    expect(assessment.reasons).toContain(reason);
    expect(assessment.reasons).not.toContain('high-entropy-value');
    expect(assessment.redactedContent).not.toBe(content);
  });

  it('redacts the secret part of a webhook URL and keeps its host', () => {
    const assessment = assessProviderEgressDisclosure(`通知先: ${slackWebhook}`);
    expect(assessment.redactedContent).toBe(
      '通知先: https://hooks.slack.com/services/[REDACTED_WEBHOOK]',
    );
    expect(assessment.preview).not.toContain('aB3aB3cD4cD4eF5eF5gH6gH6');
  });

  it('keeps the entropy guess for file content', () => {
    // Only the send changed: a file disclosed as context still treats an opaque value as a secret.
    for (const content of [opaque, `${pullRequest}/${opaque}`])
      expect(assessProviderDisclosure(content, 'notes.json').reasons).toEqual([
        'high-entropy-value',
      ]);
    expect(assessProviderDisclosure(slackWebhook, 'notes.json').reasons).toContain('webhook-url');
  });

  it.each([
    'PRIVATE KEY',
    'RSA PRIVATE KEY',
    'EC PRIVATE KEY',
    'OPENSSH PRIVATE KEY',
    'ENCRYPTED PRIVATE KEY',
    'DSA PRIVATE KEY',
    'PGP PRIVATE KEY BLOCK',
  ])('stops an armored %s, with or without its body and end', (kind) => {
    const body = 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA';
    const block = `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----`;
    for (const content of [
      `鍵: ${block}`,
      `-----BEGIN ${kind}-----`,
      `-----BEGIN ${kind}-----\n${body}`,
    ]) {
      const assessment = assessProviderEgressDisclosure(content);
      expect(assessment.classification).toBe('sensitive');
      expect(assessment.reasons).toContain('private-key');
    }
    expect(assessProviderEgressDisclosure(`鍵: ${block}`).redactedContent).toBe(
      '鍵: [REDACTED_PRIVATE_KEY]',
    );
  });

  it.each(['PUBLIC KEY', 'RSA PUBLIC KEY', 'CERTIFICATE', 'PGP PUBLIC KEY BLOCK'])(
    'lets an armored %s through',
    (kind) => {
      const content = `-----BEGIN ${kind}-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END ${kind}-----`;
      expect(assessProviderEgressDisclosure(content)).toMatchObject({
        classification: 'safe',
        redactedContent: content,
      });
    },
  );

  // Assembled at run time so the source holds no literal token.
  const alnum = (length: number) =>
    'Zx8Kp2Qm7Lw4Nv9Rt3Ys6Hb1Jd5Fg0CaQw7Er4Ty1Ui8Op5As2Df9Gh6'.repeat(2).slice(0, length);
  it.each([
    ['an npm token', `//registry.npmjs.org/:_authToken=${['npm', alnum(36)].join('_')}`],
    ['a Hugging Face token', `HF ${['hf', alnum(34)].join('_')}`],
    ['a SendGrid key', ['SG', alnum(22), alnum(43)].join('.')],
    ['a Google OAuth token', `token ${['ya29', `a0${alnum(40)}`].join('.')}`],
    ['a Stripe live secret key', ['sk', 'live', alnum(24)].join('_')],
    ['a Stripe restricted key', ['rk', 'live', alnum(24)].join('_')],
  ])('stops %s by its prefix', (_label, content) => {
    const assessment = assessProviderEgressDisclosure(content);
    expect(assessment.classification).toBe('sensitive');
    expect(assessment.reasons).toContain('service-token');
    expect(assessment.redactedContent).not.toContain(alnum(20));
  });

  it.each([
    'curl -H "Authorization: Basic YWxhZGRpbjpvcGVuc2VzYW1l" https://example.com/',
    'authorization: basic dXNlcjpwYXNzd29yZA==',
  ])('stops an HTTP Basic credential in a header (%#)', (content) => {
    const assessment = assessProviderEgressDisclosure(content);
    expect(assessment.reasons).toContain('authorization-header');
    expect(assessment.redactedContent).not.toMatch(/YWxhZGRpbjpvcGVuc2VzYW1l|dXNlcjpwYXNzd29yZA/u);
  });

  it.each([
    'npm_config_cache=/tmp/npm',
    'npm_modules',
    'from huggingface_hub import hf_hub_download',
    'SG.Corp and SG.example.com',
    'ya29 is the prefix of a Google token',
    'sk_live_ is the prefix of a Stripe key',
    'Basic authentication is required',
    'Authorization: Basic',
  ])('lets a word that only shares a prefix through (%#)', (content) => {
    expect(assessProviderEgressDisclosure(content)).toMatchObject({
      classification: 'safe',
      reasons: [],
    });
  });

  it.each([
    ['hooks.slack.com/services', 'T024BE7LD', 'B01ABCDEF12', 'aB3aB3cD4cD4eF5eF5gH6gH6'],
    ['www.discord.com/api/webhooks', '123456789012345678', alnum(68)],
    ['discordapp.com/api/v10/webhooks', '123456789012345678', alnum(68)],
  ])('stops a webhook URL written without its scheme (%#)', (...parts) => {
    const assessment = assessProviderEgressDisclosure(`通知先は ${parts.join('/')} です`);
    expect(assessment.reasons).toContain('webhook-url');
    expect(assessment.redactedContent).toContain('[REDACTED_WEBHOOK]');
  });

  it.each([
    'https://discord.com/api/webhooks/{webhook.id}/{webhook.token}',
    'https://api.telegram.org/bot<token>/sendMessage',
    'https://api.slack.com/messaging/webhooks',
    'See notahooks.slack.com/services/T024BE7LD/B01ABCDEF12',
  ])('lets documentation of a webhook through (%#)', (content) => {
    expect(assessProviderEgressDisclosure(content)).toMatchObject({
      classification: 'safe',
      reasons: [],
    });
  });
});

describe('provider disclosure classifier', () => {
  it.each([
    'See https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml',
    'See https://img.shields.io/github/v/release/Robbits-CO-LTD/sprint-coder?include_prereleases&logo=github',
    'The public identifier `quickBrownFoxJumpsOverLazyDog` is documented here.',
    'The public identifier `quick_brown_fox_jumps_over_lazy_dog` is documented here.',
    'The public path `docs/quick-brown-fox-jumps-over-lazy-dog` is documented here.',
  ])('preserves ordinary document identifiers and public paths (%#)', (content) => {
    expect(assessProviderDisclosure(content, 'README.md')).toMatchObject({
      classification: 'safe',
      redactedContent: content,
    });
    // A file outside a document keeps the entropy guess; the send to a Provider does not.
    expect(assessProviderDisclosure(content).classification).toBe('sensitive');
    expect(assessProviderDisclosure(content, 'output.json').classification).toBe('sensitive');
    expect(assessProviderEgressDisclosure(content)).toMatchObject({
      classification: 'safe',
      redactedContent: content,
    });
  });
  it.each([
    '8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH',
    'AbCdEfGhIjKlMnOpQrStUvWxYz',
    'quickBrownFoxJumpsOverLazyDog123',
    'quick_brown_fox_jumps_over_lazy_dog=',
    'sk-proj-abcdefghijklmnopqrstuvwxyz1234',
    'sk-ant-abcdefghijklmnopqrstuvwxyz1234',
    ['xoxb', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('-'),
    'glpat-abcdefghijklmnopqrstuvwxyz',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
  ])('does not let document syntax hide secret-like values (%#)', (secret) => {
    for (const content of [
      `Read \`${secret}\`.`,
      `Read \`docs/${secret}\`.`,
      `See https://example.com/docs/${secret}`,
      `See https://example.com/docs?value=${secret}`,
      `See https://example.com/docs#${secret}`,
      `The identifier \`quickBrownFoxJumpsOverLazyDog\` precedes ${secret}.`,
    ]) {
      const result = assessProviderDisclosure(content, 'README.md');
      expect(result.classification).toBe('sensitive');
      expect(result.redactedContent).not.toContain(secret);
      expect(result.preview).not.toContain(secret);
    }
  });
  it.each([
    'quickBrownFoxJumpsOverLazyDog',
    'See https://example.com/docs?value=quickBrownFoxJumpsOverLazyDog',
    'See https://example.com/docs#quickBrownFoxJumpsOverLazyDog',
    'password="quickBrownFoxJumpsOverLazyDog"',
    'See https://alice:quickBrownFoxJumpsOverLazyDog@example.com/docs',
    '-----BEGIN PRIVATE KEY-----\nquickBrownFoxJumpsOverLazyDog\n-----END PRIVATE KEY-----',
  ])('keeps ambiguous values and credential context sensitive (%#)', (content) => {
    const result = assessProviderDisclosure(content, 'README.md');
    expect(result.classification).toBe('sensitive');
    expect(result.redactedContent).not.toContain('quickBrownFoxJumpsOverLazyDog');
  });
  it.each(['sha256', 'sha384', 'sha512'])(
    'does not redact a valid %s integrity digest',
    (algorithm) => {
      const integrity = `${algorithm}-${createHash(algorithm).update('public package fixture').digest('base64')}`;
      const content = JSON.stringify({ integrity });
      expect(assessProviderDisclosure(content, 'package-lock.json')).toMatchObject({
        classification: 'safe',
        redactedContent: content,
      });
      expect(assessProviderDisclosure(JSON.stringify({ password: integrity })).classification).toBe(
        'sensitive',
      );
    },
  );
  it('recognizes the literal public alphabet without accepting opaque base64', () => {
    expect(assessProviderDisclosure('abcdefghijklmnopqrstuvwxyz').classification).toBe('safe');
    expect(assessProviderDisclosure('8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH').classification).toBe(
      'sensitive',
    );
  });
  it.each([
    ['URI userinfo', 'postgres://alice:correct-horse@example.com/db', 'uri-userinfo'],
    ['OpenAI key', 'key=sk-proj-abcdefghijklmnopqrstuvwxyz1234', 'ai-provider-token'],
    ['Anthropic key', 'sk-ant-abcdefghijklmnopqrstuvwxyz1234', 'ai-provider-token'],
    ['Slack token', ['xoxb', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('-'), 'slack-token'],
    ['GitLab token', 'glpat-abcdefghijklmnopqrstuvwxyz', 'gitlab-token'],
    ['AWS key', 'AKIAIOSFODNN7EXAMPLE', 'known-secret-pattern'],
    ['PEM key', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', 'private-key'],
    ['structured field', '{"client_secret":"not-for-a-provider"}', 'credential-field'],
    ['quoted secret with spaces', 'password="correct horse battery staple"', 'credential-field'],
    ['high entropy', 'session 8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH', 'high-entropy-value'],
  ])('classifies and redacts %s', (_label, content, reason) => {
    const result = assessProviderDisclosure(content);
    expect(result.classification).toBe('sensitive');
    expect(result.reasons).toContain(reason);
    expect(result.redactedContent).not.toBe(content);
    expect(result.preview).not.toContain('correct-horse');
    expect(result.sourceDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.disclosedDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('treats credential-prone filenames as uncertain without blocking ordinary source files', () => {
    const uncertain = assessProviderDisclosure('region=us-east-1\n', '.env');
    expect(uncertain).toMatchObject({
      classification: 'uncertain',
      reasons: ['credential-prone-filename'],
      redactedContent: '[REDACTED_UNCERTAIN_CREDENTIAL_FILE]',
    });
    expect(uncertain.preview).not.toContain('us-east-1');
    expect(
      assessProviderDisclosure('export const greeting = "hello";\n', 'src/index.ts'),
    ).toMatchObject({ classification: 'safe', reasons: [] });
  });

  it('hands over nothing of a credential file, also where it finds one of its values', () => {
    const found = assessProviderDisclosure(
      '{"db_password":"changeme","mailer":"correcthorse"}',
      'service.account.json',
    );
    expect(found.classification).toBe('sensitive');
    expect(found.redactedContent).toBe('[REDACTED_UNCERTAIN_CREDENTIAL_FILE]');
  });

  it('redacts a complete quoted credential value including spaces', () => {
    const result = assessProviderDisclosure('password="correct horse battery staple"\nnext=ok');
    expect(result.redactedContent).toBe('password=[REDACTED]\nnext=ok');
    expect(result.preview).not.toContain('horse');
  });

  it('bounds the approval preview and never includes a detected raw value', () => {
    const secret = ['xoxb', '1234567890', 'abcdefghijklmnopqrstuvwxyz'].join('-');
    const result = assessProviderDisclosure(`${secret}\n${'safe '.repeat(1_000)}`);
    expect(result.preview.length).toBeLessThanOrEqual(2_080);
    expect(result.preview).not.toContain(secret);
  });
});

describe('ordinary code beside a credential name', () => {
  const read = (content: string, path = 'src/a.ts') => assessProviderDisclosure(content, path);

  it.each([
    'type Login = { user: string; password: string };',
    'type Login = { password: string | null | undefined; token: unknown };',
    'function login(password: string, token: string): void {}',
    'function login(\n  password: string,\n): void {}',
    'const schema = z.object({ apiKey: z.string() });',
    'const schema = z.object({ apiKey: z.string().trim(), secret: z.string().optional() });',
    'const login = { password: input.password, token: FileRevisionToken, apiKey: process.env.API_KEY };',
    'const token = createHash(sha256).update(utf8(value));',
    'const names: { token: Map<string, string>; password?: string } = load();',
    'class A { password!: string; token = ""; }',
    'if (token === other) {\n  log("same");\n}',
    '/** Reads the `token: string` of a user. */\nlet token: string;',
    'const token = await getToken();',
    'const token = await this.tokens.read(id);',
    'const token = await pendingToken;',
    'const token = getToken()',
    'const accessToken = store.current.readToken(user, scope);',
    'const s = `x${a}`;\nconst token = getToken();',
    'const q = /["\'`]/u;\nconst token = getToken();',
    'interface Jar {\n  cookie: string;\n}',
    'const refreshToken: string = createToken();',
  ])('leaves it as it is (%#)', (content) => {
    expect(read(content)).toMatchObject({ classification: 'safe', redactedContent: content });
  });

  it('is limited to code files, and to the shapes that hold no value', () => {
    for (const path of ['config.yaml', 'notes.md', 'config.json', undefined])
      expect(assessProviderDisclosure('password: string', path).classification).toBe('sensitive');
    expect(read('password = hunter22').redactedContent).not.toContain('hunter22');
    expect(read('password: Hunter22Secret,').redactedContent).not.toContain('Hunter22');
    expect(assessProviderDisclosure('password: string', 'secrets.ts').classification).toBe(
      'uncertain',
    );
  });

  it.each([
    ['a quoted value', 'const password = "hunter22";'],
    ['a single-quoted value', "const password = 'hunter22';"],
    ['a quoted value with spaces', 'const password = "my hunter22 value";'],
    ['a template literal', 'const password = `my hunter22 value`;'],
    ['a template literal over lines', 'const password = `first\nhunter22\nlast`;'],
    ['a template literal with a placeholder', 'const password = `${prefix} hunter22`;'],
    ['a default after a type', 'let password: string = "my hunter22";'],
    ['a default on the next line', 'let password: string =\n  "my hunter22";'],
    ['a literal type', "type A = { password: 'none' | 'hunter22' };"],
    ['a literal in a type union', "type A = { password: string | 'hunter22' };"],
    ['a literal argument', 'const apiKey = decrypt("my hunter22");'],
    ['a literal argument over lines', 'const apiKey = decrypt(\n  "my hunter22",\n);'],
    ['an awaited literal argument', 'const token = await decrypt("my hunter22");'],
    ['a fallback', 'const token = getToken() ?? "my hunter22";'],
    ['a fallback on the next line', 'const token = getToken() ??\n  "my hunter22";'],
    ['a fallback led by its operator', 'const token = getToken()\n  || "my hunter22";'],
    ['a fallback after a property', 'const token = process.env.TOKEN || "my hunter22";'],
    ['a comment after a type', 'type A = {\n  password: string; // hunter22\n};'],
    ['a comment after a call', 'const token = getToken(); // was hunter22'],
    ['a comment inside the value', 'const token = getToken(/* hunter22 */);'],
    ['a block comment before the type', 'type A = { password: /* hunter22 */ string };'],
    ['a call shape in a comment', '// password: Summer(hunter22)\n'],
    ['a call shape in a string', 'const c = "password=Summer(hunter22);";'],
    ['a call shape in a template', 'const c = `\npassword: Summer(hunter22)\n`;'],
    ['text joined to a call', 'const token = getToken()hunter22;'],
    ['a long number', 'const token = parse(hunter22, 123456);'],
    ['a quoted key', 'const a = { "password": decrypt("my hunter22") };'],
  ])('masks %s', (_label, content) => {
    const result = read(content);
    expect(result.classification).toBe('sensitive');
    expect(result.redactedContent).not.toContain('hunter22');
    expect(result.preview).not.toContain('hunter22');
    expect(result.redactedContent.split('\n')).toHaveLength(content.split('\n').length);
  });

  it.each([
    ['py', 'password = f"my hunter22"'],
    ['py', 'password = """hunter22"""'],
    ['py', 'password = """\nhunter22\n"""'],
    ['py', 'password: str = "my hunter22"'],
    ['py', 'token = get_token()  # hunter22'],
    ['rs', 'let password = r#"my "hunter22" x"#;'],
    ['rs', 'let password = "first\nhunter22";'],
    ['go', 'password := `my hunter22`\npassword = `my hunter22`'],
    ['cs', 'var password = @"my ""hunter22""";'],
    ['kt', 'val password: String = "my hunter22"'],
    ['swift', 'let password: String = "my hunter22"'],
  ])('masks a literal of .%s (%#)', (extension, content) => {
    const redacted = read(content, `src/a.${extension}`).redactedContent;
    if (extension === 'go') expect(redacted.split('\n')[1]).not.toContain('hunter22');
    else expect(redacted).not.toContain('hunter22');
  });

  it('keeps the long random value check in code', () => {
    const opaque = '8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH';
    for (const content of [
      `const token = f(${opaque});`,
      `password: string; const x = "${opaque}";`,
    ])
      expect(read(content).redactedContent).not.toContain(opaque);
  });

  it('masks only the value beside code it leaves alone', () => {
    expect(
      read('type A = { password: string };\nconst password = "hunter22";\nnext();').redactedContent,
    ).toBe('type A = { password: string };\nconst password = [REDACTED];\nnext();');
  });
});

describe('a value that ordinary code could carry out', () => {
  const BYTES = '174, 47, 154, 16, 202, 193, 206, 113, 199, 190, 53, 133';
  const redact = (extension: string, content: string) =>
    assessProviderDisclosure(content, `src/a.${extension}`);

  it.each([
    ['ts', `const privateKey = Buffer.from([${BYTES}]);`],
    ['ts', `const privateKey = Uint8Array.from([\n  ${BYTES},\n]);`],
    ['ts', `const privateKey = new Uint8Array([${BYTES}]);`],
    ['py', `private_key = bytes([${BYTES}])`],
    ['py', `password = decode([${BYTES}])`],
    ['ts', `const password = String.fromCharCode(${BYTES});`],
    ['ts', `const privateKey = BigInt(0xAE2F9A10CAC1CE71);`],
  ])('masks every number that spells a key in .%s (%#)', (extension, content) => {
    const result = redact(extension, content);
    expect(result.classification).toBe('sensitive');
    expect(result.redactedContent).not.toMatch(/47|154|133|0xAE/u);
  });

  it.each([
    'const token = createToken(\n  user.id,\n  session,\n);',
    'const names: { token: string[] } = load();',
    'const token = getToken()\n// note\nconst next = 1;',
  ])('leaves names over lines alone (%#)', (content) => {
    expect(redact('ts', content)).toMatchObject({
      classification: 'safe',
      redactedContent: content,
    });
  });

  // Nothing tells a limit from a byte of a key, or a remark from an old value, without a parser.
  it.each([
    ['const schema = z.object({ password: z.string().min(8).max(128) });\nnext();'],
    ['const token = await issue(user, { ttl: 60_000 });\nnext();'],
    ['const token = getToken() // note\nnext();'],
  ])('masks a number or a comment beside a name, and only its statement (%#)', (content) => {
    const { redactedContent } = redact('ts', content);
    expect(redactedContent).toMatch(/\[REDACTED\];?\nnext\(\);$/u);
  });

  it.each([
    ['ts', 'const password = getPassword() // c\n  ?? "hunter22x";'],
    ['ts', 'const password = getPassword()\n  // c\n  ?? "hunter22x";'],
    ['ts', 'const password = getPassword()\n  /* c */ || "hunter22x";'],
    ['ts', 'const password = getPassword()\n  /* c */\n  .concat("hunter22x");'],
    ['ts', 'const password = isProd()\n  ? "first"\n  : "hunter22x";'],
    ['ts', 'const password = (getPassword() ?? "hunter22x");'],
    ['ts', 'const apiKey: string[] = ["hunter22x"];'],
    ['rs', 'const API_KEY: &str = "hunter22x";'],
    ['rs', 'pub const API_KEY: &\'static str = "hunter22x";'],
    ['rs', 'let api_key = match env { Ok(k) => k, Err(_) => "hunter22x".into() };'],
    ['kt', 'val apiKey: String? = "hunter22x"'],
    ['kt', 'val apiKey = if (debug) "hunter22x" else load()'],
    ['swift', 'let apiKey: String? = "hunter22x"'],
    ['py', 'password = (get_password()\n  # c\n  or "hunter22x")'],
    ['py', 'login(\n  password=get_password()\n  if prod else "hunter22x")'],
    ['ts', '// password: correct horse hunter22x'],
    ['ts', 'const s = "password: correct horse hunter22x";'],
  ])('masks a literal after a comment, a type or a bracket in .%s (%#)', (extension, content) => {
    const result = redact(extension, content);
    expect(result.classification).toBe('sensitive');
    expect(result.redactedContent).not.toContain('hunter22x');
  });

  it('masks the whole body of a function named after a credential', () => {
    const { redactedContent } = redact(
      'ts',
      'const rules = { password: (value) => {\n  if (!value) return "Too short";\n  return "hunter22x";\n} };\nnext();',
    );
    expect(redactedContent).not.toContain('hunter22x');
    expect(redactedContent).toMatch(/\nnext\(\);$/u);
  });

  const BEFORE = [
    '',
    'const q = /["\'`]/u;\n',
    'const q = /`/;\n',
    'const g = "src/**/*.ts";\n',
    "// don't\n",
    "const c = '\"';\n",
  ];
  it.each([
    ['ts', 'const password = f(")",\n"hunter22x");'],
    ['ts', 'const password = "`" + `a\nhunter22x`;'],
    ['ts', 'const password = f(/* ( */ "a",\n"hunter22x");'],
    ['ts', 'const token: Map<string,\n  string> = new Map([["a", "hunter22x"]]);'],
    ['ts', 'this.password! = "hunter22x";'],
    ['ts', 'env["db_password"] = "hunter22x";'],
    ['ts', 'password ??= "hunter22x";'],
    ['ts', 'const a = "x\\ntoken=hunter22x\\ny";'],
    ['ts', 'const a = `\npassword: HunterPass\n`;'],
    ['ts', '/*\npassword: HunterPass\n*/'],
    ['ts', '/**\n password: HunterPass\n */'],
    ['ts', '// password: HunterPass'],
    ['tsx', 'return <p>\n  password: HunterPass\n</p>;'],
    ['py', 'x = """\npassword: HunterPass\n"""'],
    ['py', '# token=HunterPass'],
    ['rs', 'let a = "x\npassword: HunterPass\ny";'],
    ['rs', 'let password = "a\nhunter22x";'],
    ['kt', 'val password = if (a)\n"hunter22x"\nelse b'],
    ['go', 'password := "hunter22x"'],
    ['java', 'String password = "hunter22x";'],
  ])('masks it in .%s whatever quotes stand before it (%#)', (extension, content) => {
    for (const before of BEFORE)
      expect(redact(extension, `${before}${content}\n`).redactedContent, before).not.toMatch(
        /hunter/iu,
      );
  });

  it('masks a private key whose end is missing to the end of the text', () => {
    for (const path of ['a.ts', 'a.txt'])
      expect(
        assessProviderDisclosure('a\n-----BEGIN PRIVATE KEY-----\nMIIabc\n', path).redactedContent,
      ).toBe('a\n[REDACTED_PRIVATE_KEY]');
    expect(
      redact('ts', "if (a.includes('-----BEGIN PRIVATE KEY-----')) b();\nnext();").redactedContent,
    ).toBe("if (a.includes('[REDACTED_PRIVATE_KEY]')) b();\nnext();");
  });

  it.each([
    ['c.yaml', 'password: correct horse battery staple\nregion: tokyo'],
    ['c.yaml', 'password: ab12cd,battery\nregion: tokyo'],
    ['c.toml', "password = '''correct horse battery'''\nregion: tokyo"],
    ['c.toml', "password = '''\ncorrect horse\nbattery'''\nregion: tokyo"],
    ['c.sh', 'export PASSWORD=abc\\ battery\nregion: tokyo'],
  ])('masks a value to the end of its line in %s (%#)', (path, content) => {
    const { redactedContent } = assessProviderDisclosure(content, path);
    expect(redactedContent).not.toMatch(/horse|battery/u);
    expect(redactedContent).toContain('region: tokyo');
  });

  it('reads a file made only of labels in bounded time, and leaves none of it unread', () => {
    const started = performance.now();
    for (const label of ['token: ("a", ', 'token: (', 'token: a;', 'password = "x"\n', '/*token:'])
      expect(
        redact('ts', `${label.repeat(10_000)}\npassword = "hunter22x"`).redactedContent,
      ).not.toContain('hunter22x');
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  // The end of a value is where these leaked: each kept a part of it behind a line or a comma.
  it.each([
    ['py', 'user, password = get_user(), "hunter22x"'],
    ['py', 'password = get_user(), "hunter22x"'],
    ['go', 'user, password = getUser(), "hunter22x"'],
    ['ts', 'const x = (password = getPassword()) || "hunter22x";'],
    ['ts', 'const x = `\n`; if ((password = getPassword()) || "hunter22x") {}'],
    ['ts', 'const password = getPassword()\n("hunter22x")'],
    ['ts', 'const password = decode\n`hunter22x`'],
    ['ts', 'const password = prefix\n- "hunter22x"'],
    ['ts', 'const auth = { password: getPassword(), "hunter22x" };'],
    ['cs', 'var password = config switch\n{\n    _ => "hunter22x"\n};'],
    ['cs', 'SecretValue password = new()\n{\n    Value = "hunter22x"\n};'],
    ['cs', 'var password = CreateFrom(options)\n{\n    Value = "hunter22x"\n};'],
    ['js', 'const getPassword = function ()\n{\n  return "hunter22x";\n};'],
    ['swift', 'var password: String\n{\n    return "hunter22x"\n}'],
    ['py', '# password: )hunter22x'],
    ['py', '# password: ]hunter22x'],
    ['ts', '// password=}hunter22x'],
    ['ts', 'const s = "password=)hunter22x";'],
    ['ts', 'const s = `\npassword: ]hunter22x\n`;'],
    ['ts', '// password: $]hunter22x'],
    ['ts', '// password: secret,hunter22x'],
    ['ts', '// password: getToken(),hunter22x'],
    ['ts', '// password: hunter_password'],
    ['js', 'return (\n  <p>\n    password: HunterPass\n  </p>\n);'],
    ['rs', 'let password = Secret::new(\n    "hunter22x",\n);'],
    ['rs', 'Token::new("hunter22x");'],
    ['yaml', 'password: xK9q,q7:hunter22x'],
    ['yaml', 'password: correct horse:hunter22x'],
    ['yaml', 'password: correct horse\n  hunter22x staple'],
    ['yaml', 'password: ["abcd",\n "hunter22x"]'],
    ['txt', 'DB_PASSWORD=xK9q;abc=hunter22x'],
    ['sh', 'PASSWORD=abcd\\\nhunter22x'],
    ['php', '$password = decrypt("a", key: "hunter22x");'],
    ['php', '$password = getenv("DB")\n  ?: "hunter22x";'],
    ['json', '{"password":{"kind":"b","v":"hunter22x"}}'],
    ['vue', 'const password = `correct horse\nhunter22x`;'],
    ['cpp', 'password = decode(\n  "hunter22x");'],
    ['c', 'char *password = "abcd"\n  "hunter22x";'],
    ['c', 'char *password = "abcd"\n  // note\n  "hunter22x";'],
  ])('masks a value to its real end in .%s (%#)', (extension, content) => {
    for (const newline of ['\n', '\r\n']) {
      const text = `${content}\nnext = ok\n`.replaceAll('\n', newline);
      const result = redact(extension, text);
      expect(result.classification).toBe('sensitive');
      expect(result.redactedContent).not.toMatch(/hunter/iu);
      expect(result.redactedContent.split('\n')).toHaveLength(text.split('\n').length);
      // The send would carry the masked copy, wherever it was cut out of its file.
      expect(redactForSend(text, 'plain')).not.toMatch(/hunter/iu);
    }
  });

  it.each([
    ['ts', "if (token === '\\\\' && next) {\n  a();\n}\nb('x');"],
    ['ts', "if (typeof record['token'] === 'string') {\n  a('x');\n}"],
    ['ts', "if (url.password === '' && url.username !== '') a('x');"],
    ['tsx', "if (password !== confirm) {\n  a('x');\n}"],
    ['rs', 'if token != CLIENT_SIDE {\n    a("x");\n}'],
  ])('does not take a comparison for a value in .%s (%#)', (extension, content) => {
    expect(redact(extension, content)).toMatchObject({
      classification: 'safe',
      redactedContent: content,
    });
  });

  it('masks the arguments of a path, and not the code after them', () => {
    expect(
      redact('rs', 'let c = Cookie::build("a")\n    .path("/")\n    .finish();\nnext();\n')
        .redactedContent,
    ).toMatch(/\nnext\(\);\n$/u);
    expect(
      redact('rs', 'match t {\n    Token::Tag("a") => {\n        next();\n    }\n}\n')
        .redactedContent,
    ).toContain('\n        next();\n    }\n}\n');
  });

  it('keeps the code after a typed argument whose body holds strings', () => {
    const content =
      'function login(password: string, token: Token) {\n  return call("x", 1);\n}\nlogin();\n';
    expect(redact('ts', content)).toMatchObject({
      classification: 'safe',
      redactedContent: content,
    });
  });

  it('reads one very long line in bounded time', () => {
    const started = performance.now();
    for (const part of [
      'a=/*#__PURE__*/b(c),',
      '/*',
      `password${' '.repeat(5_000)}`,
      'token=a,',
      'token: ab" ',
      'token = {\n',
      '// `password: a<\n',
    ]) {
      const text = part.repeat(Math.ceil(400_000 / part.length));
      for (const path of ['a.ts', 'a.yaml']) assessProviderDisclosure(text, path);
      textForEgressScan(text, 'model');
      redactForSend(text, 'plain');
    }
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it('keeps the fields beside a masked one', () => {
    expect(
      assessProviderDisclosure('{"password":"hunter22","user":"bob"}', 'a.json').redactedContent,
    ).toBe('{"password":"[REDACTED]","user":"bob"}');
  });
});

describe('text judged for the send once more', () => {
  it.each([
    'if token == expected:',
    'if password == stored_password {',
    'if (token == other) return;',
    'api_key == settings.api_key',
    'token := getToken()',
    'password := os.Getenv("DB")',
    'token === other',
    'login name password: string',
    'password: string;',
  ])('does not turn %s into a credential', (content) => {
    for (const kind of ['judged', 'model'] as const)
      expect(
        assessProviderEgressDisclosure(JSON.stringify(textForEgressScan(content, kind)))
          .classification,
      ).toBe('safe');
  });

  it('carries a secret the model passes on by name, but not a value', () => {
    const scan = (content: string) =>
      assessProviderEgressDisclosure(JSON.stringify(textForEgressScan(content, 'model')))
        .classification;
    for (const content of [
      'login({ password: input.password, clientSecret: config.clientSecret });',
      'const token = req.headers.token;',
      'const apiKey = process.env.API_KEY;',
      'const state = { password: "" };',
    ])
      expect(scan(content), content).toBe('safe');
    for (const content of [
      'password: hunter22',
      'password: correct.horse.battery',
      'password = "hunter22"',
      'password: input.password ?? "hunter22"',
      'password: mypassword',
      'login(password=password, token=access_token)',
    ])
      expect(scan(content), content).toBe('sensitive');
  });
});

describe('a type the model names after a label', () => {
  const stopped = (text: string, kind: 'model' | 'plain' = 'model') =>
    assessProviderEgressDisclosure(textForEgressScan(text, kind)).classification !== 'safe';

  it.each([
    'Add password: string to Login and update the serializer',
    '`password: string` を "Login" に足す',
    'password: stringを足す',
    '- **token: string** — the session of the user',
    'secret: string (at least 8 characters), then run the tests.',
    'type A = { password: string; // min 8 chars',
    'apiKey: string | undefined when the user is signed out',
    'password: number. "Login" も直す',
    'token: null when signed out',
    'password: string を login2.ts と sha256 の検査に足す',
  ])('is not a value, whatever ordinary text follows (%#)', (text) => {
    expect(stopped(text)).toBe(false);
    expect(carried(text, 'model')).toBe(text);
    // What the user wrote is read as strictly as before.
    expect(stopped(text, 'plain')).toBe(true);
  });

  it.each([
    'password: string, token: hunter22 にする',
    'Add password: string to Login. password: hunter22',
    'password: string = "hunter2"',
    "password: string | 'hunter2'",
    'password: string "hunter2" にする',
    'password: string hunter22x',
    'password: string // hunter22',
    'password: string123 to Login',
    'password: string-hunter to Login',
    'password: never gonna give',
    'password: true love waits',
    'password: strong horse',
    'password: string hunter2',
    'password: string // hunter2',
    'password: string (default hunter22x)',
    'password: string (default "hunterxx")',
    'password: string with value hunter22x',
    'password: string. The real one is hunter22x',
    'password: string → hunterxx',
    'token: undefined yet, use hunter22x instead',
  ])('still stops a value beside it (%#)', (text) => {
    expect(stopped(text)).toBe(true);
    expect(carried(text, 'model')).not.toMatch(/hunter|gonna|love|horse/u);
  });
});

describe('a send that carries text already masked', () => {
  it.each([
    'password:[REDACTED]',
    'password = [REDACTED];',
    'token:[REDACTED])',
    '"client_secret":[REDACTED]}',
    '{"password":"[REDACTED]","user":"bob"}',
    JSON.stringify({ content: '{ "password": "[REDACTED]", "user": "bob" }' }),
    'cookie:[REDACTED]',
    'postgres://[REDACTED]@db.example.com/app',
    JSON.stringify({ content: 'password:[REDACTED]\nnext', more: 'api_key=[REDACTED]' }),
    JSON.stringify(JSON.stringify({ content: 'clientSecret: [REDACTED]\r\ncookie:[REDACTED]\nx' })),
  ])('is allowed (%#)', (content) => {
    expect(assessProviderEgressDisclosure(content).classification).toBe('safe');
  });

  it.each([
    'password=[REDACTED]hunter2',
    'password=[REDACTED]"hunter2"',
    'password=[REDACTED].hunter2',
    'password=[REDACTED]\\hunter2',
    'password=[REDACTED] horse battery staple',
    'password=[REDACTED],ef34gh',
    'password:[REDACTED],q7:hunter22x',
    '{"password":[REDACTED],"v":"hunter22x"}}',
    JSON.stringify({ content: 'password=[REDACTED] horse' }),
    'cookie: [REDACTED]; session=hunter22',
    'postgres://[REDACTED]:hunter2@db.example.com/app',
    'password:[REDACTED]\npassword: hunter2',
    'password: string',
    'token: getToken()',
  ])('is still stopped for anything else (%#)', (content) => {
    expect(assessProviderEgressDisclosure(content).classification).toBe('sensitive');
  });
});

describe('the rest of a text that holds a secret', () => {
  const [A, B, C] = ['Kx7hunter22q', 'Zp4staple99w', 'qv8-mx2-lamp'];
  const FILES: readonly (readonly [string, string])[] = [
    ['app.log', `DB_HOST=db\nDB_PASSWORD=${A}\nSMTP_PASS=${B}\nSECRET_KEY=${C}\n`],
    [
      'settings.py',
      `SECRET_KEY = '${C}'\nDATABASES = {'default': {'PASSWORD': '${A}'}}\nREDIS_PASS = '${B}'\n`,
    ],
    [
      'docker-compose.yml',
      `services:\n  a:\n    environment:\n      DB_PASSWORD: ${A}\n      SMTP_PASS: ${B}\n      SECRET_KEY_BASE: ${C}\n`,
    ],
    [
      'deploy.yaml',
      `env:\n  - name: DB_PASSWORD\n    value: ${A}\n  - value: ${B}\n    name: SMTP_PASS\n---\nstringData:\n  api-token: ${C}\n`,
    ],
    ['deploy.yaml', `env:\n  - name: DB_PASSWORD\n    value: |-\n      ${A}\ntoken: ${B}\n`],
    [
      'config.ts',
      `export default {\n  db: { user: 'app', password: '${A}' },\n  mail: { user: 'm', pass: '${B}' },\n  jwtSecretKey: '${C}',\n};\n`,
    ],
    [
      'appsettings.json',
      `{\n  "Db": { "Password": "${A}" },\n  "Mail": { "Pwd": "${B}" },\n  "Jwt": { "SigningKey": "${C}" }\n}\n`,
    ],
    [
      'env.json',
      `[{"name":"DB_PASSWORD","value":"${A}"},{"value":"${B}","name":"TOKEN"}]\ntoken=${C}`,
    ],
    [
      'config.php',
      `<?php\ndefine('DB_PASSWORD', '${A}');\ndefine(\n  'SMTP_PASS',\n  '${C}'\n);\n$config['password'] = '${B}';\n$token = '${C}';\n`,
    ],
    [
      'Program.cs',
      `public string Password { get; set; } = "${A}";\nvar token = "${B}";\nSet(SmtpPass, "${C}");\n`,
    ],
    ['redis.conf', `requirepass ${A}\npassword=${B}\n`],
    ['a.test.ts', `expect(password).toBe('${A}');\nconst token = '${B}';\n`],
    ['a.sql', `CREATE USER app WITH PASSWORD '${A}';\nALTER USER x SET password = '${B}';\n`],
    ['a.ts', `const passwords = [\n  "${A}",\n  "${B}",\n];\nconst secret = "abcd";\n`],
  ];

  it.each(FILES)('masks every value beside a credential name in %s (%#)', (path, text) => {
    const result = assessProviderDisclosure(text, path);
    expect(result.classification).toBe('sensitive');
    for (const redacted of [
      result.redactedContent,
      redactForSend(text, 'plain'),
      redactForSend(text, 'model'),
    ]) {
      for (const value of [A, B, C]) expect(redacted).not.toContain(value);
      expect(redacted.split('\n')).toHaveLength(text.split('\n').length);
    }
  });

  // Letters alone, so that only the name or the place of a value can tell it.
  const [D, E] = ['staplehorse', 'maplewinter'];
  it.each([
    [
      'a.tf',
      `variable "db_password" {\n  type = string\n  default = "${D}"\n}\napi_key = "${E}"\n`,
    ],
    ['b.tf', `variable "db_password" {\n  default = <<EOT\n${D}\nEOT\n}\napi_key = "${E}"\n`],
    ['a.xml', `<name>db.password</name>\n<value>${D}</value>\n<!-- token=${E} -->\n`],
    ['a.xml', `<c>\n  <password>${D}</password>\n  <s>Password=${E};</s>\n</c>\n`],
    ['a.xml', `<password>\n  ${D}\n</password>\n<!-- token=${E} -->\n`],
    [
      'a.plist',
      `<key>CLIENT_SECRET</key>\n<string>${D}</string>\n<key>Token</key><string>${E}</string>\n<!-- password=${E} -->\n`,
    ],
    ['a.env.txt', `DB_PASSWORD=${D}\nSTRIPE_KEY=${E}\nROOT_PW=${E}\n`],
    ['a.properties', `password=${D}\nencryption.key=${E}\npepper=${E}\n`],
    [
      'a.sql',
      `INSERT INTO \`users\` (\`id\`, \`password\`, \`x\`) VALUES\n(1,'${D}',2),\n(2,'${D}',3);\nSET password='${E}';\n`,
    ],
    ['a.sql', `COPY users (id, password) FROM stdin;\n1\t${D}\n\\.\nSET password='${E}';\n`],
    ['a.csv', `id,password,role\n1,${D},x\n"a,b",${D},x\n# token=${E}\n`],
    ['a.txt', ` id | password | role\n----+------+---\n 1 | ${D} | x\n\ntoken=${E}\n`],
    ['a.md', `| token | x |\n|---|---|\n| \`${D}\` | 1 |\n\npassword: ${E}\n`],
    ['a.toml', `password = "${E}"\n[tokens]\nuser = "x"\ngithub = "${D}"\n`],
    ['b.sql', `CREATE USER 'a'@'%' IDENTIFIED BY '${D}';\nSET PASSWORD = '${E}';\n`],
  ])('finds a value by the place it has in %s (%#)', (path, text) => {
    const result = assessProviderDisclosure(text, path);
    expect(result.classification).toBe('sensitive');
    for (const redacted of [
      result.redactedContent,
      redactForSend(text, 'plain'),
      redactForSend(text, 'model'),
    ]) {
      expect(redacted).not.toContain(D);
      expect(redacted).not.toContain(E);
      expect(redacted.split('\n')).toHaveLength(text.split('\n').length);
    }
  });

  it.each([
    ['a.ts', `const password = '${A}';\ndb.auth('app', 'Zp4s:Maple42');\n`],
    ['a.ts', `const password = '${A}';\njwt.sign({ id }, 'Zp4staple99w');\n`],
    ['a.ts', `const password = '${A}';\ncreateHmac('sha256', "Maple42winter");\n`],
    ['a.sh', `API_TOKEN=${A}\nmysql -u root -pZp4staple99w x\ncurl -u admin:Maple42winter x\n`],
    ['a.yml', `password: ${A}\nurl: postgres://app:Zp4staple/Maple42winter@db/app\n`],
  ])('masks what looks like a value where no name tells it in %s (%#)', (path, text) => {
    const { redactedContent } = assessProviderDisclosure(text, path);
    for (const redacted of [redactedContent, redactForSend(text, 'plain')]) {
      expect(redacted).not.toMatch(/Zp4s|Maple42/u);
      expect(isStopped(redacted, 'plain')).toBe(false);
    }
  });

  it('ends with the table, the section or the block a name stands over', () => {
    for (const [path, head] of [
      ['a.sql', `INSERT INTO t (id, password) VALUES\n(1,'${D}');\n`],
      ['a.sql', `COPY t (id, password) FROM stdin;\n1\t${D}\n\\.\n`],
      ['a.csv', `id,password\n1,${D}\n\n`],
      ['a.toml', `[tokens]\na = "${D}"\n[site]\n`],
      ['a.tf', `variable "token" {\n  default = "${D}"\n}\n`],
    ] as const) {
      const rest = 'name = "staple, winter"\ncreate table x (a, b);\n';
      const { redactedContent } = assessProviderDisclosure(
        `password = "${E}"\n${head}${rest}`,
        path,
      );
      expect(redactedContent).not.toContain(D);
      expect(redactedContent.endsWith(rest)).toBe(true);
    }
  });

  it('keeps versions, dates, ids and algorithm names', () => {
    const kept = [
      'image: node:22.1.0-alpine',
      'at: 2026-12-01T10:00:00Z',
      'region: ap-northeast-1',
      'commit: 2b995d0c0070cdadc57688a79565367493c2561d',
      'id: 9b2e1c34-52aa-4d1e-9c1f-0a1b2c3d4e5f',
      'uses: actions/checkout@v4',
      'hash: sha256',
      'file: src/step2.ts',
      'S3_BUCKET_2: logs',
    ].join('\n');
    for (const redacted of [
      assessProviderDisclosure(`${kept}\npassword: hunter22\n`, 'a.yml').redactedContent,
      redactForSend(`${kept}\npassword: hunter22\n`, 'plain'),
    ])
      expect(redacted).toBe(`${kept}\npassword: [REDACTED]\n`);
  });

  it('leaves names, imports and lines without a credential name beside them', () => {
    const kept = [
      "import { createSession } from './session-store';",
      'const session = await openSession(user, token);',
      'type Login = { pass: string; sessionKey: string };',
      'const bypass = tokenize("ordinary text");',
      'const region = "tokyo-1";',
    ].join('\n');
    expect(
      assessProviderDisclosure(`${kept}\nconst password = "hunter22";\n`, 'a.ts').redactedContent,
    ).toBe(`${kept}\nconst password = [REDACTED];\n`);
  });

  it('never touches a text the scan lets through', () => {
    for (const [path, text] of [
      ['a.ts', "describe('session', () => {\n  auth('x', 1);\n  const smtpPass = 'abcdef';\n});\n"],
      ['a.md', 'The session token is kept for 30 days.\n'],
      ['a.php', "define('DB_PASSWORD', 'abcdef1');\n"],
      ['a.yaml', 'SMTP_PASS: abcdef1\n'],
    ] as const)
      expect(assessProviderDisclosure(text, path)).toMatchObject({
        classification: 'safe',
        redactedContent: text,
      });
  });
});

describe('a value of letters alone', () => {
  it.each([
    ['py', "'''\n[db]\npassword: hunterpass\n'''\n"],
    ['py', "def f():\n    '''Connect.\n\n    password=hunterpass\n    '''\n"],
    ['go', '/*\n * hi\npassword: hunterpass\n*/\npackage a\n'],
    ['mjs', '/* a\n * b\n   password: hunterpass\n */\n'],
    ['yaml', 'password: |-\n  correct hunterpass battery\nx: 1\n'],
    ['yaml', 'db:\n  password: >-\n\n    hunterpass\n  x: 1\n'],
    ['yaml', 'token: |2 # note\n    hunterpass\nx: 1\n'],
    ['ts', 'const c = `\npassword: |\n  hunterpass\n`;\n'],
  ])('is masked where a file holds text in .%s (%#)', (extension, content) => {
    for (const newline of ['\n', '\r\n']) {
      const result = assessProviderDisclosure(
        content.replaceAll('\n', newline),
        `src/a.${extension}`,
      );
      expect(result.classification).toBe('sensitive');
      expect(result.redactedContent).not.toContain('hunterpass');
    }
  });

  it('does not take a closed string or comment for one', () => {
    for (const [path, text] of [
      ['a.py', "x = '''one line'''\ntoken = get_token()\n"],
      ['a.go', '/*\n * hi\n */\nvar token = getToken()\n'],
    ] as const)
      expect(assessProviderDisclosure(text, path).classification).toBe('safe');
  });
});

describe('the time a hostile text takes', () => {
  it.each([
    ['comments', '// token: string is ok\n'],
    ['blank lines', 'token: a +\n\n\n\n\n\n'],
    ['open values', 'token: a +\n'],
    ['key beginnings', '-----BEGIN PRIVATE KEY-----\n'],
    ['records', '{"id":1,"password":"Ab1cdef","token":"t1xyz","n":1}\n'],
    ['one line', '{"id":1,"password":"Ab1cdef","token":"t1xyz"},'],
    ['loose names', 'session "a" pass b, '],
    ['openers', "define('DB_PASS',\n"],
    ['closed pairs', '["pass","ab1cd"],'],
    ['headers', '{"headers":[["authorization","Token ab1cdef"],["cookie","sid=ab1cdef; a=b"]]},'],
    ['joined names', 'tokentoken'],
    ['dashed names', 'pass-'],
    ['table rows', 'id,password,x\n'],
    ['column names', 'password | '],
  ])('is bounded for 1 MB of %s', (_label, part) => {
    // The first line makes the whole text one that holds a secret.
    const text = `password = "Ab1cdefg"\n${part.repeat(Math.ceil((1 << 20) / part.length))}`;
    const run = (action: () => unknown): void => {
      const started = performance.now();
      action();
      // About two seconds at most where this was written; CI is slower.
      expect(performance.now() - started).toBeLessThan(6_000);
    };
    run(() => assessProviderDisclosure(text, 'a.ts'));
    run(() => assessProviderDisclosure(text, 'a.log'));
    run(() => textForEgressScan(text, 'judged'));
    run(() => redactForSend(text, 'model'));
  });

  it.each([' ', '\t', ' \n'])(
    'is bounded for a long run of %j between a name and its value',
    (blank) => {
      const text = `{"password":"x","token":${blank.repeat(150_000)}"hunter22abc"}`;
      for (const run of [
        () => redactForSend(text, 'model'),
        () => assessStrictProviderDisclosure(text, 'a.json').redactedContent,
      ]) {
        const started = performance.now();
        expect(run()).not.toContain('hunter22');
        expect(performance.now() - started).toBeLessThan(6_000);
      }
    },
  );

  it('masks a value too long for one pattern, also where it is repeated', () => {
    const long = 'a1B2'.repeat(10_000);
    const wide = `a${'\u{1f511}'.repeat(600)}`;
    expect(maskTeamTexts([`password: "${wide}"`, `kept ${wide}`])).toEqual([
      expect.not.stringContaining('\u{1f511}'),
      'kept [REDACTED]',
    ]);
    const many = Array.from({ length: 3_000 }, (_, index) => `password: "Ab1cdefgh${index}xyz"`);
    for (const text of [`token: ${long}\nnext`, many.join('\n')]) {
      const [masked, repeated] = maskTeamTexts([
        text,
        `kept ${text.includes(long) ? long : 'Ab1cdefgh2999xyz'}\nalso`,
      ]) as [string, string];
      expect(masked).not.toMatch(/a1B2|Ab1c/u);
      expect(repeated).toBe('kept [REDACTED]\nalso');
    }
  });

  it.each([
    ['words', (index: number) => `${index} correct horse battery staple`],
    ['settings', (index: number) => `SETTING_${index}=correct horse`],
    // Too short to be looked for alone: it goes with the line beside it.
    ['short lines', (index: number) => (index % 2 === 0 ? 'zq' : `${index} correct horse battery`)],
  ])('masks every line of a long value that another field repeats (%s)', (_label, line) => {
    for (const end of ['\n', '\r\n', '\r']) {
      const value = [...Array.from({ length: 80 }, (_, index) => line(index)), 'zq'].join(end);
      expect(value.length).toBeGreaterThan(1_000);
      const report = JSON.stringify({ status: 'ok', secret: value, note: `前の文${end}${value}` });
      const masked = maskTeamTexts(report) as string;
      expect(masked).not.toMatch(/horse|zq|SETTING/u);
      expect(masked).toContain('前の文');
    }
  });

  it('looks for a value that starts with blank lines without reading each space again', () => {
    const note = `終わり。 次は${' '.repeat(300_000)}x`;
    const started = performance.now();
    for (const secret of ['\n   hunter22', '\n'.repeat(8)])
      expect(maskTeamTexts(JSON.stringify({ secret, note }))).toBe(
        JSON.stringify({ secret: '[REDACTED]', note }),
      );
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('takes what is left for values once it has read too much to tell', () => {
    const names = 'token = getToken()\n';
    expect(textForEgressScan(names, 'judged')).not.toContain(names);
    const text = 'token: a +\n'.repeat(20_000) + names;
    expect(textForEgressScan(text, 'judged')).toContain(names);
  });
});

describe('the end of the lines of a text', () => {
  const crlf = (text: string): string => text.replaceAll('\n', '\r\n');

  it('does not make a type or an empty field a value', () => {
    for (const text of [
      'type Login = {\n  password: string;\n}',
      'type Login = {\n  apiKey: process.env.API_KEY\n  token: string | null\n}',
      '入力の項目:\npassword:\n  - 必須、8文字以上\n',
    ])
      for (const form of [text, crlf(text)]) {
        expect(losesValue(form), form).toBe(false);
        expect(sendableTeamText(form)).toBe(form);
      }
    for (const text of [
      'type Login = {\n  password: string\n    + hunter22;\n}',
      'password:\n  hunter22\n',
      'password: |\n  hunter22\n',
      'password: >-\n  hunter22\n',
    ])
      for (const form of [text, crlf(text)]) {
        expect(losesValue(form), form).toBe(true);
        expect(sendableTeamText(form)).not.toContain('hunter22');
      }
  });

  it('changes nothing in what is stopped or masked', () => {
    const lines = [
      'type Login = {',
      '  password: string;',
      '  apiKey: process.env.API_KEY',
      '}',
      'const token = getToken()',
      '  .bar();',
      'password=hunter22',
      'password: |',
      '  changeme12',
      'password:',
      '  - 必須',
      '"token": "",',
      'token,expires',
      'abcdefgh,2027',
      '| name | password |',
      '|---|---|',
      '| a | hunter2 |',
      '',
      'plain words here',
      '- name: DB_PASSWORD',
      '  value: changeme',
      '[tokens]',
      'variable "db_password" {',
      '  default = "changeme"',
      'cookie: a=1; session=abcdefgh',
      '// token: string',
      '/* secret: a',
      '*/',
      'machine x login bob',
      '  password hunter22',
      '<key>TOKEN</key>',
      'DB_PASSWORD \\',
      'token = """',
      '"""',
      'token: a',
      ' && x) {',
    ];
    let state = 3;
    const next = (below: number): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) | 0;
      return ((state >>> 8) & 0xffffff) % below;
    };
    const views: ((text: string) => unknown)[] = [
      losesValue,
      sendableTeamText,
      ...(['plain', 'model', 'code', 'judged'] as const).flatMap((kind) => [
        (text: string) => isStopped(text, kind),
        (text: string) => redactForSend(text, kind),
        (text: string) => redactForSend(text, kind, undefined, false),
      ]),
      ...['a.ts', 'a.py', 'a.yaml', 'a.ini', 'a.md'].map(
        (path) => (text: string) => assessStrictProviderDisclosure(text, path).redactedContent,
      ),
    ];
    for (let run = 0; run < 800; run += 1) {
      const text = Array.from({ length: 1 + next(7) }, () => lines[next(lines.length)]).join('\n');
      views.forEach((view, index) => {
        const seen = view(crlf(text));
        expect(
          typeof seen === 'string' ? seen.replaceAll('\r\n', '\n') : seen,
          `${index}: ${JSON.stringify(text)}`,
        ).toEqual(view(text));
      });
    }
  });
});

describe('a table whose first column holds the values', () => {
  const rest = 'Tests failed: 3, see login.ts\nDone in 3 seconds\n';
  it.each([',', ';', '\t', ' | '])('ends at a blank line (%j)', (mark) => {
    for (const blank of ['\n', '  \n', '\r\n']) {
      const table = `token${mark}expires\n---${mark}---\nabcdefgh${mark}2027\nijklmnop${mark}2028\n`;
      const masked = redactForSend(`DB_PASSWORD=changeme\n${table}${blank}${rest}`, 'plain');
      expect(masked).not.toMatch(/changeme|abcdefgh|ijklmnop/u);
      expect(masked.endsWith(`${blank}${rest}`), masked).toBe(true);
    }
  });
});

describe('a document where only a random-looking text was found', () => {
  const HASH = 'Zk3vQ9xLm2Rt7Yb4Nw8Pc5Hd1Fg6Js0A';
  const rest = '\n\nThe session token is kept for 30 days. auth は期限切れを検査する。\n';
  const both = (text: string, path: string) =>
    [assessProviderDisclosure, assessStrictProviderDisclosure].map((assess) => {
      const { reasons, redactedContent } = assess(text, path);
      return { reasons, redactedContent };
    });

  it('loses that text and nothing else', () => {
    for (const found of both(`Build: ${HASH}${rest}`, 'README.md'))
      expect(found).toEqual({
        reasons: ['high-entropy-value'],
        redactedContent: `Build: [REDACTED_HIGH_ENTROPY]${rest}`,
      });
    expect(
      assessProviderDisclosure(`const id = '${HASH}';\nauth('session', user);\n`, 'a.ts')
        .redactedContent,
    ).toBe("const id = '[REDACTED_HIGH_ENTROPY]';\nauth('session', user);\n");
  });

  it('loses all of a value that starts with it beside a name, and no word after it', () => {
    for (const [line, masked] of [
      [`SMTP_PASS=${HASH}!staple`, 'SMTP_PASS=[REDACTED]'],
      [`SMTP_PASS=${HASH}!staple is the old one`, 'SMTP_PASS=[REDACTED] is the old one'],
      [`SMTP_PASS="${HASH} staple"`, 'SMTP_PASS=[REDACTED] staple"'],
      [`SMTP_PASS=x!${HASH}!staple`, 'SMTP_PASS=[REDACTED]'],
      [`{"smtpPass": "${HASH} staple", "port": 1}`, '{"smtpPass": "[REDACTED]", "port": 1}'],
    ] as const)
      expect(assessProviderDisclosure(`${line}${rest}`, 'README.md').redactedContent).toBe(
        `${masked}${rest}`,
      );
  });

  it('loses the other values as well where no one is asked, once it stands beside a name', () => {
    const more = 'SMTP_PASS=hunter22\nredis-cli -a hunter2hunter\n';
    const seen = (line: string) =>
      assessStrictProviderDisclosure(`# 設定\n${line}\n${more}Port: 80\n`, 'docs/setup.md');
    const { reasons, redactedContent } = seen(`SIGNING_KEY=${HASH}`);
    expect(reasons).toEqual(['high-entropy-value']);
    expect(redactedContent).toBe(
      '# 設定\nSIGNING_KEY=[REDACTED]\nSMTP_PASS=[REDACTED]\nredis-cli -a [REDACTED]\nPort: 80\n',
    );
    // A hash without a name shows nothing of the kind.
    expect(seen(`Build: ${HASH}`).redactedContent).toContain(more);
  });

  it('reads a long run of blanks after a name only once', () => {
    for (const blank of [' ', '\n'])
      assessProviderDisclosure(`password:${blank.repeat(300_000)}`, 'a.ts');
  });

  it('shows no part of it in a word without an end', () => {
    for (const path of ['a.md', 'a.ts'])
      expect(
        assessProviderDisclosure(`SMTP_PASS=${HASH}!staple`.repeat(200), path).redactedContent,
      ).not.toMatch(/Zk3|Js0A/u);
  });

  it('is masked as before once a value is found by its name', () => {
    const { redactedContent } = assessProviderDisclosure(
      `Build: ${HASH}\nDB_PASSWORD=hunter22\nSMTP_PASS=abcdef1\n`,
      'README.md',
    );
    expect(redactedContent).not.toMatch(/hunter22|abcdef1|Zk3/u);
  });
});
