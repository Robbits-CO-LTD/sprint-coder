<div align="center">
  <img src="apps/desktop/assets/sprint-coder-icon-master-v1.png" alt="Sprint Coder logo" width="112" />

# Sprint Coder

### 頼んだ事を、AIのチームが手分けして進める

**ゲームにボス戦を足す。会社の資料をまとめる。**<br />
頼んだ後は、仕事が進む様子をグラフで眺めて、できた物を確かめるだけです。

[![CI](https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml/badge.svg)](https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/Robbits-CO-LTD/sprint-coder?include_prereleases&logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/releases)
[![GitHub downloads](https://img.shields.io/github/downloads/Robbits-CO-LTD/sprint-coder/total?logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/releases)
[![GitHub stars](https://img.shields.io/github/stars/Robbits-CO-LTD/sprint-coder?style=flat&logo=github)](https://github.com/Robbits-CO-LTD/sprint-coder/stargazers)
[![License: PolyForm Perimeter 1.0.1](https://img.shields.io/badge/license-PolyForm_Perimeter_1.0.1-2ea44f.svg)](LICENSE)

[ダウンロード](https://github.com/Robbits-CO-LTD/sprint-coder/releases/latest) · [公式サイト](https://sprintcoder.yuseilab.com/) · [始め方](#始め方3手) · [安全の考え方](#安全の考え方) · [よくある質問](#よくある質問) · [開発する人へ](#開発する人へ)

</div>

<p align="center">
  <img src="docs/images/readme-hero.jpg" alt="進行画面。依頼がまとめ役から3人の担当に分かれ、終わった担当から報告が戻る様子が線でつながっている" width="820" />
</p>

## 何が片付く道具か

Sprint Coder（スプリントコーダー）は、自分のPCの中のフォルダーでAIに仕事を任せる、macOSとWindowsのデスクトップアプリです。AIはそのフォルダーのファイルを読み、書きかえ、コマンドを動かして確かめます。仕事が大きい時は、まとめ役のAIが仕事を分け、何人かの担当のAIに任せて、結果をまとめます。

たとえば、こう頼めます。

- **ゲームを作っている人** — 「このゲームに、体力が半分になると動きが変わるボス戦を足して。足したら動かして確かめて」
- **会社で使う人** — 「このフォルダーの議事録を読んで、決まった事と宿題を1つの文書にまとめて」
- **引き継いだばかりの人** — 「このリポジトリの構成と、主な処理の流れを調べて、要点をまとめて」

Sprint Coder is a source-available, local-first desktop app for macOS and Windows. Describe the job, and a team of AI agents splits it up and works on it in your local folder.

> [!WARNING]
> AIが実際にファイルを書きかえ、コマンドを動かします。大事なフォルダーでは、変わったファイルを確かめながら使ってください。版ごとの対応状況と既知の制約は[Releaseの説明](https://github.com/Robbits-CO-LTD/sprint-coder/releases/latest)にあります。

## 始め方（3手）

1. **入れる** — [GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases/latest)から、Windows（x64）はインストーラーの`.exe`、macOS（Appleシリコン）は`.dmg`を取って開きます。Windows版はコード署名をしていないため、「WindowsによってPCが保護されました」という警告が出る事があります。このページから取ったファイルだと確かめて、「詳細情報」→「実行」で進めます。macOS版は署名とAppleの公証を済ませています。
2. **AIにつなぐ** — 初めて開くとセットアップの画面が出ます。Codex CLIはアプリに付いているので、画面に出るコマンドでログインすれば使えます。Claude Code、Grok、各社のAPI、PCの中で動くモデル（Ollamaなど）も選べます。
3. **頼む** — 作業するフォルダーを選び、「何を任せますか」の画面で、やりたい事を書いて送ります。書き方に迷ったら、画面の「頼み方の例」を選べます。

<img src="docs/images/readme-start.jpg" alt="「何を任せますか」の画面。頼み方の例が4つと、入力欄がある" width="720" />

接続先によっては、その会社の利用料金がかかります。Sprint Coder自体は、通常の個人利用・社内業務利用ならライセンス料なしで使えます（条件は[License](#license)）。ソースから動かす手順は[開発する人へ](#開発する人へ)にあります。

## 作業中に見える物

Teamで仕事が始まると、最初に**進行画面**が開きます（文を書いている途中は開きません）。会話を読みたい時は「会話に戻る」、もう一度見たい時は上の「進行画面」を押します。主役は「仕事のつながり」のグラフです。

- どの仕事を、どの担当が進めているか。どれが終わり、どれが前の仕事を待っているか。
- 止まっている所と、その理由（承認待ち、再開待ち、反応なし、失敗など）。
- 終わった後は、変わったファイル、実行したコマンド、届いた報告。

画面に出すのは、実際に記録された事だけです。完成までの残り時間や進み具合の％のような、根拠のない数字は出しません。

<img src="docs/images/readme-stage-done.jpg" alt="終わった後の進行画面。かかった時間、担当ごとの変わったファイル、実行したコマンドが並ぶ" width="720" />

## 止まらない工夫

長い仕事を任せて席を離れても、戻った時に進んでいるようにしています。

- **時間で打ち切らない** — Codex・Claude・Grokで動いている作業には、合計時間の上限を既定では付けていません。しばらく反応が無い時は、画面で知らせます。
- **担当が終わると、続きが自動で始まる** — 次に話しかけるのを待たずに、まとめ役が結果を確かめて続きを進めます（その分のAIの利用量もかかります）。「設定 → Team」の「担当の作業が終わったら、自動で続ける」で切れます。
- **途中で終わっても、続きから** — 失敗・中断・停止で終わった作業には「続きから再開」が出ます。アプリを閉じて開き直した後も、担当の作業を続きから再開できます。
- **承認で止まりにくい** — はじめは「自動モード」です。作業フォルダーの中のファイルの読み書きと、囲いの中で動くコマンドは、確認なしで進みます。承認カードに返事が無い時は、10分（AIからの質問は5分）で閉じ、許可はしないまま別のやり方で続けます（「確認する」モードでは返事を待ちます）。

それでも止まる時があります。

- 使う量が上限に届いた時と、同じ操作を繰り返した時。ここまでの変更は残り、画面の「上げて続ける」や「続ける」で再開できます。
- 各社のAPIやPCの中のモデルにつないだ時は、反応が45〜120秒ほど途切れると、その回が終わります。「続きから再開」で続けられます。
- 同じく各社のAPIやPCの中のモデルでは、AIが道具を使うやり取りが32回に達すると、その回が終わります（担当を待つだけの回は数えません）。大きな仕事は「続きから再開」で続けてください。
- 自動の続きは、停止した後とアプリを開き直した後は「続ける」を押すまで始まりません。何回も続いた時や、失敗した時も止まります。
- 前の版で作ったTeamには、時間の上限が残っています。Team画面の「新しい数え方に切り替える」で、使う量で数える形に変えられます。

止めたい時は、いつでもStopで止められます。

## 安全の考え方

確認を減らす代わりに、AIが触れる範囲を先に決めています。

- **囲いの中で動かす** — 自動モードのコマンドは、OSの囲い（サンドボックス）の中で動きます。`~/.ssh`などの認証情報は読めません。囲いの外で動かす時は、AIが中身を審査します。頼んだ作業ならそのまま進み、頼んでいない公開・送信・削除は実行しません。取り消せない操作・お金・認証情報に関わる時は、あなたに聞きます。AIの判断は間違う事があります。承認カードは、デスクトップ操作や、作業フォルダーの外の守られた場所を読む時にも出る事があります。Windowsでは、囲いの中だと動かない道具があります（開発サーバーへの接続など）。
- **秘密らしい値は伏せる** — 自動モードでは、秘密らしいファイルは値を伏せた写しをAIに渡すか、中身を渡しません。ただし伏せ方は完全ではなく、コマンドの出力などに値が残る事があります。大事な鍵やパスワードは、作業フォルダーに置かないでください。
- **モードは3つ** — 入力欄の盾のボタンで「確認する」「自動モード」「フルアクセス」を選べます。フルアクセスは、コマンドを囲いの外で確認なしに動かすので、信頼できる作業の時だけ選んでください。
- **履歴はPCの中** — 仕事の履歴、設定、実行の状態は、自分のPCの中に保存します。ただし、クラウドのAIを選んだ時は、答えを作るのに要る文とファイルの中身が、その接続先へ送られます。外へ送りたくない時は、PCの中で動くモデルを選んでください。
- **決まりを書ける** — 読ませないファイルや、動かさせないコマンドを、設定ファイルに書けます。

細かい動きは下の折りたたみと、[Security Checklist](docs/SECURITY_CHECKLIST.md)にあります。

<details>
<summary><strong>AIに許可するファイルとコマンド（3つのモードと権限ルール）</strong></summary>

初めて使うときは「自動モード」で始まります。チャット入力欄の盾のボタンで「確認する」「自動モード」「フルアクセス」を選べます。すでに選んだモードは保持されます。

自動モードでは、作業フォルダー内のファイルの読み書きと、サンドボックス（OSの囲い）の中で動くコマンドを確認なしで進めます。`npm install`、テスト、ビルド、`git commit` などはそのまま動きます。コマンドは作業フォルダー、一時フォルダー、パッケージのキャッシュに書き込めて、外部とも通信できます。`~/.ssh` などの認証情報は読めません。囲いの外で実行するときは、AIが審査します。頼んだ作業のコマンドはそのまま動き、頼んでいない公開・送信・削除・設定の変更は実行せず、別のやり方を探します。頼んだ事でも、取り消せない操作・お金・認証情報に関わる物は承認カードで聞きます。AIの判断は間違う事があるので、1つずつ自分で確かめたい時は「確認する」を選んでください。自動モードとフルアクセスでは、承認カードに10分（AIからの質問は5分）返事がないと閉じ、許可しないまま別のやり方で進めます。「確認する」では返事を待ちます。

フルアクセスでは、コマンドを囲いの外で確認なしに実行します。あなたが読み書きできるすべてのファイルに触れられるので、信頼できる作業で選んでください。Windowsの自動モードには、囲いの制限で動かない機能（囲いの中のサーバーへの接続、子のプログラムの出力をNodeで受け取る処理、ホームの下に入れたPythonやCargoをshellの行から使うことなど）があります。Node.jsのフォルダーが囲いの中から読めないPCでは、Nodeとnpmの写し（約100MB）をSprint Coderのデータのフォルダーに置いて使います。元のNode.jsは変えません。Linuxではコマンドごとに確認します。

「確認する」「自動モード」「フルアクセス」のいずれでも、次の3か所に権限ルールを書けます。

| 適用先                         | 保存場所                                               |
| ------------------------------ | ------------------------------------------------------ |
| このPCの自分の全プロジェクト   | `~/.sprint-coder/settings.json`                        |
| このプロジェクトを使うメンバー | プロジェクト直下の `.sprint-coder/settings.json`       |
| このプロジェクトの自分だけ     | プロジェクト直下の `.sprint-coder/settings.local.json` |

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

</details>

<details>
<summary><strong>AIに毎回読んでほしい指示</strong></summary>

全プロジェクトに共通する指示は、起動時に用意される `~/.sprint-coder/SprintCoder.md` に書きます。たとえば「説明は日本語で、テスト結果を最後にまとめてください」と書くと、ほかのプロジェクトでも同じ指示を使えます。プロジェクト固有の開発手順や規約は、作業フォルダーの `CLAUDE.md` と `AGENTS.md` に書きます。両方あれば両方を読みます。

これらの指示はAIに渡す文脈に含まれます。クラウドの接続先を選ぶと、その接続先にも指示の本文が渡ります。ファイルやコマンドの許可・禁止は権限設定のJSONで指定します。

</details>

<details>
<summary><strong>API keyと実行の守り方（技術的な説明）</strong></summary>

Local-firstは、Task履歴、設定、実行状態を端末内で管理するという意味です。クラウドProviderを選んだTurnでは、生成に必要なpromptやcontextが選択先へ送信されます。完全にオフラインで使う場合は、Mock RuntimeまたはローカルLLMを選択してください。

- API keyは送信後にRendererから消去し、Main processがElectron `safeStorage`で端末内へ保存します。
- Rendererはsandbox / context isolationを有効にし、Node.js APIを直接公開しません。
- Workspace操作とProviderへのegressは、Taskの権限設定と監査対象になります。
- Codex / Claude / APIのTool Useは共通Managed Harnessを通り、ファイル操作、command sandbox、承認、監査を同じ契約で扱います。
- OS sandbox probeに失敗した環境ではcommand toolを公開しません。

詳しい設計と確認項目は[Security Checklist](docs/SECURITY_CHECKLIST.md)を参照してください。

</details>

## 対応OSと、つなげるAI

| OS                     | 配布物                                 |
| ---------------------- | -------------------------------------- |
| Windows（x64）         | インストーラー（`.exe`）、portable ZIP |
| macOS（Appleシリコン） | DMG                                    |

Linux版の配布は終了しました。公開中の配布物は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)で確認できます。

| 種別          | 対応先                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------ |
| 組み込みCLI   | Codex CLI、Claude Code CLI、Grok CLI                                                       |
| 公式API       | OpenAI、Anthropic、Google Gemini、xAI、OpenRouter                                          |
| OpenAI互換API | Mistral、DeepSeek、Groq、Moonshot AI、MiniMax、Zhipu AI、NVIDIA NIM、Cloudflare Workers AI |
| ローカルLLM   | Ollama、LM Studio、LocalAI                                                                 |
| 開発・評価    | Mock Runtime                                                                               |

<details>
<summary><strong>付属のCodex CLIと、その更新</strong></summary>

Sprint CoderにはCodex CLIが付属しています。通常のタスク、タイトル生成、AIチームで同じ配布版を使い、端末のCodexログインを引き継ぎます。初めて使う場合はセットアップ画面に表示されるコマンドでログインしてください。Claude Codeなどは端末にインストール済みのCLIを使います。外部APIは「設定 → モデルと接続」から追加・検証します。利用可能なモデルや機能は接続先によって異なり、外部APIには各Providerの料金が発生する場合があります。

配布版は起動時に `registry.npmjs.org` で `@openai/codex` の最新安定版を確認します。新しい版があればOSとCPUに合うファイルを取得し、npmの署名とSHA-512を確認してアプリのデータフォルダーに保存します。この確認で会話や認証情報を送ることはありません。次回の起動時に再検証し、更新版でモデル一覧を取得できない場合は同梱版を使います。端末に別途インストールしたCLIは更新しません。開発版は `npm ci` で取得した固定版を使います。

</details>

## ほかにできる事

- **1人のAIから始めて、Teamへ** — 1対1の会話を、同じ履歴のまま、まとめ役（Leader）と担当（Worker）のTeamへ切り替えられます。
- **仕事ごとにモデルを選ぶ** — 付属のCLI、公式API、OpenAI互換API、PCの中のモデルを、1つの選択欄から選べます。
- **サイドチャット** — `Ctrl+;`（Macでは `⌘;`）か `/side` で、メインの会話を選択中のモデルに渡して別の相談ができます。記録はアプリの終了まで残り、確認して送った助言だけがメインに入ります。
- **Skill** — 内蔵のSkillと、Skill Creatorで作ったSkillを、ChatやTeamに足せます。詳しくは[Skillガイド](docs/skills.md)にあります。
- **デスクトップアプリの操作** — AIが、起動中のアプリの画面を見て操作できます（下の折りたたみ）。

<details>
<summary><strong>デスクトップアプリの操作</strong></summary>

Sprint CoderのAIは、起動中のデスクトップアプリを見て操作できます。Windows（x64）とmacOS（Appleシリコン）で使えます。macOSでは、システム設定で「アクセシビリティ」の許可が必要で、画面の撮影には「画面収録」の許可も要ります（アプリの設定の「デスクトップ操作の権限」で確かめられます）。操作の道具はアプリに同梱しているので、入れる必要はありません。同梱の実行ファイルは、このrepoに取り込んだソースからbuildしたもので、build（と署名）の時に記録した中身（SHA-256）と違えば使いません。同梱している第三者の部品のライセンスは[License](#license)の節にあります。

書き込みのできるAIが通常のコマンドとして実行するので、コマンドの承認とStopがそのまま効きます。他のアプリの窓が見えるよう、この実行ファイルだけはコマンドの囲い（sandbox）の外で動きます。そのため、説明書の表示や状態の確認のように、ほかのアプリにも画面にも触れないコマンドは確認なしで実行し、画面を読む・操作するコマンドは、アクセスの設定が「確認する」「自動モード」の時は承認カードで確かめ、カードで許可した時だけ囲いの外で動きます（「Task中許可」は、まったく同じコマンドにだけ効きます）。アクセスの設定が「フルアクセス」の時は、画面を読む・押す・入力する・アプリを起動するコマンドも、カードを出さずに実行します（2026-11-15 の決定。それまでは、フルアクセスでも毎回カードで確かめていました）。アクセスの設定がコマンドを許さない時は、どちらも実行しません。キー入力はどの窓にも届くので、安全の境界は、確認する・自動モードではこのカード、フルアクセスではその設定を選ぶことです。どの設定でも、明らかに危ない形（ファイルを読み書きする option、`launch` の `--arg`・`--env`・`--cwd`、クリップボードの読み取り、端末・shell・設定の道具の起動など）は補助として拒否します。

</details>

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

macOSとWindowsを対象にしています。Linux版の配布は終了しました。ソースからの起動手順は[開発する人へ](#開発する人へ)、現在公開中のビルド済み配布物は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)で確認できます。

## 開発する人へ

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

### 試験と確認

```bash
npm ci
npm start
```

| コマンド                      | 内容                                  |
| ----------------------------- | ------------------------------------- |
| `npm run typecheck`           | 全workspaceのTypeScriptを検査         |
| `npm run lint`                | ESLintを実行                          |
| `npm run format:check`        | Prettierによる形式チェック            |
| `npm test`                    | Vitestのunit / integration testを実行 |
| `npm run test:provider-smoke` | opt-inの実Provider smoke testを実行   |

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

ウィザード付きインストーラーは`apps/desktop/out/make/squirrel.windows/x64/Sprint-Coder-Installer-<version>.exe`、portable ZIPは`apps/desktop/out/make/zip/win32/x64/`へ出力されます。公開しているWindows版と同じく、手元のbuildは未署名のため、Windowsから警告が表示される場合があります。配布の手順は[release workflow](.github/workflows/release-beta.yml)と[設計資料](docs/PRODUCT_AND_TECHNICAL_DESIGN.md)を確認してください。

</details>

<details>
<summary><strong>技術アーキテクチャ</strong></summary>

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

</details>

<details>
<summary><strong>診断ログ</strong></summary>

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

</details>

<details>
<summary><strong>配布状態</strong></summary>

- versionはSemVerで管理します。`v*.*.*`のtagをpushすると、[Release workflow](.github/workflows/release-beta.yml)が全部の試験を通した後に配布物を作り、下書きのGitHub Releaseに添付します。
- Windows（x64）のインストーラー、portable ZIP、更新用の配布物は、コード署名していません。
- macOS（Appleシリコン）のDMGと更新用ZIPは、Developer IDで署名し、Appleの公証（notarization）を受けています。
- 公開済みの配布物は[GitHub Releases](https://github.com/Robbits-CO-LTD/sprint-coder/releases)で確認できます。

</details>

### 設計資料

- [プロダクト・詳細設計書](docs/PRODUCT_AND_TECHNICAL_DESIGN.md)
- [Team v2・Multi-Provider改訂計画](docs/plan/team-v2/README.md)
- [参照Agentアーキテクチャ分析](docs/REFERENCE_AGENT_ARCHITECTURE.md)
- [Security Checklist](docs/SECURITY_CHECKLIST.md)
- [アクセシビリティ監査](docs/A11Y_AUDIT.md)
- [実装計画](tasks/IMPLEMENTATION_PLAN.md)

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
