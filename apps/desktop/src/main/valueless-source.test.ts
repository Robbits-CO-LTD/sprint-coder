import { describe, expect, it } from 'vitest';
import {
  assessProviderDisclosure,
  assessStrictProviderDisclosure,
  WITHHELD_FILE,
} from './provider-disclosure-classifier';

const copy = (path: string, text: string): string =>
  assessStrictProviderDisclosure(text, path).redactedContent;
/** The line in a file of its language, with another line after it. */
const fileOf = (extension: string, line: string): string =>
  (extension === 'php' ? '<?php\n' : '') +
  line +
  (/^(?:tscn|unity|prefab)$/u.test(extension) ? '\n' : '\nlast_line = 1\n');
const cases = (lines: Readonly<Record<string, readonly string[]>>): [string, string][] =>
  Object.entries(lines).flatMap(([extension, all]) =>
    all.map((line): [string, string] => [extension, line]),
  );

/** What stands after the name is none by its form. */
const VALUELESS = {
  gd: [
    'func add_token(token: int) -> void:\n\tcoins += token',
    'var token: String = ""',
    'var token := get_token()',
    '@onready var password: LineEdit = $Password',
    '@onready var password = $Panel/Password',
    '@export var token: Token',
    '@export var token: PackedScene',
    'var password = $Password.text',
    'token = tokens.pop_back()',
    'var secret: bool = false',
    'signal token_collected(token: int)',
    'signal got(token: Token)',
    'var data = {"password": password.text}',
    'var data = {"password": password.text, "name": user.text}',
    'func login(user: String, password: String) -> bool:',
    'func login(user: String, password: String = "") -> bool:',
    'func f(token: String, amount: int = 1):',
    'print("Token: ", token)',
    'print("Token: " + str(token))',
    'label.text = "Token: %d" % token',
    'label.text = "Token: %s\\n" % [token]',
    'const token: Dictionary = {}',
    'var token: Array[Token] = []',
    'var token = coins if ready else null',
    'var token = tokens[index]',
    'var token = randi_range(1, 100)',
    'self.token = value',
    'token += amount',
    'var token: Node3D',
    'static var token: int = 0',
    'func set_token(token: Token) -> void:\n\t_token = token',
    'var token = OS.get_environment("API_TOKEN")',
    'var password := OS.get_environment("DB_PASSWORD")',
    'var token = preload("res://items/coin.tscn")',
    'var token: PackedScene = load("res://items/coin-2.tscn")',
    'var token = config.get_value("auth", "session_token", "")',
    'var secret = ProjectSettings.get_setting("network/api/secret")',
  ],
  lua: [
    'local token = exports.auth:getToken(source)',
    "local token = exports['auth']:getToken(source)",
    'local token = generateToken()',
    'local token = nil',
    'local token = data.token',
    'local token = data.token or nil',
    "local password = data.password or ''",
    'local secret = Config.Secret',
    'password = password:lower()',
    "TriggerEvent('x', { token = token })",
    'local t = { password = input.password, name = input.name }',
    "local apiKey = os.getenv('API_KEY')",
    'PlayerData.token = PlayerData.token + 1',
    'self.token = value',
    'local function add(token, n)\n  self.token = token\nend',
    'local token = tokens[source]',
    "local token = xPlayer.get('token')",
    'local token = ESX.GetPlayerFromId(source).token',
    'local token = QBCore.Functions.GetPlayer(src).PlayerData.token',
    'local password = #data > 0 and data.pass or nil',
    'local token = math.random(1, 9)',
    "MySQL.query('SELECT * FROM users WHERE token = @token', { ['@token'] = token })",
    "MySQL.update('UPDATE users SET password = @password WHERE id = @id', {\n  ['@password'] = password\n})",
    "print('token: ' .. token)",
    "print('Token: ', token)",
    'local token = {}',
    'if data.token==nil then return end',
    'return { token = token, coins = coins }',
    'local token = uuid() -- トークンを作る',
    'local token <const> = getToken()',
    'TriggerServerEvent("token:request")',
    'RegisterNetEvent("bank:token:set", function(t) token = t end)',
    "local token = GetConvar('my_token', '')",
    'local token = GetConvar("my_token", "")',
    "Config.Token = GetConvar('discord:bot_token', nil)",
    "local password = os.getenv('DB_PASSWORD')",
    "local password = os.getenv('DB_PASSWORD') or ''",
    "local t = { token = GetConvar('my_token', ''), port = GetConvarInt('my_port', 80) }",
  ],
  php: [
    '$password = $_POST["password"];',
    '$token = bin2hex(random_bytes(32));',
    '$this->token = $token;',
    '$this->password = $hash;',
    "$password = $request->input('password');",
    "$data = ['password' => $password, 'name' => $name];",
    "$data = ['password'=>$password];",
    "$x = ['password' => Hash::make($request->password)];",
    '$password = password_hash($password, PASSWORD_DEFAULT);',
    "$password = password_hash($_POST['password'], PASSWORD_BCRYPT);",
    '$token = $_GET["token"] ?? null;',
    "$token = $_SESSION['csrf_token'] ?? '';",
    "$token = $_SERVER['HTTP_AUTHORIZATION'];",
    'public function __construct(private string $password = "") {}',
    '$token = null;',
    '$token = md5($id);',
    '$token = isset($_POST["token"]) ? $_POST["token"] : null;',
    "$token = getenv('API_KEY');",
    "$apiKey = $_ENV['STRIPE_API_KEY'];",
    "$password = getenv('DB_PASSWORD');",
    "$password = env('DB_PASSWORD', '');",
    "$secret = config('services.stripe.secret');",
    '$q = "UPDATE users SET password = :password WHERE id = :id";',
    'echo "Token: " . $token;',
    'function f($password = null, $x = 1) {}',
  ],
  sql: [
    'password VARCHAR(255) NOT NULL,',
    'SELECT * FROM a WHERE token = @token;',
    'UPDATE a SET password = :password WHERE id = :id;',
    'AND u.token = t.token',
    'UPDATE a SET token = NULL WHERE id = 1;',
    'token TEXT DEFAULT NULL',
  ],
  gdshader: ['uniform float token = 0.5;', 'float secret = noise(uv);'],
  shader: ['_Token ("Token", Float) = 1', 'float token = tex(uv);'],
  tscn: [
    '[node name="Password" type="LineEdit" parent="."]\nsecret = true\nplaceholder_text = "Password"',
    '[node name="L" type="Label"]\ntext = "Token:"\nx = 1',
    'text = "Password: "\n\n[node name="A"]',
    'secret = true\n',
  ],
  tres: ['password = ""\nx = 1', 'secret = false'],
  unity: [
    '  token: {fileID: 1234567}\n  x: 1',
    '  password: \n  user: \n',
    '  token: {fileID: 114000012, guid: 0123456789abcdef0123456789abcdef, type: 3}\n  x: 1',
    "  m_Text: 'Password:'\n  m_Font: 1",
    '  secret: 0\n  x: 2',
  ],
  prefab: ['  - password: \n    user: a', '  secret: true\n--- !u!1 &12'],
  meta: ['guid: 0123456789abcdef0123456789abcdef'],
  asmdef: ['{ "name": "Token", "autoReferenced": true }'],
};
/** A value, or what may be one. */
const VALUES = {
  gd: [
    'var token: String = "hunter22abc"',
    'func a(token: String = "hunter22abc") -> void:',
    'var password = "staplehorse"',
    '# password: staplehorse',
    '"""\npassword: staplehorse\n"""',
    'var token = decrypt("hunter22abc")',
    'var token: String = "" + "hunter22abc"',
    'print("password: ", "hunter22abc")',
    'print("password: " + "hunter22abc")',
    'var token = hunter22abc',
    '# token: staplehorse staplehorse',
    'var token = foo(x) \\\n  + "hunter22abc"',
    'var token = get_token() # hunter22abc',
    'var token = "" # staplehorse',
    'var a = "x\npassword: staplehorse\n"',
    'var token: String = foo(x) if y else "hunter22abc"',
    'var password := "hunter22abc"',
    'var password:="staplehorse"',
    "const API_KEY := 'hunter22abc'",
    'var password := &"staplehorse"',
    'var password := """staplehorse"""',
    'var token := decrypt("hunter22abc")',
    'var token := \\\n\t"hunter22abc"',
    'var token := 104729381',
    'var token = OS.get_environment("API_TOKEN") + "hunter22abc"',
    'var token = OS.get_environment("hunter22abc")',
    'var token = load("hunter22abc")',
    'var token = config.get_value("auth", "token", "hunter22abc")',
    'data["password"] = "hunter22abc"',
  ],
  lua: [
    "local token = 'hunter22abc'",
    'local user, password = getUser(x), "hunter22abc"',
    'local token = foo(x)\n  .. "hunter22abc"',
    'local token = foo(x) or "hunter22abc"',
    "local token = data.token or 'staplehorse'",
    '--[[\npassword: staplehorse\n]]',
    '--[==[\npassword = staplehorse\n]] ]==]',
    '-- password: staplehorse',
    'local s = [[\npassword: staplehorse\n]]',
    'local token = string.char(104, 117, 110, 116)',
    "local token = decrypt 'hunter22abc'",
    'local token = f{"hunter22abc"}',
    "local token = GetConvar('my_token', 'hunter22abc')",
    "local token = os.getenv('MY_TOKEN') or 'hunter22abc'",
    "local token = GetConvar('my_token', '') .. 'hunter22abc'",
    "local token = GetConvar('my_token', ''), 'hunter22abc'",
    "local t = { ['password'] = 'hunter22abc' }",
    'local token = foo("staplehorse")',
    'local token = foo(x) -- hunter22abc',
    "MySQL.query('... token = @token', { ['@token'] = 'hunter22abc' })",
    "print('password: staplehorse')",
    'local token = 104729381',
    'local token = 0x68756e74',
    'local token = foo(x),\n "hunter22abc"',
    'local token = foo(x)\n-- a\n-- b\n.. "hunter22abc"',
    'local token = foo(x)["hunter22abc"]',
    "local a = 'don\\\npassword: staplehorse'",
    'local token = (get(x)) .. "hunter22abc"',
    'local token = foo[[hunter22abc]]',
    'local token = foo(abcdefghijklmnopqrst)',
    'print("token:request")',
    'TriggerServerEvent("token:staple horse")',
    "local query = '... token = @token' .. 'staplehorse'",
    "local token = decrypt {\n  'staplehorse' }",
  ],
  php: [
    '$password = decrypt("hunter22abc");',
    '$password = "hunter22abc";',
    '$token = $_POST["token"] ?? "hunter22abc";',
    'if (($password = $_POST["password"]) == "" ) $password = "hunter22abc";',
    '// password: staplehorse',
    '/*\npassword: staplehorse\n*/',
    '$x = <<<EOT\npassword: staplehorse\nEOT;',
    '?>\npassword: staplehorse\n<?php',
    '$token = f($x); // hunter22abc',
    '# password: $staplehorse staplehorse',
    '$q = "password = staplehorse";',
    "'password'=>'hunter22abc'",
    '$q = "SET password = :password WHERE a = b"; $db->run($q, ["hunter22abc"]);',
    '$token = $_POST["hunter22abc"];',
    "$token = $value ?: 'staplehorse';",
    "$token = env('API_TOKEN', 'staplehorse');",
    '$token = $value\n  . "hunter22abc";',
  ],
  sql: [
    "UPDATE a SET password = 'hunter22abc';",
    '-- password: staplehorse',
    "SET password = crypt('hunter22abc');",
    "WHERE token = @token || 'hunter22abc'",
    "WHERE token = @token\n || 'hunter22abc'",
  ],
  tscn: [
    'password = "hunter22abc"',
    'text = "Password: staplehorse"',
    'text = "a\npassword: staplehorse\n"',
    'secret = staplehorse',
    'token = f(staplehorse)',
  ],
  unity: [
    '  password: staplehorse',
    '  password: foo(staplehorse)',
    '  password: \n    staplehorse',
    '  password: true\n    staplehorse',
    '  password: |-\n    staplehorse',
    "  m_Text: 'Password:\n\n    staplehorse'",
    '  token: hunter22abc',
  ],
  rb: ['token = generate_token(user)', '# password: staplehorse'],
  vue: ['<Login :token="token" />', '<A password="staplehorse" />'],
  ps1: ['$token = $env:TOKEN', '$password = staplehorse'],
  md: ['password: foo(staplehorse)'],
  env: ['token=foo(staplehorse)'],
};

describe('a name before no value in the source of a game or a site', () => {
  it.each(cases(VALUELESS))('hands over a file of %s with %j', (extension, line) => {
    expect(copy(`a.${extension}`, fileOf(extension, line))).not.toBe(WITHHELD_FILE);
  });

  it.each(cases(VALUES))('hands over nothing of a file of %s with %j', (extension, line) => {
    expect(copy(`a.${extension}`, fileOf(extension, line))).toBe(WITHHELD_FILE);
  });

  it.each(cases(VALUELESS))('withholds a file of %s with a value beside %j', (extension, line) => {
    const text = `${fileOf(extension, line)}password: "hunter22abc"\n`;
    expect(copy(`a.${extension}`, text)).toBe(WITHHELD_FILE);
  });

  it.each<[string, string, string]>([
    ['gd', 'func a():\n\tif password == "§":\n\t\topen_door()', 'open_door()'],
    ['gd', 'func a():\n\tif password != "§":\n\t\topen_door()', 'open_door()'],
    ['gd', 'func a():\n\tif data["password"] == "§":\n\t\topen_door()', 'open_door()'],
    ['gd', 'func a():\n\treturn auth_token=="§"', 'return auth_token'],
    ['lua', 'if password == "§" then openDoor() end', 'openDoor()'],
    ['lua', "if data.password ~= '§' then openDoor() end", 'openDoor()'],
    ['lua', "if data['secret'] == '§' then openDoor() end", 'openDoor()'],
    ['lua', '-- password == "§"\nopenDoor()', 'openDoor()'],
  ])('masks a value compared with a name in %s: %j', (extension, line, kept) => {
    for (const value of ['hunter22abc', 'staplehorse', 'x y z 1']) {
      const text = fileOf(extension, line.replaceAll('§', value));
      const assessed = assessStrictProviderDisclosure(text, `a.${extension}`);
      expect(assessed.classification).toBe('sensitive');
      expect(assessed.redactedContent).not.toContain(value);
      expect(assessed.redactedContent).toContain(kept);
      const ordinary = assessProviderDisclosure(text, `a.${extension}`).redactedContent;
      expect(ordinary).not.toContain(value);
    }
  });

  it('keeps the sign of a masked value, so that an edit still finds the line', () => {
    const text = 'var a := 1\nvar password := "hunter22abc"\n';
    expect(assessProviderDisclosure(text, 'a.gd').redactedContent).toBe(
      'var a := 1\nvar password := [REDACTED]\n',
    );
  });

  it.each<[string, string]>([
    ['gd', 'if token == "coin":\n\tpass'],
    ['gd', 'if token == "(":\n\tpass'],
    ['gd', 'if password == "":\n\tpass'],
    ['gd', 'if password == confirm.text:\n\tpass'],
    ['gd', 'var token := preload("res://items/coin.tscn")'],
    ['gd', 'var token := ""'],
    ['gd', 'var token := get_token()'],
    ['gd', 'var token := $Panel as Token'],
    ['gd', 'var token_name := "coin"'],
    ['lua', "if token == 'gold' then end"],
    ['lua', "if password == '' then end"],
    ['lua', "Locales['en'] = { ['enter_password'] = 'Enter password', ['token'] = 'Token' }"],
    ['cs', 'class A { public int token; void B() { token += 1; } }'],
    ['cs', 'class A { [SerializeField] private GameObject token; }'],
  ])('hands over an ordinary file of %s unchanged: %j', (extension, line) => {
    const text = fileOf(extension, line);
    expect(copy(`a.${extension}`, text)).toBe(text);
  });

  it('keeps the rest of whole files readable', () => {
    const script = [
      'extends Area2D',
      'signal token_collected(token: Token)',
      '@export var token: Token',
      'var speed := 220.0',
      'func add_token(token: int) -> void:',
      '\tcoins += token',
      '\t$Label.text = "Token: %d" % token',
      '\tprint("コインを取った")',
      '\tif Input.is_action_pressed("ui_accept"):',
      '\t\tadd_child(preload("res://coin.tscn").instantiate())',
      '',
    ].join('\n');
    const seen = copy('coin.gd', script);
    for (const kept of [
      'extends Area2D',
      'var speed := 220.0',
      'func add_token(token: int) -> void:',
      'coins += token',
      'is_action_pressed("ui_accept")',
      'preload("res://coin.tscn")',
    ])
      expect(seen).toContain(kept);
    expect(seen).not.toContain('コインを取った');
    expect(seen.split('\n')).toHaveLength(script.split('\n').length);

    const server = [
      "local QBCore = exports['qb-core']:GetCoreObject()",
      "RegisterNetEvent('shop:buy', function(item)",
      '  local token = exports.auth:getToken(source)',
      '  local Player = QBCore.Functions.GetPlayer(source)',
      '  if not Player then return end',
      "  MySQL.update('UPDATE players SET token = @token WHERE id = @id', {",
      "    ['@token'] = token,",
      '  })',
      "  TriggerClientEvent('shop:done', source, 'ありがとう')",
      'end)',
      '',
    ].join('\n');
    const read = copy('server.lua', server);
    for (const kept of ["exports['qb-core']", "RegisterNetEvent('shop:buy'", 'GetPlayer(source)'])
      expect(read).toContain(kept);
    expect(read).not.toContain('ありがとう');
    expect(read.split('\n')).toHaveLength(server.split('\n').length);
  });

  it.each<[string, string]>([
    ['gd', '@onready var password: LineEdit = $Password\nfunc a():\n\tpassword.text = "§"'],
    ['gd', 'func a(password: String):\n\tif password.strip_edges() == "§":\n\t\tpass'],
    ['gd', 'func a(token: String):\n\tpass\nvar users := {"admin": "§"}'],
    ['gd', 'func a(token: String):\n\tpass\nvar password := \\\n\t"§"'],
    ['gd', 'password = value\n# §'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = """\n§\n"""'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = r"\\d" + \'§\''],
    ['gd', 'func a(token: int):\n\tpass\nvar x = "k=%s"%"§"'],
    ['gd', "func a(token: int):\n\tpass\nvar x = 'k=%s' %'§'"],
    ['gd', 'func a(token: int):\n\tpass\nvar x = pattern%"§"'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = pattern()\\\n%"§"'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = db.load("§")'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = load("https://a.jp/§/b.tscn")'],
    ['lua', 'local token = getToken(source)\nMySQL.connect("db", "root", "§")'],
    ['lua', 'local token = getToken(source)\nlocal x = [==[ ]] § ]==]'],
    ['lua', 'local token = getToken(source)\n--[[ a\n§ ]] local y = #"ab" .. "§"'],
    ['lua', 'local token = getToken(source)\nlocal x = `§` -- §'],
    ['php', '$password = $_POST["password"];\nswitch ($password) {\n case "§": break;\n}'],
    ['php', '$password = $_POST["password"];\n$c = new mysqli("localhost", "root", "§", "db");'],
    ['php', '$password = $_POST["password"];\n$x = "a {$b["c"]} §"; # §'],
    ['sql', "UPDATE u SET token = @token;\nINSERT INTO users VALUES ('bob', 'it''s §'); -- §"],
    ['shader', 'float token = tex(uv);\n// §\n#define X §'],
    ['tscn', '[node name="A" type="LineEdit"]\nsecret = true\ntext = "§"'],
    ['tscn', '[node name="A" type="LineEdit"]\nsecret = true\ntext = §'],
    ['unity', '  token: {fileID: 0}\n  x: §'],
    ['asmdef', '{"password": "", "token": null, "x": "§"}'],
  ])('shows no text elsewhere in a file of %s with %j', (extension, line) => {
    for (const value of ['staplehorse', 'Hunter', 'トラ虎の子']) {
      const seen = copy(`a.${extension}`, fileOf(extension, line.replaceAll('§', value)));
      expect(seen).not.toContain(value);
      expect(seen).not.toContain('REDACTED_NAME');
    }
  });

  it.each<[string, string]>([
    ['php', '$token = f($x);\n$y = <<<EOT\nstaplehorse\nEOT;'],
    ['php', '$token = f($x);\n?>\n<p>staplehorse</p>'],
    ['php', '$token = f($x); # a ?> staplehorse'],
    ['sql', "UPDATE u SET token = @token;\nSELECT 'a\\' staplehorse';"],
    ['lua', 'local token = f(x)\n/* staplehorse */'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = "staplehorse'],
    ['gd', 'func a(token: int):\n\tpass\nvar x = 「staplehorse」'],
    ['lua', 'local token = f(x)\n// rcon staplehorse'],
    ['lua', 'local token = f(x)\nlocal y = 1 // staplehorse'],
    ['lua', 'local token = f(x)\nlocal y = g(‘staplehorse’)'],
    ['php', '$token = f($x);\ndefine(‘DB_PASSWORD’, ‘staplehorse’);'],
    ['sql', 'UPDATE u SET token = @token;\nSELECT “staplehorse”;'],
    ...[
      'CREATE USER app IDENTIFIED BY staplehorse;',
      'create user app identified\n  by staplehorse;',
      'CONN system/staplehorse@localhost',
      '  connect system/staplehorse',
      'sqlplus app/staplehorse@XE',
      'DEFINE db_pass = staplehorse',
      ':setvar DbPass staplehorse',
      'ALTER ROLE app PASSWORD $$staple-horse$$;',
      'ALTER ROLE app PASSWORD $pw$staple horse$pw$;',
    ].map((line): [string, string] => ['sql', `UPDATE u SET token = @token;\n${line}`]),
  ])('withholds a file of %s that does not read to its end: %j', (extension, line) => {
    expect(copy(`a.${extension}`, fileOf(extension, line))).toBe(WITHHELD_FILE);
  });

  it.each<[string, string, string]>([
    ['gd', 'func a(token: int):\n\tvar x = %"Panel"', '%"Panel"'],
    ['gd', 'func a(token: int):\n\treturn %"Panel".text', 'return %"Panel".text'],
    ['gd', 'func a(token: int):\n\tvar x = load("res://ui/panel.tscn")', '"res://ui/panel.tscn"'],
    ['lua', 'local token = f(x)\n-- https://a.jp // b\nlocal u = "https://a.jp"', 'local u ='],
    [
      'sql',
      "UPDATE u SET token = @token;\nCREATE USER a IDENTIFIED BY 'x y z';\nSELECT id FROM t\nCONNECT BY PRIOR id = up;",
      'CONNECT BY PRIOR id = up;',
    ],
    [
      'sql',
      'UPDATE u SET token = @token;\nCREATE FUNCTION f() RETURNS int AS $$ SELECT total FROM t $$;',
      'AS $$ SELECT total FROM t $$;',
    ],
  ])('still shows the code of a file of %s with %j', (extension, line, kept) => {
    expect(copy(`a.${extension}`, fileOf(extension, line))).toContain(kept);
  });

  it('stops at the first part of an asset that does not read', () => {
    const part = (text: string, index: number): string => `--- !u!1 &${index}\nx: ${text}\n`;
    for (const broken of ['&a '.repeat(40_000), `[${','.repeat(120_000)}]`]) {
      const text = `token: {fileID: 1}\n${Array.from({ length: 24 }, (_, index) => part(broken, index)).join('')}`;
      const started = performance.now();
      expect(copy('a.unity', text)).toBe(WITHHELD_FILE);
      expect(performance.now() - started).toBeLessThan(12_000);
    }
  });

  it.each([
    'token = f(x)\n',
    '-- token = f(x)\n',
    'token = ((((',
    '--[[',
    '"token: ".. ',
    'token := f("\n',
    'token := ',
    '["token"] == "a1b2" ',
    '?>',
    '"',
  ])(
    'is bounded for 512 KB of %j',
    (part) => {
      const text = `token = a.token\n${part.repeat(Math.ceil((1 << 19) / part.length))}`;
      for (const path of ['a.gd', 'a.lua', 'a.php']) {
        const started = performance.now();
        copy(path, text);
        expect(performance.now() - started).toBeLessThan(6_000);
      }
      // Three files, each within its own limit.
    },
    20_000,
  );
});
