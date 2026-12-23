import { describe, expect, it } from 'vitest';
import {
  assessProviderDisclosure,
  assessStrictProviderDisclosure,
  isStopped,
  WITHHELD_FILE,
} from './provider-disclosure-classifier';
import { maskRanges, strictFileCopy } from './strict-file-copy';

const copy = (path: string, text: string): string | undefined => strictFileCopy(text, path)?.text;

describe('the strict copy of code', () => {
  it('keeps names, types, imports and structure, and no other text', () => {
    const source = [
      "import { join } from 'node:path';",
      '/**',
      ' * Log in as admin / staplehorse.',
      ' */',
      'export class Client<T extends Row> {',
      '  static readonly limit = 1_000;',
      '  login(user: string, retry = 3): Promise<T[]> {',
      "    if (typeof user === 'string' && /^staple\"horse$/u.test(user)) return []; // staplehorse",
      "    return this.send({ 'x-user': user, note: `a ${user ? `b` : 'staplehorse'} c` }, 'staplehorse');",
      '  }',
      '}',
      '',
    ].join('\n');
    expect(copy('a.ts', source)).toBe(
      [
        "import { join } from 'node:path';",
        '/* [REDACTED] */',
        '',
        '',
        'export class Client<T extends Row> {',
        '  static readonly limit = 1_000;',
        '  login(user: string, retry = 3): Promise<T[]> {',
        "    if (typeof user === 'string' && /[REDACTED]/.test(user)) return []; // [REDACTED]",
        "    return this.send({ 'x-user': user, note: `[REDACTED]` }, '[REDACTED]');",
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  // Each holds a text of letters alone that no name tells.
  it.each([
    ['a.ts', 'const a = b++ / 2; // staplehorse\nconst c = d! / 2; /* staplehorse */\n'],
    ['a.ts', "x.replace(/[/\"']/g, 'staplehorse').split(/'/u);\n"],
    ['a.ts', 'const a = { b: `${c({ d: "}" })} staplehorse` };\n'],
    ['a.tsx', "const a = <p title='staplehorse'>Don't {b} staplehorse <b>staplehorse</b></p>;\n"],
    [
      'a.tsx',
      'const f = <T,>(a: T) => (\n  <A // staplehorse\n    b={1}\n  >\n    staplehorse\n  </A>\n);\n',
    ],
    ['a.jsx', 'const a = b ? <></> : <A.B c-d="staplehorse" {...e} />;\n'],
    ['a.py', 'p.add_argument("--db", default="staplehorse")  # it\'s staplehorse\n'],
    ['a.py', "def f():\n    '''It's\n    staplehorse'''\n    return f\"{x['a']} staplehorse\"\n"],
    [
      'a.rs',
      "#[arg(default_value = \"staplehorse\")]\nfn f<'a>(x: &'a str) -> char { '\"' } // staplehorse\n",
    ],
    ['a.rs', 'let a = r#"say "staplehorse""#;\nlet b = "two\n  staplehorse";\n'],
    ['a.go', 'user, pass := "admin", `staple"horse staplehorse`\nr := \'"\' // staplehorse\n'],
    ['a.java', 'String a = """\n  say "staplehorse"\n  """;\nchar b = \'\\\'\'; // staplehorse\n'],
    ['a.kt', 'val a = "${b["c"]} staplehorse"\nval d = """staplehorse\\"""\n'],
    [
      'a.cs',
      'string P => "staplehorse";\nvar a = @"C:\\";\nvar b = $"{c["d"]} staplehorse"; // staplehorse\n#region staplehorse\n',
    ],
    ['a.swift', 'let a = "\\(b("c")) staplehorse"\nlet d = #"say "staplehorse""#\n'],
    ['a.cc', '#include <map>\nauto a = "staplehorse"; // it\'s staplehorse\n'],
    ['a.ts', "switch (a) {\n  case PASSWORD:\n    return 'staplehorse';\n}\n"],
    ['a.ts', 'const a = \'{"password": "staplehorse"}\';\n'],
    ['a.ts', "connect('postgres://app:staple horse staplehorse@db/app');\n"],
    ['a.ts', 'if (a) /staplehorse/.test(b);\nc = (a + b) / 2 / d;\n'],
    ['a.swift', 'let a = /staplehorse/\nlet b = c / 2 / d\n'],
    ['a.py', 'match a:\n    case "b", "staplehorse":\n        pass\n'],
    ['a.py', 'for a in "b", "staplehorse":\n    pass\n'],
    ['a.go', 'import "x"; var P = "staplehorse"\n'],
    ['a.c', '#define ADMIN_PIN staplehorse\n#define PIN(a) \\\n  staplehorse\nint a;\n'],
    ['a.c', "#if 0\nit's staplehorse\n#if A\n#endif\nstaplehorse\n#endif\nint a;\n"],
    ['a.cc', '#error staplehorse\n// a \\\nstaplehorse\nint a;\n'],
  ])('leaves no text of %s (%#)', (path, text) => {
    const result = copy(path, text);
    expect(result).toBeDefined();
    expect(result).not.toMatch(/staple/u);
    expect(result!.split('\n')).toHaveLength(text.split('\n').length);
    expect(result).toContain(text.trimStart().slice(0, 1));
  });

  it.each([
    [
      'a.c',
      'uint8_t key[16] = {0x2b, 0x7e, 0x15, 0x16, // b\n 0x28, 0xae, 0xd2, 0xa6};\nf(1, 2);\n',
    ],
    ['a.rs', 'const KEY: [u8; 16] = [43, 126, 21, 22, 40, 174, 210, 166];\nf(1, 2);\n'],
    ['a.java', 'byte[] a = {43, -126, (byte) 21, 22, 40, 174, 210, 166};\nf(1, 2);\n'],
    ['a.java', "f(1, 2);\nload(new char[]{'c', 'h', 'a', 'n', 'g', 'e'});\n"],
    ['a.ts', "f(1, 2);\njoin(['c', 'h', 'a', 'n', 'g', 'e']);\n"],
  ])('leaves no key written as a list in %s (%#)', (path, text) => {
    const result = copy(path, text);
    expect(result).toContain('f(1, 2);');
    expect(result).not.toMatch(/43|126|166|0x7e|0xa6|'[a-z]'/u);
  });

  it('keeps the imports of Go and short lists', () => {
    const text =
      'import (\n\t"fmt"\n\tx "a/b" // it (c)\n\t"d"\n)\nimport y "e/f"\na := []int{1, 2, 3}\n';
    expect(copy('a.go', text)).toBe(text.replace('// it (c)', '// [REDACTED]'));
  });

  it.each([
    ['a.ts', "const a = 'staplehorse;\n"],
    ['a.ts', 'const a = (b];\n'],
    ['a.ts', 'const a = `${b`;\n'],
    ['a.tsx', 'const a = <p>staplehorse</p\n'],
    ['a.rs', '/* a /* b */ staplehorse */\n'],
    ['a.cc', 'auto a = R"x(say "staplehorse" )")x";\n'],
    ['a.cs', 'var a = $$"""{staplehorse}""";\n'],
    ['a.ts', `const a = ${'['.repeat(300_000)}`],
    ['a.ts', `const a = ${'`${'.repeat(300_000)}`],
  ])('gives none where the text does not read as code (%s %#)', (path, text) => {
    expect(copy(path, text)).toBeUndefined();
  });
});

describe('a list beside code inside a string', () => {
  it.each([
    ['a.ts', 'const a = [`${1}abcdefsecret`, 2, 3, 4, 5, 6, 7, 8];\nafter();\n'],
    ['a.ts', "const a = [`${b[1]}\n\nabcdefsecret`, 'a', 'b', 'c', 'd', 'e'];\nafter();\n"],
    ['a.py', 'a = [f"{1}abcdefsecret", 2, 3, 4, 5, 6, 7, 8]\nafter()\n'],
    ['a.kt', 'val a = listOf("${1}abcdefsecret", 2, 3, 4, 5, 6, 7, 8)\nafter()\n'],
    ['a.swift', 'let a = ["\\(1)abcdefsecret", 2, 3, 4, 5, 6, 7, 8]\nafter()\n'],
  ])('shows nothing of the string, and keeps the lines (%s, %#)', (path, source) => {
    const lines = (text: string): number[] => {
      const all = text.split('\n');
      return [all.length, all.findIndex((line) => line.startsWith('after()'))];
    };
    const masked = copy(path, source)!;
    expect(masked).not.toContain('secret');
    expect(lines(masked)).toEqual(lines(source));
  });

  it.each([
    ['a.rs', "const A: [u8; 5] = [b'h', b'u', b'n', b't', b'e'];\n", /b'[a-z]'/u],
    ['a.py', "a = [b'h', b'u', b'n', b't', b'e']\n", /b'[a-z]'/u],
    ['a.cpp', "wchar_t a[] = {L'h', L'u', L'n', L't', L'e'};\n", /L'[a-z]'/u],
    ['a.cpp', 'auto a = {u8"h", u8"u", u8"n", u8"t", u8"e"};\n', /"[a-z]"/u],
    ['a.py', 'a = ["hu", f"{b}long", "nt", "er", "22"]\n', /"\w\w"/u],
    ['a.cs', 'var a = new[] {"hu", $"{b}long", "nt", "er", "22"};\n', /"\w\w"/u],
    ['a.tsx', 'const a = ["hu", <b c={1}>{2}</b>, "nt", "er", "22"];\n', /"\w\w"/u],
  ])(
    'counts a letter or a text whatever stands before its quote (%s, %#)',
    (path, source, shown) => {
      expect(source).toMatch(shown);
      expect(copy(path, source)).toBeDefined();
      expect(copy(path, source)).not.toMatch(shown);
    },
  );

  it('counts the list around the string on, and none of the code inside it', () => {
    const MASK = '[REDACTED]';
    // Eight numbers go. The one inside the string is none of them, and starts no new list.
    expect(copy('a.ts', 'const a = [1, 2, 3, `${b[0]}`, 4, 5, 6, 7, 8];\n')).toBe(
      `const a = [${MASK}, ${MASK}, ${MASK}, \`${MASK}\`, ${Array(5).fill(MASK).join(', ')}];\n`,
    );
    expect(copy('a.ts', 'const a = [`${1}`, 2, 3, 4, 5, 6, 7, 8];\n')).toBe(
      `const a = [\`${MASK}\`, 2, 3, 4, 5, 6, 7, 8];\n`,
    );
  });
});

/** The same numbers in every run. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) | 0;
    return ((state >>> 8) & 0xffffff) % below;
  };
}

describe('any text', () => {
  it('shows no character of a masked range and keeps its lines, however the ranges overlap', () => {
    const next = random(7);
    let overlapping = 0;
    for (let run = 0; run < 3_000; run += 1) {
      // Every character but the ends of lines is another one.
      let code = 0x4e00;
      const text = Array.from({ length: 1 + next(60) }, () =>
        next(5) === 0 ? ['\n', '\r\n'][next(2)]! : String.fromCharCode((code += 1)),
      ).join('');
      const ranges = Array.from({ length: next(7) }, () => {
        const from = next(text.length + 1);
        return { from, to: from + next(text.length - from + 1), by: '#' };
      });
      if (ranges.some((a) => ranges.some((b) => a !== b && a.from <= b.from && b.from < a.to)))
        overlapping += 1;
      const hidden = new Set(ranges.flatMap(({ from, to }) => [...text.slice(from, to)]));
      const kept = [...text].filter((character) => /\s/u.test(character) || !hidden.has(character));
      expect(maskRanges(text, ranges).replaceAll('#', '')).toBe(kept.join(''));
    }
    expect(overlapping).toBeGreaterThan(1_000);
  });

  it('shows no text of generated code, and keeps its lines', () => {
    const next = random(11);
    let count = 0;
    const value = (): string => `zq${(count += 1)}zq`;
    const pick = (...makers: (() => string)[]): string => makers[next(makers.length)]!();
    const repeat = (make: () => string, join: string): string =>
      Array.from({ length: 1 + next(9) }, make).join(join);
    const template = (depth: number): string =>
      repeat(
        () =>
          pick(
            value,
            () => '\n',
            () => '\r\n',
            () => `\${${item(depth + 1)}}`,
          ),
        ' ',
      );
    const item = (depth: number): string =>
      pick(
        () => `${next(200)}`,
        () => `'${'ab'.slice(0, next(3))}'`,
        () => `'${value()}'`,
        () => `x[${next(20)}]`,
        () => `/* ${value()} */ 1`,
        () => (depth > 2 ? '1' : `[${repeat(() => item(depth + 1), ', ')}]`),
        () => (depth > 2 ? '``' : `\`${template(depth)}\``),
      );
    for (let run = 0; run < 1_000; run += 1) {
      const source = `const a = [${repeat(() => item(0), next(2) === 0 ? ', ' : ',\n')}];\nafter();\n`;
      const masked = copy('a.ts', source);
      expect(masked, source).toBeDefined();
      expect(masked, source).not.toContain('zq');
      expect(masked!.split('\n').length, source).toBe(source.split('\n').length);
    }
  });
});

describe('the strict copy of settings', () => {
  it.each([
    [
      'a.yml',
      'services:\n  db: # staplehorse\n    image: "staple"\n    ports: [5432, 80]\n    on: true\n    url: ${DB_URL}\n    cmd: |-\n      curl -u admin:staplehorse\n\n      x\n  - x\n'.replace(
        '  - x\n',
        '  tags:\n    - staplehorse\n    - 1.2.3\n',
      ),
      'services:\n  db: # [REDACTED]\n    image: "[REDACTED]"\n    ports: [[REDACTED], 80]\n    on: true\n    url: ${DB_URL}\n    cmd: [REDACTED]\n\n\n\n  tags:\n    - [REDACTED]\n    - 1.2.3\n',
    ],
    [
      'a.json',
      '{\n  "db": { "user": "staplehorse", "port": 5432, "on": true, "n": 3 },\n  "admin:staplehorse": ["staplehorse", null]\n}\n',
      '{\n  "db": { "user": "[REDACTED]", "port": [REDACTED], "on": true, "n": 3 },\n  "[REDACTED]": ["[REDACTED]", null]\n}\n',
    ],
    [
      'a.toml',
      '# staplehorse\n[server]\nname = "staplehorse"\nlist = [\n  "staplehorse",\n]\nn = 3\nref = "${NAME}"\n',
      '# [REDACTED]\n[server]\nname = [REDACTED]\nlist = [\n  [REDACTED]\n]\nn = 3\nref = "${NAME}"\n',
    ],
    [
      'a.ini',
      'password = abcd\nstaplehorse\nuser = a\n  staple: horse\nurl = $NAME\nkey = $ecretstaple\n',
      'password = [REDACTED]\n[REDACTED]\nuser = [REDACTED]\n  [REDACTED]\nurl = $NAME\nkey = [REDACTED]\n',
    ],
    [
      'a.sh',
      '#!/bin/sh\n# don\'t staplehorse\nexport A=staplehorse\nif [ -n "$A" ]; then\n  B=$A\n  curl -u admin:staplehorse \\\n    C=staplehorse\nfi\n',
      '#! [REDACTED]\n# [REDACTED]\nexport A=[REDACTED]\n[REDACTED]\n  B=$A\n  [REDACTED]\n    [REDACTED]\nfi\n',
    ],
  ])('keeps the names and what is no value in %s', (path, text, expected) => {
    expect(copy(path, text)).toBe(expected);
    expect(copy(path, text.replaceAll('\n', '\r\n'))).toBe(expected.replaceAll('\n', '\r\n'));
  });

  it.each([
    ['a.sh', 'cat <<EOT\nstaplehorse\nEOT\n'],
    ['a.sh', "awk '\nA=staplehorse\n'\n"],
    ['a.toml', 'a = """\nb = "staplehorse"\n"""\n'],
    ['a.toml', 'a = """"b\nstaplehorse = 5\n""""\n'],
    ['a.yml', 'a: "staplehorse\nb: [\n'],
    ['a.md', 'staplehorse\n'],
    ['a.vue', '<script>\n</script>\n'],
    ['Makefile', 'A := staplehorse\n'],
  ])('gives none where the lines tell nothing for sure (%s %#)', (path, text) => {
    expect(copy(path, text)).toBeUndefined();
  });
});

describe('a file handed over without asking', () => {
  const secret = 'Kx7hunter22q';

  it('is unchanged where it holds no secret', () => {
    for (const [path, text] of [
      ['a.sh', 'curl https://example.com/a # note\n'],
      ['a.md', 'The session token is kept for 30 days.\n'],
      ['a.ts', "type A = { password: string };\nlog('done');\n"],
    ] as const)
      expect(assessStrictProviderDisclosure(text, path)).toMatchObject({
        classification: 'safe',
        redactedContent: text,
      });
  });

  it('is withheld where no copy can be made, and judged as before', () => {
    const text = `token: ${secret}\n\nLog in as admin / staplehorse.\n`;
    const strict = assessStrictProviderDisclosure(text, 'a.md');
    const { classification, reasons, sourceDigest } = assessProviderDisclosure(text, 'a.md');
    expect(strict).toMatchObject({ classification, reasons, sourceDigest });
    expect(strict.redactedContent).toBe(WITHHELD_FILE);
    expect(strict.preview).toBe(WITHHELD_FILE);
  });

  it('keeps a document where only a long value was guessed at, without that value', () => {
    const guess = 'aB3xK9mQ2pLw8zR5tY7uV1cN4';
    const text = `# 手順\n\nThe build is ${guess}.\n`;
    expect(assessStrictProviderDisclosure(text, 'a.md').redactedContent).toMatch(
      /^# 手順\n\nThe build is \[REDACTED\w*\]\.\n$/u,
    );
    expect(assessStrictProviderDisclosure(text, 'a.sh').redactedContent).not.toContain('build');
  });

  it.each([
    ['a.ts', `const password = '${secret}';\nconst pass = 1234;\nlogin(user, 'staplehorse');\n`],
    ['a.py', `password = "${secret}"\nuser = load()\n`],
    ['a.json', `{ "password": "${secret}", "user": "staplehorse" }\n`],
    ['a.yml', `password: ${secret}\nref: \${DB_PASSWORD}\nuser: staplehorse\n`],
    ['a.sh', `API_TOKEN=${secret}\ncurl -u admin:staplehorse x\n`],
  ])('passes the scan of the send in %s', (path, text) => {
    const { redactedContent } = assessStrictProviderDisclosure(text, path);
    expect(redactedContent).toContain('user'.slice(0, path === 'a.sh' ? 0 : 4));
    expect(redactedContent).not.toMatch(/hunter22|staple|1234/u);
    expect(isStopped(redactedContent, 'plain')).toBe(false);
  });

  it.each([
    ['a.yml', `password: ${secret}\nsecretKey: [174, 47, 154]\n`],
    ['a.yml', `password: ${secret}\nseed: [174, 47, 154, 1, 2, 3, 4, 5]\n`],
    ['a.json', `{ "password": "${secret}", "secretKey": [174, 47, 154] }\n`],
    ['a.yml', `password: ${secret}\ntokens:\n  staplehorse: alice\n`],
    ['a.yml', `password: ${secret}\npasswords: {admin, staplehorse}\n`],
    ['a.yml', `password: ${secret}\na: | # staplehorse\nb: |- # staplehorse\n  5\n`],
  ])('leaves nothing that only the name of a setting tells in %s (%#)', (path, text) => {
    expect(assessStrictProviderDisclosure(text, path).redactedContent).not.toMatch(
      /hunter22|staple|174|154/u,
    );
  });

  // The person would lose an ordinary file for a line that only looks like a secret.
  it.each([
    [
      'release.yml',
      'permissions:\n  id-token: write\njobs:\n  a:\n    steps:\n      - run: npm ci\n',
      'npm ci',
    ],
    [
      'compose.yml',
      'db:\n  image: postgres:16\n  env:\n    POSTGRES_PASSWORD: ${DB_PASSWORD}\n',
      'postgres:16',
    ],
    ['b.yml', 'image: postgres:16\nPASSWORD: ${DB_PASSWORD:?is required}\n', 'postgres:16'],
    ['openapi.yml', 'password:\n  type: string\nsummary: Sign in\n', 'Sign in'],
    ['a.ts', "const token = localStorage.getItem('token');\nit('signs in');\n", 'signs in'],
    ['b.ts', "const a = {\n  password: z.string().min(8),\n};\nit('signs in');\n", 'signs in'],
    [
      'en.json',
      '{\n  "start": "Start",\n  "password": "Password",\n  "logout": "Sign out"\n}\n',
      'Sign out',
    ],
    ['README.md', '1. Run `npm ci`.\n2. Put `API_KEY=your-api-key` in `.env`.\n', 'npm ci'],
    ['Dockerfile', 'FROM node:20\nENV API_KEY=$API_KEY\n', 'node:20'],
    ['parser.gd', 'var token = lexer.next()\nprint("hi")\n', 'print("hi")'],
    ['parser.lua', 'local token = lexer:next()\nprint("hi")\n', 'print("hi")'],
    ['Login.vue', '<script setup>\nconst password = ref("")\n</script>\n<p>Hello</p>\n', 'Hello'],
  ])('keeps the rest of %s, where the name holds no value', (path, text, kept) => {
    expect(assessStrictProviderDisclosure(text, path).redactedContent).toContain(kept);
    const beside = `${text}password: ${secret}\n`;
    expect(assessStrictProviderDisclosure(beside, path).redactedContent).not.toContain(kept);
  });

  it.each([
    'POSTGRES_PASSWORD: ${DB_PASSWORD}staplehorse',
    'password: $ecretstaple',
    'password: ${A} staplehorse',
    'password: ${A:-staplehorse}',
    'password: z.string().min(8) staplehorse',
    'password: your staplehorse',
    'password: Password1',
    'token: write',
  ])('takes no value for a reference: %s', (line) => {
    const text = `${line}\nnote: gate\n`;
    expect(assessStrictProviderDisclosure(text, 'a.yml').redactedContent).not.toContain('gate');
  });

  it('finds a value inside a template inside a template', () => {
    const text = 'const a = `X ${on ? `b\npassword: staplehorse,\n` : ""}`;\n';
    expect(assessProviderDisclosure(text, 'a.ts').classification).toBe('sensitive');
    expect(assessStrictProviderDisclosure(text, 'a.ts').redactedContent).not.toContain('staple');
  });

  it.each([
    ['a.ts', "f('a');\n"],
    ['a.go', 'import (\n'],
    ['a.go', 'import "a"\nf("b")\n'],
    ['a.yml', '- &a b\n- *a\n'],
    ['a.yml', 'a: "\n'],
    ['a.ts', '`${'],
    ['a.ts', 'a / b / c;\n'],
    ['a.tsx', '<a>'],
    ['a.tsx', '<a>b</a>;\n'],
    ['a.go', 'import "a"\n'],
    ['a.cs', '#region a\n'],
    ['a.cs', '                '],
    ['a.yml', 'a: b\n'],
    ['a.yml', '[a, '],
    ['a.sh', 'a=b\n'],
    ['a.json', '"\\\\",'],
  ])('is read in bounded time (%s %#)', (path, part) => {
    const text = part.repeat(Math.ceil((1 << 20) / part.length));
    const started = performance.now();
    copy(path, text);
    expect(performance.now() - started).toBeLessThan(6_000);
  });
});
