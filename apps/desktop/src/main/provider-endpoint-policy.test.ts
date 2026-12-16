import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  ProviderBaseUrlInputError,
  ProviderEndpointPolicy,
  ProviderEndpointConsentChallenges,
  ProviderEndpointConsentExpiredError,
  fetchWithProviderEndpointPolicy,
  isLoopbackAddress,
  isPublicAddress,
  type ProviderEndpointAddress,
} from './provider-endpoint-policy';

function policy(records: Record<string, readonly ProviderEndpointAddress[]>) {
  return new ProviderEndpointPolicy(async (hostname) => records[hostname] ?? []);
}

describe('Provider base URL input classification', () => {
  it.each([
    ['not-a-url', 'Invalid URL'],
    ['http://localhost/v1?fixture=yes', 'Provider base URL must not include query or fragment'],
    ['http://localhost/v1#fixture', 'Provider base URL must not include query or fragment'],
    ['https://fixture@example.invalid/v1', 'Provider endpoint must not include credentials'],
    ['file:///fixture', 'Provider endpoint protocol is unsupported'],
    ['http://example.invalid/v1', 'Custom Provider base URL must use HTTPS or loopback/LAN HTTP'],
  ])('classifies a static input rejection before lookup: %s', async (input, message) => {
    const lookup = vi.fn(async () => []);
    const endpointPolicy = new ProviderEndpointPolicy(lookup);
    const outcome = endpointPolicy.prepareBaseUrl(input);

    await expect(outcome).rejects.toBeInstanceOf(ProviderBaseUrlInputError);
    await expect(outcome).rejects.toMatchObject({ name: 'Error', message });
    await expect(outcome).rejects.not.toHaveProperty('input');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('accepts a canonical loopback base URL and keeps other errors in their original types', async () => {
    const lookupFailure = new Error('Synthetic resolver failure');
    const endpointPolicy = new ProviderEndpointPolicy(async (hostname) => {
      if (hostname === 'fail.local') throw lookupFailure;
      return [{ address: '127.0.0.1', family: 4 }];
    });

    await expect(
      endpointPolicy.prepareBaseUrl('http://LOCALHOST:49199/v1/'),
    ).resolves.toMatchObject({
      canonicalUrl: 'http://localhost:49199/v1',
    });
    await expect(endpointPolicy.prepareBaseUrl('http://fail.local/v1')).rejects.toBe(lookupFailure);
    const forbidden = endpointPolicy.prepareBaseUrl('http://fixture.local/v1');
    await expect(forbidden).rejects.toThrow('forbidden network address');
    await expect(forbidden).rejects.not.toBeInstanceOf(ProviderBaseUrlInputError);
    await expect(endpointPolicy.prepareRequestUrl('not-a-url')).rejects.toBeInstanceOf(TypeError);
    const request = endpointPolicy.prepareRequestUrl('file:///fixture');
    await expect(request).rejects.toThrow('protocol is unsupported');
    await expect(request).rejects.not.toBeInstanceOf(ProviderBaseUrlInputError);
  });
});

describe('ProviderEndpointPolicy', () => {
  it.each([
    'https://user@example.com/v1',
    'https://example.com/v1?target=http://127.0.0.1',
    'https://example.com/v1#fragment',
  ])('rejects authority or URL components that can change base URL meaning: %s', async (input) => {
    await expect(policy({}).prepareBaseUrl(input)).rejects.toThrow();
  });

  it.each([
    'http://192.168.1.10:11434/v1',
    'http://10.0.0.5/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.255/v1',
    'http://[fd00::1]:11434/v1',
    'https://[fc00::1]/v1',
    'https://192.168.1.10/v1',
    'http://ollama.local:11434/v1',
    'http://OLLAMA.HOME.ARPA.:11434/v1',
  ])('accepts LAN endpoints as trusted remote: %s', async (input) => {
    const endpointPolicy = policy({
      'ollama.local': [{ address: '192.168.1.10', family: 4 }],
      'ollama.home.arpa': [{ address: 'fd00::1', family: 6 }],
    });
    const prepared = await endpointPolicy.prepareBaseUrl(input);
    expect(prepared).toMatchObject({ trust: 'trusted-remote', network: 'lan' });
    expect(endpointPolicy.trustForBaseUrl(input)).toBe('trusted-remote');
    expect(endpointPolicy.digestForBaseUrl(input)).toBe(prepared.digest);
    expect(prepared.digest).toBe(
      createHash('sha256')
        .update(
          JSON.stringify([
            'provider-endpoint-v1',
            endpointPolicy.canonicalizeBaseUrl(input),
            'trusted-remote',
            'lan',
          ]),
        )
        .digest('hex'),
    );
  });

  it.each([
    ['127.0.0.1', 4],
    ['169.254.1.1', 4],
    ['100.64.0.1', 4],
    ['8.8.8.8', 4],
    ['::1', 6],
    ['fe80::1', 6],
    ['2001:4860:4860::8888', 6],
    ['::ffff:127.0.0.1', 6],
    ['::ffff:169.254.1.1', 6],
    ['::ffff:100.64.0.1', 6],
    ['::ffff:8.8.8.8', 6],
  ] as const)('rejects a LAN hostname resolving to %s', async (address, family) => {
    await expect(
      policy({
        'ollama.local': [{ address, family }],
      }).prepareBaseUrl('http://ollama.local'),
    ).rejects.toThrow('forbidden network address');
  });

  it('requires every LAN DNS answer to be private and validates answer families', async () => {
    await expect(
      policy({
        'ollama.local': [
          { address: '192.168.1.10', family: 4 },
          { address: '8.8.8.8', family: 4 },
        ],
      }).prepareBaseUrl('https://ollama.local'),
    ).rejects.toThrow('forbidden network address');
    await expect(
      policy({ 'ollama.local': [{ address: '192.168.1.10', family: 6 }] }).prepareBaseUrl(
        'https://ollama.local',
      ),
    ).rejects.toThrow('invalid DNS answer');
    await expect(
      policy({
        'ollama.local': [
          { address: '::ffff:192.168.1.10', family: 6 },
          { address: 'fc00::1', family: 6 },
        ],
      }).prepareBaseUrl('http://ollama.local'),
    ).resolves.toMatchObject({ network: 'lan' });
  });

  it('drops link-local and global IPv6 answers of a LAN name and pins the private ones', async () => {
    const prepared = await policy({
      'foo.local': [
        { address: '192.168.1.10', family: 4 },
        { address: 'fe80::1', family: 6 },
        { address: '2001:4860:4860::8888', family: 6 },
      ],
    }).prepareRequestUrl('http://foo.local:11434/v1/models');
    expect(prepared.addresses).toEqual([{ address: '192.168.1.10', family: 4 }]);
    await expect(
      policy({
        'foo.local': [
          { address: 'fe80::1', family: 6 },
          { address: '2001:4860:4860::8888', family: 6 },
        ],
      }).prepareBaseUrl('http://foo.local'),
    ).rejects.toThrow('forbidden network address');
  });

  it.each([
    'http://example.com/v1',
    'http://169.254.169.254/',
    'http://100.64.0.1/',
    'http://172.32.0.1/',
    'http://[fe80::1]/',
    'http://[::ffff:192.168.1.10]/',
    'http://notlocal/',
    'http://ollama.local.example.com/',
  ])('rejects HTTP endpoints outside loopback and LAN: %s', async (input) => {
    await expect(policy({}).prepareBaseUrl(input)).rejects.toThrow(
      'must use HTTPS or loopback/LAN HTTP',
    );
  });

  it('rejects a public hostname resolving to LAN', async () => {
    await expect(
      policy({ 'example.com': [{ address: '192.168.1.10', family: 4 }] }).prepareBaseUrl(
        'https://example.com',
      ),
    ).rejects.toThrow('forbidden network address');
  });

  it.each([
    [
      'http://localhost:11434/v1',
      'loopback',
      '37bd078cbdac0ec5e949fbb0ce05be5609cd403c119e051d9adf786f57f17871',
    ],
    [
      'https://example.com/v1',
      'public',
      'bc7a45ab2f774bf357cc5654eb6bc4ea0333ff3eb4605e3bc09bce5fc645d7bb',
    ],
  ])('preserves the existing digest for %s', async (input, network, digest) => {
    const endpointPolicy = policy({
      localhost: [{ address: '127.0.0.1', family: 4 }],
      'example.com': [{ address: '8.8.8.8', family: 4 }],
    });
    expect(await endpointPolicy.prepareBaseUrl(input)).toMatchObject({ network, digest });
    expect(endpointPolicy.digestForBaseUrl(input)).toBe(digest);
  });

  it.each([
    ['https://example.com/v1', 'http://192.168.1.10/v1'],
    ['http://192.168.1.10/v1', 'https://example.com/v1'],
  ])('rejects redirects across public/LAN boundaries: %s -> %s', async (input, location) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    await expect(
      fetchWithProviderEndpointPolicy(
        policy({ 'example.com': [{ address: '8.8.8.8', family: 4 }] }),
        input,
        {},
        transport,
      ),
    ).rejects.toThrow('network boundary');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes scheme, punycode host, effective port, path, and trailing slash', async () => {
    const prepared = await policy({
      'xn--r8jz45g.xn--zckzah': [{ address: '8.8.8.8', family: 4 }],
    }).prepareBaseUrl('HTTPS://例え.テスト:443/a/../v1/');

    expect(prepared).toMatchObject({
      canonicalUrl: 'https://xn--r8jz45g.xn--zckzah/v1',
      origin: 'https://xn--r8jz45g.xn--zckzah',
      trust: 'trusted-remote',
    });
    expect(prepared.digest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it.each([
    ['private IPv4', [{ address: '10.0.0.8', family: 4 }] as const],
    [
      'mixed public/private DNS',
      [
        { address: '8.8.8.8', family: 4 },
        { address: '192.168.1.2', family: 4 },
      ] as const,
    ],
    ['link-local IPv6', [{ address: 'fe80::1', family: 6 }] as const],
    ['IPv4-mapped loopback', [{ address: '::ffff:127.0.0.1', family: 6 }] as const],
    ['multicast', [{ address: '224.0.0.1', family: 4 }] as const],
    ['unspecified', [{ address: '0.0.0.0', family: 4 }] as const],
  ])('rejects remote endpoints with %s answers', async (_label, answers) => {
    await expect(
      policy({ 'provider.test': answers }).prepareBaseUrl('https://provider.test/v1'),
    ).rejects.toThrow('forbidden network address');
  });

  it('allows a public HTTPS endpoint and exact loopback HTTP endpoints', async () => {
    await expect(
      policy({ 'provider.test': [{ address: '8.8.4.4', family: 4 }] }).prepareBaseUrl(
        'https://provider.test/v1',
      ),
    ).resolves.toMatchObject({ trust: 'trusted-remote' });
    await expect(
      policy({ localhost: [{ address: '::1', family: 6 }] }).prepareBaseUrl(
        'http://localhost:11434/v1',
      ),
    ).resolves.toMatchObject({
      canonicalUrl: 'http://localhost:11434/v1',
      trust: 'trusted-local',
    });
    await expect(policy({}).prepareBaseUrl('http://[::1]:8080/v1')).resolves.toMatchObject({
      trust: 'trusted-local',
    });
  });

  it('rejects remote HTTP even when DNS is public', async () => {
    await expect(
      policy({ 'provider.test': [{ address: '8.8.8.8', family: 4 }] }).prepareBaseUrl(
        'http://provider.test/v1',
      ),
    ).rejects.toThrow('must use HTTPS');
  });

  it('revalidates redirects and refuses a public-to-private DNS hop before transport', async () => {
    const endpointPolicy = policy({
      'public.test': [{ address: '8.8.8.8', family: 4 }],
      'private.test': [{ address: '10.0.0.5', family: 4 }],
    });
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://private.test/admin' } }),
      );

    await expect(
      fetchWithProviderEndpointPolicy(endpointPolicy, 'https://public.test/v1', {}, transport),
    ).rejects.toThrow('forbidden network address');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('does not carry authentication headers across a public cross-origin redirect', async () => {
    const endpointPolicy = policy({
      'one.test': [{ address: '8.8.8.8', family: 4 }],
      'two.test': [{ address: '1.1.1.1', family: 4 }],
    });
    const observed: Headers[] = [];
    const transport = vi.fn(async (_endpoint, init: RequestInit) => {
      observed.push(new Headers(init.headers));
      return observed.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://two.test/models' } })
        : new Response('ok', { status: 200 });
    });

    await expect(
      fetchWithProviderEndpointPolicy(
        endpointPolicy,
        'https://one.test/v1',
        {
          headers: {
            authorization: 'Bearer secret',
            'x-safe': 'custom credential',
            'x-api-key': 'anthropic-secret',
            'x-goog-api-key': 'gemini-secret',
            'openai-project': 'private-project',
            'openai-organization': 'private-organization',
            accept: 'application/json',
          },
        },
        transport,
      ),
    ).resolves.toMatchObject({ status: 200 });
    expect(observed[0]!.get('authorization')).toBe('Bearer secret');
    expect(observed[1]!.get('authorization')).toBeNull();
    for (const name of [
      'x-safe',
      'x-api-key',
      'x-goog-api-key',
      'openai-project',
      'openai-organization',
    ])
      expect(observed[1]!.get(name)).toBeNull();
    expect(observed[1]!.get('accept')).toBe('application/json');
  });

  it('pins one validated DNS answer set for the transport call', async () => {
    const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }] as const);
    const endpointPolicy = new ProviderEndpointPolicy(lookup);
    const transport = vi.fn(async (prepared) => {
      expect(prepared.addresses).toEqual([{ address: '8.8.8.8', family: 4 }]);
      return new Response('ok');
    });

    await fetchWithProviderEndpointPolicy(
      endpointPolicy,
      'https://provider.test/v1',
      {},
      transport,
    );
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('uses the pinned dispatcher for normal consent-eligible loopback communication', async () => {
    const server = createServer((request, response) => {
      expect(request.headers.host).toMatch(/^localhost:/u);
      expect(request.url).toBe('/v1/models');
      response.end('pinned-ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Test server has no port');
    try {
      const response = await fetchWithProviderEndpointPolicy(
        policy({ localhost: [{ address: '127.0.0.1', family: 4 }] }),
        `http://localhost:${address.port}/v1/models`,
      );
      await expect(response.text()).resolves.toBe('pinned-ok');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('classifies loopback, mapped, private, and global addresses explicitly', () => {
    expect(isLoopbackAddress('127.0.0.9')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isPublicAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicAddress('fc00::1')).toBe(false);
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true);
    expect(isPublicAddress('198.200.1.1')).toBe(true);
    expect(isPublicAddress('198.51.100.1')).toBe(false);
  });

  it('binds a short-lived one-use consent challenge to the exact endpoint digest', async () => {
    let now = Date.parse('2026-08-13T00:00:00.000Z');
    let sequence = 0;
    const challenges = new ProviderEndpointConsentChallenges(
      policy({ localhost: [{ address: '127.0.0.1', family: 4 }] }),
      () => now,
      () => `challenge-${++sequence}`,
    );
    const prepared = await challenges.prepare('http://localhost:11434/v1');

    expect(prepared).toMatchObject({
      challenge: 'challenge-1',
      endpoint: { canonicalUrl: 'http://localhost:11434/v1', trust: 'trusted-local' },
      expiresAt: '2026-08-13T00:02:00.000Z',
    });
    expect(() => challenges.confirm(prepared.challenge, '0'.repeat(64))).toThrow(
      'digest does not match',
    );
    expect(() => challenges.confirm(prepared.challenge, prepared.endpoint.digest)).toThrow(
      'missing or expired',
    );

    const expired = await challenges.prepare('http://localhost:11434/v1');
    now += 120_001;
    expect(() => challenges.confirm(expired.challenge, expired.endpoint.digest)).toThrow(
      'missing or expired',
    );
  });
});

describe('ProviderEndpointConsentChallenges for new connections', () => {
  const baseUrl = 'http://localhost:11434/v1';

  function setup() {
    let now = 0;
    const lookup = vi.fn(async () => [{ address: '127.0.0.1', family: 4 as const }]);
    const challenges = new ProviderEndpointConsentChallenges(
      new ProviderEndpointPolicy(lookup),
      () => now,
    );
    return { challenges, lookup, advance: (milliseconds: number) => (now += milliseconds) };
  }

  it('accepts the exact issuance once at the 120-second boundary', async () => {
    const { challenges, advance } = setup();
    const issued = await challenges.prepare(baseUrl);
    expect(Object.isFrozen(issued)).toBe(true);
    advance(120_000);

    expect(challenges.confirmForAdd(issued, issued.endpoint.digest)).toBe(issued.endpoint);
    advance(1);
    expect(() => challenges.confirmForAdd(issued, issued.endpoint.digest)).toThrow(
      'missing or expired',
    );
  });

  it.each([120_001, 121_000])('identifies expiry at %i ms only once', async (elapsed) => {
    const { challenges, advance } = setup();
    const issued = await challenges.prepare(baseUrl);
    advance(elapsed);
    const confirm = () => challenges.confirmForAdd(issued, issued.endpoint.digest);

    expect(confirm).toThrow(ProviderEndpointConsentExpiredError);
    expect(confirm).toThrow('missing or expired');
  });

  it('identifies expiry after pruning and confirms a fresh validation exactly once', async () => {
    const { challenges, lookup, advance } = setup();
    const expired = await challenges.prepare(baseUrl);
    advance(121_000);
    const fresh = await challenges.prepare(baseUrl);
    expect(lookup).toHaveBeenCalledTimes(2);

    expect(() => challenges.confirmForAdd({ ...expired }, expired.endpoint.digest)).toThrow(
      'missing or expired',
    );
    const confirmExpired = () => challenges.confirmForAdd(expired, expired.endpoint.digest);
    expect(confirmExpired).toThrow(ProviderEndpointConsentExpiredError);
    expect(confirmExpired).toThrow('missing or expired');
    const confirmFresh = () => challenges.confirmForAdd(fresh, fresh.endpoint.digest);
    expect(confirmFresh()).toBe(fresh.endpoint);
    expect(confirmFresh).toThrow('missing or expired');
  });

  it.each([false, true])('forgets a canceled issuance (pruned: %s)', async (pruned) => {
    const { challenges, advance } = setup();
    const issued = await challenges.prepare(baseUrl);
    advance(121_000);
    if (pruned) await challenges.prepare(baseUrl);
    challenges.cancelForAdd(issued);

    expect(() => challenges.confirmForAdd(issued, issued.endpoint.digest)).toThrow(
      'missing or expired',
    );
  });

  it('consumes the issuance on digest mismatch and ignores different references', async () => {
    const { challenges } = setup();
    const issued = await challenges.prepare(baseUrl);
    const copy = { ...issued };
    challenges.cancelForAdd(copy);
    expect(() => challenges.confirmForAdd(copy, issued.endpoint.digest)).toThrow(
      'missing or expired',
    );
    expect(() => challenges.confirmForAdd(issued, '0'.repeat(64))).toThrow(
      'digest does not match',
    );
    expect(() => challenges.confirmForAdd(issued, issued.endpoint.digest)).toThrow(
      'missing or expired',
    );
  });

  it('preserves the legacy confirmation and cancellation behavior', async () => {
    const { challenges, advance } = setup();
    const valid = await challenges.prepare(baseUrl);
    const canceled = await challenges.prepare(baseUrl);
    const expired = await challenges.prepare(baseUrl);
    advance(120_000);
    expect(challenges.confirm(valid.challenge, valid.endpoint.digest)).toBe(valid.endpoint);
    challenges.cancel(canceled.challenge);
    expect(() => challenges.confirm(canceled.challenge, canceled.endpoint.digest)).toThrow(
      'missing or expired',
    );
    advance(1);
    await challenges.prepare(baseUrl);
    expect(() => challenges.confirm(expired.challenge, expired.endpoint.digest)).toThrow(
      'missing or expired',
    );
  });
});
