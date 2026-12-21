export function agentActionGuidance(platform: string): string {
  const guidance =
    '自分で調べられることは調べ、判断できることは自分で決める。現在の権限で使えるツールやCLIを自分で選んで実行し、失敗したら根本原因を調べ、別の方法も試して完了まで進める。拒否は尊重する。利用者にしか決められないこと、依頼外の破壊的・不可逆な操作や外部への送信・公開だけを事前に確認する。利用者の操作が必要なら理由と利用者が取れる次の手順を具体的に示す。';
  return platform === 'win32'
    ? guidance +
        'Windowsでテキストを読む場合は、ファイルツールやPowerShellの Get-Content -LiteralPath が使える。'
    : guidance;
}
