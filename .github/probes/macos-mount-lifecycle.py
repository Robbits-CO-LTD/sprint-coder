"""Keep the probe's regular files open until its sandboxed child has exited."""

import select
import subprocess
import sys


def fail(reason):
    raise SystemExit(f'SC1404 result=unsupported reason={reason}')


def read_witness(observer):
    readable, _, _ = select.select([observer.stdout], [], [], 15)
    if not readable:
        fail('held-witness-not-ready')
    line = observer.stdout.readline().rstrip(b'\n')
    if not line.startswith(b'SC1404 mount_owner=0 '):
        fail('held-witness-unverified')
    return line


def main():
    root, image, mount, executable, device, uuid = sys.argv[1:]
    fixture = f'{root}/fixture'
    home = f'{root}/home'
    workspace = f'{root}/workspace'
    sudo = ['/usr/bin/sudo', '-n']
    user = [*sudo, '-u', 'nobody', '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', f'HOME={home}']
    with subprocess.Popen(
        [*user, fixture, '--hold', image, mount, executable],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as observer:
        try:
            before = read_witness(observer)
            busy = subprocess.check_output(
                [*sudo, '--', fixture, '--expect-busy', image, mount, executable, device],
                stdin=subprocess.DEVNULL, timeout=20,
            ).splitlines()
            if busy != [before, b'SC1404 ordinary_unmount_while_held=EBUSY']:
                fail('ordinary-unmount-witness-mismatch')
            output = subprocess.check_output(
                [*user, f'{root}/sandbox-runner', '--exec', 'workspace-write', workspace,
                 '--protected-home', home, '--', executable, image, mount, executable, uuid,
                 f'{workspace}/marker', f'{root}/outside/marker'],
                stdin=subprocess.DEVNULL, timeout=30,
            )
            observer.stdin.write(b'\n')
            observer.stdin.flush()
            after = read_witness(observer)
            first_output = output.partition(b'\n')[0]
            if observer.wait(timeout=10) != 0 or first_output != before or after != before:
                fail('held-witness-changed-during-launch')
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.write(b'SC1404 ordinary_unmount_while_held=EBUSY witness=unchanged\n')
        finally:
            observer.stdin.close()
            if observer.poll() is None:
                try:
                    observer.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    observer.kill()
                    observer.wait(timeout=5)


if __name__ == '__main__':
    try:
        main()
    except (OSError, subprocess.SubprocessError):
        fail('fixture-lifecycle-command-failed')
