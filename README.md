<div align="center">
  <img src="apps/desktop/assets/sprint-coder-icon-master-v1.png" alt="Sprint Coder logo" width="112" />

# Sprint Coder

### AIを使うから、AIチームを動かすへ。

**Chat、コーディング、複数AIへの仕事の分担を、ひとつのTaskに。**<br />
Local-first desktop AI coding workspace for multi-agent software development.

[![CI](https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml/badge.svg)](https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/Robbits-CO-LTD/sprint-coder?include_prereleases&logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/releases)
[![GitHub downloads](https://img.shields.io/github/downloads/Robbits-CO-LTD/sprint-coder/total?logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/releases)
[![GitHub stars](https://img.shields.io/github/stars/Robbits-CO-LTD/sprint-coder?style=flat&logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/stargazers)
[![License: PolyForm Perimeter 1.0.1](https://img.shields.io/badge/license-PolyForm_Perimeter_1.0.1-2ea44f.svg)](LICENSE)

[公式サイト](https://sprintcoder.yuseilab.com/) · [ダウンロード](https://github.com/Robbits-CO-LTD/sprint-coder/releases) · [3分で起動](#3分で起動) · [セキュリティ](#local-firstとセキュリティ) · [FAQ](#よくある質問) · [設計資料](#設計資料)

</div>

![Sprint CoderでAIチームに調査・実装・レビューを分担している画面](docs/assets/readme/sprint-coder-team.png)

## Sprint Coderとは

Sprint Coder（スプリントコーダー）は、**AIコーディングアシスタント、マルチエージェント実行、ローカルの開発環境**を一つにまとめる、local-firstなソース公開型のデスクトップアプリです。Codex CLI、Claude Code CLI、OpenAI、Anthropic、Google Gemini、xAI、OllamaなどからTaskごとにモデルを選び、必要になった瞬間だけ、同じ会話をLeaderと複数WorkerのAI Teamへ切り替えられます。

Sprint Coder is a source-available, local-first desktop AI coding workspace that brings Codex CLI, Claude Code, Gemini, cloud APIs, local LLMs, and multi-agent software development into one Task.

> [!WARNING]
> 最新の正式版は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases/latest)から入手できます。機能ごとの対応状況と既知の制約はReleaseの説明をご確認ください。重要なリポジトリでは、差分と承認内容を確認しながら利用してください。

## なぜSprint Coderなのか

AIモデルが増えても、開発が自動的に速くなるわけではありません。人が複数のチャットを開き、前提を説明し直し、結果を集めて整合性を確認している限り、ボトルネックは人のままです。

Sprint Coderは、一人のAIとの対話を入口に、仕事が大きくなったときだけ役割を持つAI Teamへ展開します。Leaderが調査・実装・レビューなどをWorkerへ分担し、進行と成果を同じTaskへ戻します。

| 経営・組織の課題                   | Sprint Coderが変えること                               |
| ---------------------------------- | ------------------------------------------------------ |
| AI活用が個人のチャット技術に閉じる | Task、Team、実行履歴を共通の仕事単位にする             |
| 調査・実装・レビューが直列になる   | Leaderが複数Workerへ役割分担し、並列化する             |
| 特定ベンダーへの依存が強くなる     | CLI、公式API、OpenAI互換API、ローカルLLMを選べる       |
| AIが何を実行したか追いにくい       | ファイル差分、コマンド、承認、Workerの活動を画面に残す |
| 機密性と利便性の判断が曖昧になる   | Task単位のAccess設定とProvider選択で境界を明示する     |

## 一人で始め、Teamで加速する

1. **Chat** — 相談、設計、実装依頼を一人のAIから始める。
2. **Workspace** — ファイル編集、差分確認、コマンド実行を同じ画面で扱う。
3. **Team** — 仕事が大きくなったら、会話を維持したままLeaderとWorkerへ展開する。
4. **Control** — 進行、reasoning、context、承認待ち、Workerの成果を追跡する。
5. **Resume** — TaskとTeamの状態をローカルに保存し、再起動後も続きから再開する。

![Sprint CoderのローカルファーストなAIコーディング画面](docs/assets/readme/sprint-coder-workspace.png)

## 主な機能

- **ChatからTeamへ** — 1対1の会話を、同じTask・履歴のままLeaderと複数WorkerのTeamへ切り替えられます。
- **Multi-agent orchestration** — LeaderがWorkerの雇用、指示、停止、再開、成果統合を担当します。
- **Model / ProviderをTaskごとに選択** — 組み込みCLI、公式API、OpenAI互換API、ローカルLLMを一つのモデルピッカーから利用できます。
- **Local-firstな履歴** — Task、Message、Turn、Teamの状態を端末内へ保存します。
- **Managed workspace tools** — ファイル変更、差分、コマンド、承認履歴を画面で追跡します。
- **Access control** — `確認する` / `自動` / `フルアクセス`を入口に、実行範囲をTask単位で制御します。
- **Skill対応** — Sprint Coder内蔵SkillとSkill Creatorで作成したSkillをChatやTeamへ追加できます。Portable／Codex Native／Claude Nativeの互換性を確認し、未対応機能は黙って無視せず停止します。Codex実行では選択した管理コピーだけを隔離rootから渡し、隔離を確認できないCLIではTurnを開始しません。詳しくは[Skillガイド](docs/skills.md)を参照してください。

## 対応Runtime / Provider

| 種別          | 対応先                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------ |
| 組み込みCLI   | Codex CLI、Claude Code CLI                                                                 |
| 公式API       | OpenAI、Anthropic、Google Gemini、xAI、OpenRouter                                          |
| OpenAI互換API | Mistral、DeepSeek、Groq、Moonshot AI、MiniMax、Zhipu AI、NVIDIA NIM、Cloudflare Workers AI |
| ローカルLLM   | Ollama、LM Studio、LocalAI                                                                 |
| 開発・評価    | Mock Runtime                                                                               |

Sprint CoderにはCodex CLIが付属しています。通常のタスク、タイトル生成、AIチームで同じ配布版を使い、端末のCodexログインを引き継ぎます。初めて使う場合はセットアップ画面に表示されるコマンドでログインしてください。Claude Codeなどは端末にインストール済みのCLIを使います。外部APIは「設定 → モデルと接続」から追加・検証します。利用可能なモデルや機能は接続先によって異なり、外部APIには各Providerの料金が発生する場合があります。

配布版は起動時に `registry.npmjs.org` で `@openai/codex` の最新安定版を確認します。新しい版があればOSとCPUに合うファイルを取得し、npmの署名とSHA-512を確認してアプリのデータフォルダーに保存します。この確認で会話や認証情報を送ることはありません。次回の起動時に再検証し、更新版でモデル一覧を取得できない場合は同梱版を使います。端末に別途インストールしたCLIは更新しません。開発版は `npm ci` で取得した固定版を使います。

## 3分で起動

### 必要なもの

- macOS、またはWindows
- [Node.js 22](https://nodejs.org/) とnpm
- Git
- 実AIを使う場合は、Codexへのログイン、認証済みのClaude Code CLI、または対応ProviderのAPI key

### ソースから起動

```bash
git clone https://github.com/Robbits-CO-LTD/sprint-coder.git
cd sprint-coder
nvm use
npm ci
npm start
```

`nvm`を使わない場合は、`node --version`が`v22.x`であることを確認してください。Provider未設定でもMock Runtimeで基本操作を試せます。ビルド済みartifactが公開されている場合は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)から取得できます。

macOSの配布版にはツール接続に使うNode.jsが同梱されます。macOSの配布用パッケージをソースから作る場合は、対象アーキテクチャの[公式Node.js 22.23.3](https://nodejs.org/dist/v22.23.3/)を`LICENSE`付きで展開し、その`bin`を`PATH`の先頭に置いてから`npm run package --workspace @sprint-coder/desktop`を実行してください。

### 最初のTask

1. 「新規タスク」を作成する。
2. 必要に応じてProject / Workspaceを選択する。
3. Model、Effort、Accessを選ぶ。
4. メッセージを送り、ファイル変更やコマンドを確認する。
5. 並列化したくなったら「Team」を開き、Leaderへ目的を伝える。

### デスクトップアプリの操作

Sprint CoderのAIは、起動中のデスクトップアプリを見て操作できます。今はWindowsだけです。操作の道具はアプリに同梱しているので、入れる必要はありません。同梱の実行ファイルは、このrepoに取り込んだソースからbuildしたもので、build（と署名）の時に記録した中身（SHA-256）と違えば使いません。同梱している第三者の部品のライセンスは[License](#license)の節にあります。

書き込みのできるAIが通常のコマンドとして実行するので、コマンドの承認とStopがそのまま効きます。他のアプリの窓が見えるよう、この実行ファイルだけはコマンドの囲い（sandbox）の外で動きます。そのため、説明書の表示や状態の確認のように、ほかのアプリにも画面にも触れないコマンドは確認なしで実行し、画面を読む・操作するコマンドは、アクセスの設定が「確認する」「自動モード」の時は承認カードで確かめ、カードで許可した時だけ囲いの外で動きます（「Task中許可」は、まったく同じコマンドにだけ効きます）。アクセスの設定が「フルアクセス」の時は、画面を読む・押す・入力する・アプリを起動するコマンドも、カードを出さずに実行します（2026-11-15 の決定。それまでは、フルアクセスでも毎回カードで確かめていました）。アクセスの設定がコマンドを許さない時は、どちらも実行しません。キー入力はどの窓にも届くので、安全の境界は、確認する・自動モードではこのカード、フルアクセスではその設定を選ぶことです。どの設定でも、明らかに危ない形（ファイルを読み書きする option、`launch` の `--arg`・`--env`・`--cwd`、クリップボードの読み取り、端末・shell・設定の道具の起動など）は補助として拒否します。

## Local-firstとセキュリティ

Local-firstは、Task履歴、設定、実行状態を端末内で管理するという意味です。クラウドProviderを選んだTurnでは、生成に必要なpromptやcontextが選択先へ送信されます。完全にオフラインで使う場合は、Mock RuntimeまたはローカルLLMを選択してください。

- API keyは送信後にRendererから消去し、Main processがElectron `safeStorage`で端末内へ保存します。
- Rendererはsandbox / context isolationを有効にし、Node.js APIを直接公開しません。
- Workspace操作とProviderへのegressは、Taskの権限設定と監査対象になります。
- Codex / Claude / APIのTool Useは共通Managed Harnessを通り、ファイル操作、command sandbox、承認、監査を同じ契約で扱います。
- OS sandbox probeに失敗した環境ではcommand toolを公開しません。

詳しい設計と確認項目は[Security Checklist](docs/SECURITY_CHECKLIST.md)を参照してください。

### AIに許可するファイルとコマンド

初めて使うときは「自動モード」で始まります。チャット入力欄の盾のボタンで「確認する」「自動モード」「フルアクセス」を選べます。すでに選んだモードは保持されます。

自動モードでは、作業フォルダー内のファイルの読み書きと、サンドボックス（OSの囲い）の中で動くコマンドを確認なしで進めます。`npm install`、テスト、ビルド、`git commit` などはそのまま動きます。コマンドは作業フォルダー、一時フォルダー、パッケージのキャッシュに書き込めて、外部とも通信できます。`~/.ssh` などの認証情報は読めません。囲いの外で実行する必要があるときだけ、承認カードが1件ずつ表示されます。

フルアクセスでは、コマンドを囲いの外で確認なしに実行します。あなたが読み書きできるすべてのファイルに触れられるので、信頼できる作業で選んでください。Windowsの自動モードには、囲いの制限で動かない機能（囲いの中のサーバーへの接続、子のプログラムの出力をNodeで受け取る処理、ホームの下に入れたPythonやCargoをshellの行から使うことなど）があります。Node.jsのフォルダーが囲いの中から読めないPCでは、Nodeとnpmの写し（約100MB）をSprint Coderのデータのフォルダーに置いて使います。元のNode.jsは変えません。Linuxではコマンドごとに確認します。

「確認する」「自動モード」「フルアクセス」のいずれでも、次の3か所に権限ルールを書けます。

| 適用先 | 保存場所 |
| --- | --- |
| このPCの自分の全プロジェクト | `~/.sprint-coder/settings.json` |
| このプロジェクトを使うメンバー | プロジェクト直下の `.sprint-coder/settings.json` |
| このプロジェクトの自分だけ | プロジェクト直下の `.sprint-coder/settings.local.json` |

`~` は自分のホームフォルダーです。Windowsではエクスプローラーのアドレス欄に `%USERPROFILE%\.sprint-coder` と入力すると全体設定を開けます。Sprint Coderは初回起動時に全体設定を用意します。プロジェクトの設定ファイルは必要なときに作成し、共有する設定をGitに登録してください。個人用ファイルをコミットしないよう、利用先の `.gitignore` に `.sprint-coder/settings.local.json` を追加してください。

```json
{
  "permissions": {
    "allow": ["Read(src/**)", "Bash(git status)"],
    "deny": ["Read(**/.env)", "Edit(config/production.json)", "Bash(git push *)"]
  }
}
```

盾のボタンから「権限ルールを確認」を選び、表示された内容を適用します。全体の許可は一度確認すると他のプロジェクトでも使えます。3つのファイルのルールを合わせ、同じ操作で許可と禁止が重なると禁止を優先します。新しい禁止はすぐに効きます。変更した範囲の許可は再確認するまで停止し、以前に確認した禁止も有効です。

- `Read(src/**)` は `src` 以下のファイル読み取り、`Edit(config/production.json)` は指定ファイルの編集に一致します。パスはプロジェクト内のフォルダーを起点に、Windowsでも `/` 区切りで書きます。
- `Bash(git status)` は引数まで一致するコマンド、`Bash(git push *)` は `git push` とその後に追加の引数がある呼び出しに一致します。許可しても、Sprint Coderの保護対象やOSの実行制限は引き続き適用されます。
- ファイル操作とコマンドは別々に判定します。たとえば `Read(**/.env)` を禁止しても、許可したテストプログラム自身は、OSが許す範囲で `.env` を読むことができます。
- 設定に一致しない操作は選択中のモードに従います。`allow` に載せたものだけを確認なしで実行したい場合は「確認する」を選んでください。

### AIに毎回読んでほしい指示

全プロジェクトに共通する指示は、起動時に用意される `~/.sprint-coder/SprintCoder.md` に書きます。たとえば「説明は日本語で、テスト結果を最後にまとめてください」と書くと、ほかのプロジェクトでも同じ指示を使えます。プロジェクト固有の開発手順や規約は、作業フォルダーの `CLAUDE.md` と `AGENTS.md` に書きます。両方あれば両方を読みます。

これらの指示はAIに渡す文脈に含まれます。クラウドの接続先を選ぶと、その接続先にも指示の本文が渡ります。ファイルやコマンドの許可・禁止は権限設定のJSONで指定します。

## 技術アーキテクチャ

```text
React Renderer
    │ typed IPC
Electron Main ── Task / Team / Permission / Audit
    │
Runtime Host ─── Codex CLI / Claude Code CLI / Provider APIs / Local LLM
    │
Managed Harness ─ File tools / Command sandbox / Approval
    │
Local Workspace + SQLite state
```

主な構成:

```text
apps/desktop/       Electron Main / Preload / React Renderer / Runtime Host
packages/contracts/ IPC・永続化・Provider間で共有するschemaと型
packages/domain/    権限、Tool、Turnなどのpure domain logic
docs/testing/computer-use/  UI・E2EのComputer Use検証チェックリスト
docs/               プロダクト、設計、セキュリティ、計画
tasks/              実装計画と設計レビュー記録
```

## 診断ログ

起動失敗、Main processの未処理エラー、RendererやElectron子processの異常終了は、promptやresponse本文を含まないJSON Linesログへ記録します。

| OS            | 保存先                             |
| ------------- | ---------------------------------- |
| macOS / Linux | `~/.sprintcoder/logs/`             |
| Windows       | `%USERPROFILE%\.sprintcoder\logs\` |

```text
.sprintcoder/logs/
├── system/system.jsonl
├── chat/<taskId>.jsonl
└── team/<teamId>.jsonl
```

各streamは5MBで1世代ローテーションします。prompt、response、Teamメッセージ本文、環境変数全体は診断ログへ保存しません。既知のcredential形式やsecret項目は保存前に秘匿化しますが、第三者へ共有する前には内容を確認してください。

## 開発

```bash
npm ci
npm start
```

| コマンド                      | 内容                                             |
| ----------------------------- | ------------------------------------------------ |
| `npm run typecheck`           | 全workspaceのTypeScriptを検査                    |
| `npm run lint`                | ESLintを実行                                     |
| `npm run format:check`        | Prettierによる形式チェック                       |
| `npm test`                    | Vitestのunit / integration testを実行            |
| `npm run test:provider-smoke` | opt-inの実Provider smoke testを実行              |

Windows x64でデスクトップ操作を`npm start`の開発版で使うには、先に`npm run build:desktop-control`を1回実行します（Rustのtoolchainが必要。約1分）。buildしていない開発版では、デスクトップ操作は無効のまま起動します。`npm run package` / `npm run make`は、このbuildを自動で行います。

macOS（Appleシリコン）の開発版でも、先に`npm run build:desktop-control`を1回実行します（rustupでRustのtoolchainを入れておく。版は`rust-toolchain.toml`で決まります）。Appleシリコンでは`npm run package` / `npm run make`もこの実行ファイルを入れるので、同じくRustのtoolchainが要ります。加えて、システム設定の「プライバシーとセキュリティ」で「アクセシビリティ」と「画面収録」を許可します。macOSは開発版を起動したアプリに許可を求めるので、`npm start`なら実行した端末やIDEを、Finderや`open`で起動したならElectronを許可します。許可が無いと、デスクトップ操作は権限が無いという結果で止まります。

UI・E2E・ユーザー操作は、開発エージェントのComputer Useで実アプリ・ブラウザを操作して確認します。[検証チェックリストと記録方法](docs/testing/computer-use/README.md)から変更に関係するケースを選びます。単体・結合テストはVitestを維持します。

通常の変更では対象test、typecheck、lintから実行します。CIのmacOS、Windowsでの型・単体・native・package検証と、Computer Useでの画面検証は別の証拠です。対象build・環境・操作・証拠と `PASS` / `FAIL` / `SKIP` / `BLOCKED` を記録し、Computer Useを利用できない場合は `BLOCKED` とします。shellは起動、fixture準備、ログ・ファイル照合に使えます。実Providerへの課金を伴う送信は明示された場合のみ実施します。

<details>
<summary><strong>Windowsインストーラーをローカルで作る</strong></summary>

Node.js 22、Python 3、Visual Studio 2022 Build Tools（「C++によるデスクトップ開発」）、Inno Setup 6を用意し、PowerShellで実行します。

```powershell
npm ci
node node_modules/electron/install.js
powershell -ExecutionPolicy Bypass -File apps/desktop/scripts/ensure-inno-setup.ps1
npm run make:windows
```

ウィザード付きインストーラーは`apps/desktop/out/make/squirrel.windows/x64/Sprint-Coder-Installer-<version>.exe`、portable ZIPは`apps/desktop/out/make/zip/win32/x64/`へ出力されます。手元のbuildは未署名のため、Windowsから警告が表示される場合があります。正式配布の署名要件は[release workflow](.github/workflows/release-beta.yml)と[設計資料](docs/PRODUCT_AND_TECHNICAL_DESIGN.md)を確認してください。

</details>

## 配布状態

- stable / beta versionをSemVerで管理し、betaには`-beta.N`を付けます。
- beta workflowはmacOSのDMG / 更新用ZIPを作り、GitHub prereleaseをDraftとして用意します。
- Windows installer / portable ZIP / Squirrel更新artifactはローカルでコード署名し、同じDraft Releaseへ添付します。
- macOS beta artifactは現時点ではad-hoc署名で、Apple notarizationには未対応です。
- 公開済みの配布物は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)で確認できます。

## 設計資料

- [プロダクト・詳細設計書](docs/PRODUCT_AND_TECHNICAL_DESIGN.md)
- [Team v2・Multi-Provider改訂計画](docs/plan/team-v2/README.md)
- [参照Agentアーキテクチャ分析](docs/REFERENCE_AGENT_ARCHITECTURE.md)
- [Security Checklist](docs/SECURITY_CHECKLIST.md)
- [アクセシビリティ監査](docs/A11Y_AUDIT.md)
- [実装計画](tasks/IMPLEMENTATION_PLAN.md)

## よくある質問

### Sprint Coderは何ができるアプリですか？

AIとのChat、ローカルWorkspaceのファイル編集とコマンド実行、差分・承認履歴の確認、複数AI Workerへの調査・実装・レビューの分担を、一つのTaskで扱えるAIコーディングデスクトップです。

### Codex CLIやClaude Codeとの違いは何ですか？

Codex CLIやClaude Codeを置き換えるものではありません。既存のCLI認証を利用しながら、クラウドAPIやローカルLLMも同じ画面から選択し、共通のManaged Harness、Access設定、Task履歴、AI Teamへ接続します。

### Google Geminiを使えますか？

はい。Google Gemini公式APIをProviderとして登録できます。OpenAI、Anthropic、xAI、OpenRouter、OpenAI互換API、Ollamaなどにも対応しています。利用可能なmodelとtool capabilityは接続先によって異なります。

### 無料で使えますか？

Sprint Coderは[PolyForm Perimeter 1.0.1](LICENSE)の条件に従い、通常の個人利用・社内業務利用をライセンス料なしで行えます。Sprint Coderを利用して競合製品・サービスを他者へ提供することは、有料・無料を問わず許可されません。接続するクラウドProviderやモデルによっては、別途API利用料金が発生します。

### コードや会話はローカルに保存されますか？

Task履歴、設定、実行状態は端末内に保存します。ただし、クラウドProviderを選んだTurnでは、生成に必要なpromptやcontextが選択先へ送信されます。完全にオフラインで使う場合はローカルLLMを選択してください。

### どのOSで動作しますか？

macOSとWindowsを対象にしています。Linux版の配布は終了しました。ソースからの起動手順は[3分で起動](#3分で起動)、現在公開中のビルド済み配布物は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)で確認できます。

## Contributing

Issue、改善提案、Pull Requestを歓迎します。大きな変更は、先にIssueで目的と範囲を共有してください。

## License

[PolyForm Perimeter License 1.0.1](LICENSE)

Sprint Coderはソース公開型（source-available）のソフトウェアです。OSIの定義するオープンソースではありません。通常の利用・改変は許可されますが、本ソフトウェアを利用して競合製品・サービスを他者へ提供することは、有料・無料を問わず許可されません。許諾範囲は[ライセンス原文](LICENSE)に従います。

この変更は、変更前にMITで公開された版・コードに対する既存の許諾を撤回しません。該当するMITの著作権表示・許諾文はLICENSE末尾に保持しています。同梱する第三者コード・フォント・ロゴなどは、それぞれのライセンスと利用条件に従います。デスクトップ操作の実行ファイルは、第三者のソース（Apache-2.0）を [apps/desktop/desktop-control](apps/desktop/desktop-control) に取り込んでbuildしたもので、アプリの中では `sprint-coder-desktop-control.exe` という名前で入れています。出典とライセンス全文は [docs/licenses/desktop-control-license.txt](docs/licenses/desktop-control-license.txt) にあり、アプリの resources にも入れています。変えたファイルの一覧は [VENDORED.md](apps/desktop/desktop-control/VENDORED.md) にあります。

画面の文字には、Geist（Vercel）、IBM Plex Sans JP（IBM）、PlemolJP Console（Yuko OTAWARA）の3つのフォントを同梱しています。3つとも [SIL Open Font License 1.1](https://openfontlicense.org/) で、ライセンス全文は [docs/licenses](docs/licenses) の `geist-ofl.txt`・`ibm-plex-sans-jp-ofl.txt`・`plemoljp-ofl.txt` にあり、アプリの resources と設定画面の「ライセンス」にも入れています。入手元・版・SHA-256・変換の手順は [apps/desktop/assets/fonts/SOURCES.txt](apps/desktop/assets/fonts/SOURCES.txt) にあります。

---

<div align="center">
  <strong>One Task. One Team. Ship with control.</strong><br />
  Sprint Coder — local-first multi-agent AI coding desktop app.<br />
  Developed, owned and managed by <a href="https://robbits.co.jp/">Robbits Inc.</a>
</div>
