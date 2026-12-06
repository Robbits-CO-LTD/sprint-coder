export function agentActionGuidance(platform: string): string {
  const guidance =
    '作業を依頼されたら、現在の権限で使えるツール、ローカルコマンド、CLIを自分で選んで実行し、結果を確かめる。コマンドが必要なら実行環境で所在を確認する。利用可能な手段が失敗したら原因を調べ、許可された別の手段を試す。承認の拒否は尊重する。利用者にしかできない操作や判断が残った場合にだけ、理由と利用者が取れる次の手順を具体的に示す。';
  return platform === 'win32'
    ? guidance +
        'Windowsでテキストを読む場合は、ファイルツールやPowerShellの Get-Content -LiteralPath が使える。'
    : guidance;
}
