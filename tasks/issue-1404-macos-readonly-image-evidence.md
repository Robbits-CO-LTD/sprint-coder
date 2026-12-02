# Issue #1404 の Apple Silicon 検証記録

[Issue #1404 の計画](https://github.com/Robbits-CO-LTD/sprint-coder/issues/1404#issuecomment-7267665674) の起動方式を、main `c9cb48cc` のサンドボックスランナーと Apple Silicon の使い捨て GitHub Actions 環境で検証した。試験コードは専用ブランチの `4cac5967`。環境は macOS 26.7.2、ビルド `25G332`、arm64。[検証コード](https://github.com/Robbits-CO-LTD/sprint-coder/tree/4cac596703c6eae75d37b36c47428665419bf9f0/.github/probes) · [実行ログ](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/46925684115/job/143619684166)

## 確認結果

| 確認             | 結果                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 保護された配置   | 管理者所有の読み取り専用ディスクを使用し、マウントとディスクの対応、実行ファイルのハッシュ、保護された親ディレクトリーを起動前後に確認。以前の `/private/var/run` 上の配置は親ディレクトリーがモード `0775` だったため、検査で止まった。 |
| サンドボックス   | 変更していない既存ランナーで、管理者権限のない試験ユーザーが合成プログラムを起動。試験用作業フォルダー内のファイル作成は成功し、外側の同じ操作は拒否された。                                                                             |
| Homebrew 版 `gh` | Homebrew 公開の SHA-256 と一致する配布物から arm64 の `gh` 2.105.0 を取り出した。同じバイト列を読み取り専用の配置から実行し、`gh --version` が終了コード 0 で成功した。                                                                  |
| 読み込まれた実体 | 診断用の別実行で、Apple のローダーが報告した `gh` の実行時 UUID `71F4F6E2-FAC8-3947-B415-6ED730C58AEE` が配布物と一致した。直接依存の4件を含む、観測された599件のライブラリーはすべて macOS のシステムパスだった。                       |

配布物の SHA-256 は `37b15d760c279e04215c5a6ec2b43e7a2cb2fc5b60158b58c2658ac81af90b9c`、実行ファイルは `ca6c859f0ff8a048a24130985ab058d407717035c07a8ede88c83d1d3f886193`。下準備で公開配布物を取得し、HFS+ の読み取り専用ディスクイメージ（UDRO）に配置した。実行には設定や認証情報のない試験用 HOME を渡した。通常の `--version` 実行とローダー診断を有効にした実行を分け、両方で同じバージョン表示を確認した。[ローダー診断の仕様](https://developer.apple.com/library/archive/documentation/DeveloperTools/Conceptual/DynamicLibraries/100-Articles/LoggingDynamicLoaderEvents.html)

## 読み取り専用ボリュームの解除と再確認

同じ macOS 26.7.2 環境で、管理者権限のない試験ユーザーから `hdiutil info -plist` を読み、保護されたイメージとマウント先が管理者側の観測と一致することを確認した。そのユーザーがイメージと合成実行ファイルを読み取り用に開いている間、使い捨ての試験ボリュームに対する管理者の通常のマウント解除は `EBUSY` を返した。既存のサンドボックスでの起動時と終了後に、開いたファイルとパスが同じファイル、デバイス、ファイルシステムを指した。[検証コード](https://github.com/Robbits-CO-LTD/sprint-coder/tree/3d13d4f6e1695b3ff620a8050aac59b304e9f959/.github/probes) · [実行ログ](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/46930899058)

この試験では最後に通常の方法でボリュームを解除し、合成実行ファイルの旧パスが使えなくなることを確認した。通常の解除を拒否できた根拠は使い捨ての試験ボリュームでの結果に限る。

追加試験では、同じ環境で公式の Homebrew 版 `gh` 2.105.0 とディスクイメージを管理者権限のない試験ユーザーが読み取り用に開き、既存サンドボックスでの直接実行とローダー診断を有効にした別実行が終わるまでその状態を維持した。両方の `gh --version` が成功し、開いたファイルとパスの対応、SHA-256、ローダーが報告した実行時 UUID が一致した。製品環境への配置と、通常のコマンド承認にこの照合を組み込む検証は保留。[検証コード](https://github.com/Robbits-CO-LTD/sprint-coder/tree/dbd94e2b08f9ede2ead7f67e5c4f21879b76312f/.github/probes) · [実行ログ](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/46932633804)

## Homebrew 版 Git の依存関係

公開 SHA-256 と一致した `arm64_tahoe` の配布物から、実行ファイルと直接依存する2つのライブラリーの Mach-O ロードコマンドを読み取った。対象のバイナリーは実行していない。

| ファイル                         | 配布物内の UUID                        | ロードコマンドで見つかった非 Apple の依存                                                                                                                                     |
| -------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git 2.56.1 `bin/git`             | `98b1bdcf-17b0-3f22-aff8-90745a26df0f` | `@@HOMEBREW_PREFIX@@/opt/pcre2/lib/libpcre2-8.0.dylib` と `@@HOMEBREW_PREFIX@@/opt/gettext/lib/libintl.8.dylib`。`LC_RPATH` にも `@@HOMEBREW_PREFIX@@/opt/pcre2/lib` がある。 |
| pcre2 10.49 `libpcre2-8.0.dylib` | `62682f15-fa68-3f00-94fe-37639b916371` | このファイルの依存は Apple 標準の `libSystem`。                                                                                                                               |
| gettext 1.0 `libintl.8.dylib`    | `d989156f-e9d3-3b0b-a4cc-d5a2ec16a5fb` | このファイルの依存は Apple 標準の `libiconv`、`CoreFoundation`、`CoreServices`、`libSystem`。                                                                                 |

Homebrew は配布物の置換記号をインストール時のパスに置き換える。従来の Apple Silicon 試験でも、インストール済み Git は `/opt/homebrew/opt` 配下の同じ2ファイルを絶対パスで参照した。Git の実行ファイルを今回の `/Library` 配下の試験イメージに移すだけでは、この2つの参照先を保護できない。表はこの版の静的なロードコマンドに基づく。Git 実行時の読み込みや、Git が別プロセスとして呼ぶプログラムは未確認。[Homebrew のパス置換](https://docs.brew.sh/Reproducible-Builds) · [Git](https://formulae.brew.sh/api/formula/git.json) · [pcre2](https://formulae.brew.sh/api/formula/pcre2.json) · [gettext](https://formulae.brew.sh/api/formula/gettext.json) · [インストール済み Git の実測](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/45560752276/job/139023609502)

Apple Silicon CI でも、インストール済みの Git と2つのライブラリーの UUID が表と一致することを確認した。`/opt/homebrew/opt` の参照先は対応する `/opt/homebrew/Cellar` 内のファイルだった。Git 本体の `LC_RPATH` は `/opt/homebrew/opt/pcre2/lib` を指していたため、起動時の検索範囲を保護済みと判定せず、実行検証は保留と記録した。[Git を起動せずに依存を調べた処理](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/46927770725/job/143627346558)

保護した配置で再試験する際に照合する、インストール済みファイルの SHA-256 は以下のとおり。先に確認した配布物の SHA-256 と照合する対象は異なる。

| インストール済みファイル             | SHA-256                                                            |
| ------------------------------------ | ------------------------------------------------------------------ |
| `git/2.56.1/bin/git`                 | `b5eaefb829ec3b61176f83ed7fddc333a9d92e762ec4e558f55baadc4314297d` |
| `pcre2/10.49/lib/libpcre2-8.0.dylib` | `c3adcd954967b7e92812831fe12c614a9ca2d12221e897a87ee379df2ac004fd` |
| `gettext/1.0/lib/libintl.8.dylib`    | `be8f2b23ec17bd294c7bd4fceaa00526c135b6110a55598b82b3aceeb533a601` |

## 受入条件の判定

- **AC-1 は保留。** 隔離環境で公式の `gh` とディスクイメージを開いたまま、実行時の識別情報とバージョンを確認した。通常のマウント解除が拒否されることは合成実行ファイルを用いて確認した。Sprint Coder の通常のコマンド承認経路へ接続するには、利用者の権限からマウントや配布物を交換できないことを製品環境で確認し、承認した実体との一致を実行のたびに検査する必要がある。
- **AC-2 は保留。** Homebrew 版 `git` は Homebrew 側のライブラリーも読み込む。実行ファイルに加え、ローダーが解決する依存関係全体を保護できる構成と、その構成での `git --version` の確認が必要。
- **AC-3 は継続。** `main` の通常ランナーは同一性が確認できない macOS の実行ファイルを起動前に拒否する。今回の試験は専用ブランチで行った。[既存の通常経路の記録](https://github.com/Robbits-CO-LTD/sprint-coder/actions/runs/45576837575/job/139076761507)
