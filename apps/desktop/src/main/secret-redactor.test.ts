import { describe, expect, it } from 'vitest';
import { createStreamingSecretRedactor, redactSecrets } from './secret-redactor';

describe('secret redactor', () => {
  it('redacts the netrc `login <name> password <value>` form', () => {
    const out = redactSecrets('machine github.com\nlogin octo\npassword hunter2-secret');
    expect(out).not.toContain('hunter2-secret');
    expect(out).toContain('login octo');
  });

  it.each([
    ['one line per field', 'machine github.com\nlogin octo\npassword hunter2-secret'],
    [
      'a value on its own line',
      'machine github.com\r\nlogin\r\nocto\r\npassword\r\nhunter2-secret',
    ],
    ['a trailing newline', 'login octo\npassword hunter2-secret\nmachine example.com\n'],
  ])('redacts a streamed netrc entry however it is split (%s)', (_shape, input) => {
    for (let size = 1; size <= input.length; size += 1) {
      const redactor = createStreamingSecretRedactor();
      let out = '';
      for (let at = 0; at < input.length; at += size)
        out += redactor.write(input.slice(at, at + size));
      out += redactor.end();
      expect(out).toBe(redactSecrets(input));
      expect(out).not.toContain('hunter2');
    }
  });

  it('does not split a quoted value that looks like an open netrc entry', () => {
    const input = 'password="login octo"\n';
    for (let size = 1; size <= input.length; size += 1) {
      const redactor = createStreamingSecretRedactor();
      let out = '';
      for (let at = 0; at < input.length; at += size)
        out += redactor.write(input.slice(at, at + size));
      out += redactor.end();
      expect(out).toBe(redactSecrets(input));
      expect(out).not.toContain('login octo');
    }
  });

  it('does not split a label from its value on the line that looks like an open netrc entry', () => {
    const input = 'password:\nlogin octo\n';
    const redactor = createStreamingSecretRedactor();
    expect(redactor.write(input) + redactor.end()).toBe(redactSecrets(input));
    expect(redactSecrets(input)).toContain('[REDACTED]');
  });

  it('redacts a netrc password on a long line that is cut before its newline', () => {
    const pad = (length: number) => ' '.repeat(length);
    for (let shift = 0; shift < 40; shift += 1) {
      for (const chunks of [
        ['login octo\n', `password hunter2${pad(4_070 + shift)}`],
        [`login octo password hunter2${pad(4_070 + shift)}`],
        [`login octo password${pad(4_070 + shift)}`, 'hunter2\n'],
        [`login octo${pad(4_070 + shift)}`, `password${pad(9_000)}`, 'hunter2\n'],
        ['login octo\n', `password hun`, `ter2${pad(4_070 + shift)}`],
      ]) {
        const redactor = createStreamingSecretRedactor();
        const out = chunks.map((chunk) => redactor.write(chunk)).join('') + redactor.end();
        expect(out).toBe(redactSecrets(chunks.join('')));
        expect(out).not.toMatch(/hun|ter2/);
      }
    }
  });

  it('does not delay streamed lines that may be an open netrc entry', () => {
    const redactor = createStreamingSecretRedactor();
    expect(redactor.write('login octo\n')).toBe('login octo\n');
    expect(redactor.write('done\n')).toBe('done\n');
    expect(redactor.write('password reset\n')).toBe('password reset\n');
  });

  it('redacts common credential forms before persistence', () => {
    expect(redactSecrets('password=hunter2 Bearer abcdefghijklmnop sk_abcdefghijklmnop')).toBe(
      'password=[REDACTED] Bearer [REDACTED] [REDACTED_TOKEN]',
    );
  });

  it('redacts an entire quoted credential value that contains spaces', () => {
    expect(redactSecrets('password="correct horse battery staple" next=ok')).toBe(
      'password=[REDACTED] next=ok',
    );
  });

  it('redacts a credential split across stream chunks', () => {
    const redactor = createStreamingSecretRedactor();
    const output =
      redactor.write('safe token=abcd') + redactor.write('efghijkl tail') + redactor.end();

    expect(output).toBe('safe token=[REDACTED] tail');
  });

  it('never emits an oversized private key before its terminator', () => {
    const redactor = createStreamingSecretRedactor();
    const first = redactor.write(`safe-----BEGIN PRIVATE KEY-----${'A'.repeat(10_000)}`);
    const second = redactor.write('-----END PRIVATE KEY-----tail') + redactor.end();

    expect(first).toBe('safe');
    expect(second).toBe('[REDACTED_PRIVATE_KEY]tail');
    expect(first + second).not.toContain('AAAA');
  });

  // Realistic adversarial corpus (Phase 7 hardening, IMPLEMENTATION_PLAN §10.4): each fixture is
  // shaped like a real credential family that could land in Command output, Runtime stderr, or a
  // future support bundle. The assertion is deliberately "the raw secret text never survives" —
  // exact redaction labels are a bonus, not the contract.
  it.each([
    ['AWS access key ID', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    [
      'AWS secret access key',
      'aws_secret_access_key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'wJalrXUtnFEMI',
    ],
    [
      'bare AWS access key ID with no label',
      'saw this in the log: AKIAIOSFODNN7EXAMPLE and moved on',
      'AKIAIOSFODNN7EXAMPLE',
    ],
    [
      'GitHub classic PAT',
      'export GH_TOKEN=ghp_16C7e42F292c6912E7710c838347Ae178B4a',
      'ghp_16C7e42F292c6912E7710c838347Ae178B4a',
    ],
    [
      'GitHub fine-grained PAT',
      'token=github_pat_11AAAAAAA0aaaaaaaaaaaa_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'github_pat_11AAAAAAA0aaaaaaaaaaaa',
    ],
    [
      'Anthropic API key',
      'ANTHROPIC_API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789ABCDEFGH',
      'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz',
    ],
    [
      'OpenAI-style project key',
      'OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    ],
    [
      'JWT with no surrounding label',
      'Set-Cookie: session=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U; Path=/',
      'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ],
    [
      '.env style multi-secret block',
      'DB_PASSWORD=hunter2\nAPI_KEY=abcdefghijklmnop\nSECRET=topsecretvalue',
      'hunter2',
    ],
  ])('redacts a realistic %s from output', (_name, input, secretFragment) => {
    const output = redactSecrets(input);
    expect(output).not.toContain(secretFragment);
  });

  it('redacts an EC and an OpenSSH private key block, not only PKCS#8 RSA', () => {
    const ec = redactSecrets(
      '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIP...redacted-body...\n-----END EC PRIVATE KEY-----',
    );
    const openssh = redactSecrets(
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk...\n-----END OPENSSH PRIVATE KEY-----',
    );
    expect(ec).toBe('[REDACTED_PRIVATE_KEY]');
    expect(openssh).toBe('[REDACTED_PRIVATE_KEY]');
  });

  it.each(['ENCRYPTED PRIVATE KEY', 'DSA PRIVATE KEY', 'PGP PRIVATE KEY BLOCK'])(
    'redacts an armored %s whole and in a stream',
    (kind) => {
      const block = `-----BEGIN ${kind}-----\nMIIFHzBJBgkqhkiG9w0BBQ0wPDAb\n-----END ${kind}-----`;
      expect(redactSecrets(`before\n${block}\nafter`)).toBe(
        'before\n[REDACTED_PRIVATE_KEY]\nafter',
      );
      const redactor = createStreamingSecretRedactor();
      const first = redactor.write(`safe\n-----BEGIN ${kind}-----${'A'.repeat(10_000)}`);
      const second = redactor.write(`-----END ${kind}-----tail`) + redactor.end();
      expect(first + second).not.toContain('AAAA');
      expect(second).toContain('[REDACTED_PRIVATE_KEY]');
      // A header with no end is withheld whole when the stream ends.
      const open = createStreamingSecretRedactor();
      expect(open.write(`-----BEGIN ${kind}-----\nMIIFHzBJ`) + open.end()).toBe(
        '[REDACTED_PRIVATE_KEY]',
      );
    },
  );

  it.each(['PUBLIC KEY', 'CERTIFICATE', 'PGP PUBLIC KEY BLOCK'])(
    'leaves an armored %s alone',
    (kind) => {
      const block = `-----BEGIN ${kind}-----\nMIIBIjANBgkqhkiG9w0B\n-----END ${kind}-----`;
      expect(redactSecrets(block)).toBe(block);
    },
  );

  it('does not touch ordinary prose that merely mentions credential-shaped words', () => {
    const prose = 'The token bucket algorithm limits requests; see the keyboard shortcut docs.';
    expect(redactSecrets(prose)).toBe(prose);
  });

  const stream = (chunks: string[]) => {
    const redactor = createStreamingSecretRedactor();
    return chunks.map((chunk) => redactor.write(chunk)).join('') + redactor.end();
  };
  const bytes = (input: string) => stream([...input]);
  const JWT = `eyJ${'h'.repeat(20)}.${'p'.repeat(30)}.${'s'.repeat(30)}`;
  const KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIEsynthetic\n-----END RSA PRIVATE KEY-----';

  it('redacts a private key whose last newline is missing or comes later', () => {
    for (const input of [KEY, `before\n${KEY}`, `${KEY}\n${KEY}`, `${KEY} tail`]) {
      const whole = redactSecrets(input);
      expect(stream([input])).toBe(whole);
      expect(stream([input, '\n'])).toBe(`${whole}\n`);
      for (let at = 1; at < input.length; at += 1)
        expect(stream([input.slice(0, at), input.slice(at)])).toBe(whole);
    }
  });

  it('withholds an open key after a closed one, and keeps the text before it', () => {
    expect(stream([`${KEY}\nsafe -----BEGIN PRIVATE KEY-----\nMIIEsynthetic`])).toBe(
      '[REDACTED_PRIVATE_KEY]\nsafe [REDACTED_PRIVATE_KEY]',
    );
  });

  it('hides a quoted value that is closed only inside an open key', () => {
    const input = `token='correct horse\n-----BEGIN PRIVATE KEY-----\nMIIE'\n`;
    expect(stream([input])).toBe('token=[REDACTED_PRIVATE_KEY]');
    expect(bytes(input)).toBe('token=[REDACTED_PRIVATE_KEY]');
  });

  it.each([
    ['a provider token', 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
    ['a bearer token', 'Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
    ['a JWT', JWT],
    ['a label', 'password=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
    ['a quoted value', 'password="ABCDEFGH IJKLMNOPQRS TUVWXYZ 0123456789"'],
    ['a URL', 'https://ABCDEFGHIJKLMNOP:QRSTUVWXYZ0123456789@host/x'],
    ['a netrc entry', 'login octo password ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
    ['a private key', KEY.replaceAll('\n', ' ')],
  ])('redacts %s at the cut of a line without a newline', (_name, secret) => {
    for (let length = 4_096 - secret.length - 2; length <= 4_098; length += 1) {
      for (const pad of ['A'.repeat(length), 'ab '.repeat(length / 3)]) {
        const input = `${pad}\t${secret} tail${',B'.repeat(2_100)}\n`;
        const at = pad.length + 1 + Math.floor(secret.length / 2);
        const whole = redactSecrets(input);
        expect(stream([input.slice(0, at), input.slice(at)])).toBe(whole);
        if (length % 16 === 0) expect(bytes(input)).toBe(whole);
      }
    }
  });

  it.each([
    ['a provider token', 'sk-', '', '[REDACTED_TOKEN]'],
    ['a bearer token', 'Bearer ', '', 'Bearer [REDACTED]'],
    ['a JWT', 'eyJhhhhhhhhh.pppppppp.', '', '[REDACTED_JWT]'],
    ['a label', 'password=', '', 'password=[REDACTED]'],
    ['a quoted value', 'password="a \\" b\n', '\\\\"', 'password=[REDACTED]'],
    ['a netrc entry', 'login octo password ', '', 'login octo password [REDACTED]'],
  ])('drops all of %s longer than the carry', (_name, start, end, shown) => {
    const input = `safe ${start}${'S'.repeat(20_000)}${end} tail\n`;
    for (const size of [1, 1_000, 30_000]) {
      const chunks = input.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? [];
      expect(stream(chunks)).toBe(`safe ${shown} tail\n`);
    }
    expect(stream([`safe ${start}${'S'.repeat(20_000)}`])).toBe(`safe ${shown}`);
  });

  it.each([
    ['a label', 'password:\n', 'hunter2-secret', '\nnext\n'],
    ['a label before its separator', 'password\n', '= hunter2-secret', '\nnext\n'],
    ['a bearer token', 'token: Bearer\n', 'hunter2-secret-value', '\nnext\n'],
    ['a quoted value', 'password="correct\n', 'hunter2 staple', '"\nnext\n'],
  ])('redacts a value that is on the line after %s', (_name, label, value, rest) => {
    const input = label + value + rest;
    expect(redactSecrets(input)).not.toContain('hunter2');
    for (const out of [bytes(input), stream([label, value + rest])]) {
      expect(out).not.toMatch(/hunter2|staple/);
      expect(out).toMatch(/\nnext\n$/);
    }
  });

  it('withholds a private key right after a dropped token', () => {
    for (const start of ['sk-', 'Bearer ', 'password=', 'login octo password ']) {
      const input = `${start}${'S'.repeat(9_000)}${KEY}\n`;
      expect(bytes(input)).not.toMatch(/SSS|synthetic/);
      expect(stream([input])).not.toMatch(/SSS|synthetic/);
    }
  });

  it('keeps a netrc entry open when its name looks like the start of another', () => {
    const input = 'login login login\nocto password hunter2\n';
    expect(bytes(input)).toBe(redactSecrets(input));
    expect(bytes(input)).not.toContain('hunter2');
  });

  it('does not delay a line that ends with a label', () => {
    const redactor = createStreamingSecretRedactor();
    expect(redactor.write('Enter password:\n')).toBe('Enter password:\n');
    expect(redactor.write('sk-')).toBe('');
    expect(redactor.write('ABCDEFGHIJKLMNOP\n')).toBe('[REDACTED]\n');
  });

  it.each([1, 100, 65_536])('keeps the output after a quote that never closes (%i)', (size) => {
    const log = Array.from({ length: 900 }, (_, line) => `[${line}] built module ok\n`).join('');
    const split = (input: string) => input.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? [];
    for (const quote of ['"', "'"])
      expect(stream(split(`bad token: ${quote}hunter2\n${log}`))).toBe(
        `bad token: [REDACTED]\n${log}`,
      );
    // Wrapped text without words is still the value, and so is an encrypted key with its headers.
    const wrapped = `${'S'.repeat(76)}\n`.repeat(200);
    expect(stream(split(`token="${wrapped}" tail\n`))).toBe('token=[REDACTED] tail\n');
    const key = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n${wrapped}-----END RSA PRIVATE KEY-----`;
    expect(stream(split(`token="${key}" tail\n`))).not.toContain('SSS');
    expect(stream(split(`token="${key}" tail\n`))).toMatch(/ tail\n$/);
  });

  it('keeps long base64 of JSON, such as an inline source map', () => {
    const map = JSON.stringify({ version: 3, mappings: 'AAAA,CAAC;EACE'.repeat(2_000) });
    const input = `x\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}\nafter\n`;
    for (const size of [1, 100, 4_096, 65_536])
      expect(stream(input.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? [])).toBe(input);
  });

  it('never shows a secret that the whole text would hide, however it is split', () => {
    let state = 0x9e3779b9;
    const random = (below: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % below;
    };
    // Each secret is a run of one marker, so any part of it that survives is seen.
    const S = () => 'Zq7'.repeat(6 + random(random(8) === 0 ? 2_000 : 12));
    const parts = [
      () => `sk-${S()}`,
      () => `Bearer${random(2) ? ' ' : '\n'}${S()}`,
      () => `eyJ${S().slice(0, 3_000)}.${S()}.${S()}`,
      () => `password${random(2) ? '=' : ' :\n'}${S()}`,
      () => `token='${S()} ${S()}\n${S()}'`,
      () => `login octo${random(2) ? ' ' : '\n'}password ${S()}`,
      () => `https://user:${S().slice(0, 200)}@host/`,
      () => `-----BEGIN EC PRIVATE KEY-----\n${S()}\n${S()}\n-----END EC PRIVATE KEY-----`,
      () => 'A'.repeat(random(5_000)),
      () => 'word, '.repeat(random(900)),
      () => 'plain text',
    ];
    const gaps = [' ', '\n', '\r\n', ', ', '\t'];
    for (let round = 0; round < 400; round += 1) {
      let input = '';
      for (let count = 1 + random(6); count > 0; count -= 1)
        input += parts[random(parts.length)]!() + gaps[random(gaps.length)]!;
      if (random(2) === 0) input = input.trimEnd();
      if (redactSecrets(input).includes('Zq7')) continue;
      const chunks: string[] = [];
      const size = [8, 300, 6_000][random(3)]!;
      for (let at = 0; at < input.length;) {
        const next = at + 1 + random(size);
        chunks.push(input.slice(at, next));
        at = next;
      }
      expect(stream(chunks)).not.toMatch(/Zq7|7Zq|q7Z/);
    }
  });

  it.each([
    ['one long line', 'A'.repeat(64)],
    ['key headers alone', '-----BEGIN PRIVATE KEY-----'],
    ['key headers on lines', '-----BEGIN PRIVATE KEY-----\n'],
    ['open quotes', 'password="a\npassword=\'b\n'],
    ['labels', 'password='],
    ['words', 'login a '],
    ['backslashes in an open quote', '\\', 'password="'],
  ])('stays linear on megabytes of %s', (_name, unit, open = '') => {
    const chunk = unit.repeat(Math.ceil(65_536 / unit.length));
    const start = performance.now();
    stream([open, ...Array.from({ length: 48 }, () => chunk)]);
    stream([open + chunk.repeat(48)]);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
