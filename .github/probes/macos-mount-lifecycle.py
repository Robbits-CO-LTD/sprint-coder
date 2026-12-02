"""Keep the probe's regular files open until its sandboxed children have exited."""

from contextlib import contextmanager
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


def fixture_user(root):
    return ['/usr/bin/sudo', '-n', '-u', 'nobody', '--', '/usr/bin/env', '-i',
            'PATH=/usr/bin:/bin', f'HOME={root}/home']


def sandbox_command(user, root):
    return [*user, f'{root}/sandbox-runner', '--exec', 'workspace-write', f'{root}/workspace',
            '--protected-home', f'{root}/home', '--']


@contextmanager
def hold_witness(user, root, image, mount, executable):
    with subprocess.Popen(
        [*user, f'{root}/fixture', '--hold', image, mount, executable],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as observer:
        try:
            yield observer
        finally:
            observer.stdin.close()
            if observer.poll() is None:
                try:
                    observer.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    observer.kill()
                    observer.wait(timeout=5)


def finish_witness(observer):
    observer.stdin.write(b'\n')
    observer.stdin.flush()
    after = read_witness(observer)
    if observer.wait(timeout=10) != 0:
        fail('held-witness-changed-during-launch')
    return after


def run_synthetic(root, image, mount, executable, device, uuid):
    user = fixture_user(root)
    with hold_witness(user, root, image, mount, executable) as observer:
        before = read_witness(observer)
        busy = subprocess.check_output(
            ['/usr/bin/sudo', '-n', '--', f'{root}/fixture', '--expect-busy',
             image, mount, executable, device],
            stdin=subprocess.DEVNULL, timeout=20,
        ).splitlines()
        if busy != [before, b'SC1404 ordinary_unmount_while_held=EBUSY']:
            fail('ordinary-unmount-witness-mismatch')
        output = subprocess.check_output(
            [*sandbox_command(user, root), executable, image, mount, executable, uuid,
             f'{root}/workspace/marker', f'{root}/outside/marker'],
            stdin=subprocess.DEVNULL, timeout=30,
        )
        after = finish_witness(observer)
        first_output = output.partition(b'\n')[0]
        if first_output != before or after != before:
            fail('held-witness-changed-during-launch')
        sys.stdout.buffer.write(output)
        sys.stdout.buffer.write(b'SC1404 ordinary_unmount_while_held=EBUSY witness=unchanged\n')


def run_gh(root, image, mount, executable, expected_witness, diagnostic_log):
    user = fixture_user(root)
    with hold_witness(user, root, image, mount, executable) as observer:
        before = read_witness(observer)
        if before != expected_witness.encode():
            fail('held-gh-witness-mismatch-before-launch')
        command = sandbox_command(user, root)
        version = subprocess.check_output(
            [*command, executable, '--version'], stdin=subprocess.DEVNULL, timeout=30,
        )
        # Set the observation flag only inside the sandbox, using a system binary.
        with open(diagnostic_log, 'wb') as log:
            diagnostic_version = subprocess.check_output(
                [*command, '/usr/bin/env', 'DYLD_PRINT_LIBRARIES=1', executable, '--version'],
                stdin=subprocess.DEVNULL, stderr=log, timeout=30,
            )
        if finish_witness(observer) != before:
            fail('held-gh-witness-changed-during-launches')
        if diagnostic_version != version:
            fail('gh-diagnostic-version-mismatch')
        sys.stdout.buffer.write(version)


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['--gh-version']:
            run_gh(*sys.argv[2:])
        else:
            run_synthetic(*sys.argv[1:])
    except (OSError, subprocess.SubprocessError):
        fail('fixture-lifecycle-command-failed')
