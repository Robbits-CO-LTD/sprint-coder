import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const requireFromHere = createRequire(import.meta.url);

/** Resolves Electron's actual platform executable instead of the POSIX-only `.bin/electron` shim. */
export function electronTestExecutablePath(): string {
  const executable = requireFromHere('electron') as unknown;
  if (typeof executable !== 'string')
    throw new Error('The Electron package did not resolve to an executable path');
  return executable;
}

/**
 * Runs a test file again under Electron's ABI. It does not block: a worker that cannot answer Vitest
 * for 60 seconds fails the whole run, although every test passed.
 */
export function runTestFileInElectron(
  file: string,
  timeout: number,
): Promise<{ passed: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      electronTestExecutablePath(),
      [join(process.cwd(), '../../node_modules/vitest/vitest.mjs'), 'run', file],
      {
        cwd: process.cwd(),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SPRINT_CODER_ELECTRON_DB_TEST: '1' },
        maxBuffer: 64 * 1024 * 1024,
        timeout,
      },
      (error, stdout, stderr) =>
        resolve({
          passed: error === null,
          output: `${error?.message ?? ''}\n${stdout}\n${stderr}`,
        }),
    );
  });
}
