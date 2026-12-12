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
});
