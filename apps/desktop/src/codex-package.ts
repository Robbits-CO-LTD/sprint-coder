import { join } from 'node:path';
import desktop from '../package.json';

export const bundledCodexVersion = desktop.devDependencies['@openai/codex'];

export function codexTarget(platform: string = process.platform, arch: string = process.arch) {
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null;
  const os =
    platform === 'win32'
      ? 'pc-windows-msvc'
      : platform === 'darwin'
        ? 'apple-darwin'
        : platform === 'linux'
          ? 'unknown-linux-musl'
          : null;
  if (!cpu || !os) throw new Error('Unsupported Codex CLI target');
  return {
    suffix: `${platform}-${arch}`,
    triple: `${cpu}-${os}`,
    binary: platform === 'win32' ? 'codex.exe' : 'codex',
  };
}

export function codexExecutable(root: string) {
  const target = codexTarget();
  return join(root, target.triple, 'bin', target.binary);
}
