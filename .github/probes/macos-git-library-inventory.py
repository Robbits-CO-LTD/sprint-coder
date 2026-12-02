"""Inventory installed Homebrew Mach-O linkage without launching any inventoried image."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess


PREFIX = Path('/opt/homebrew')
CELLAR = PREFIX / 'Cellar'
GIT = PREFIX / 'opt/git/bin/git'
SYSTEM_PREFIXES = ('/usr/lib/', '/System/Library/')
LOAD_COMMANDS = {
    'LC_LOAD_DYLIB',
    'LC_LOAD_WEAK_DYLIB',
    'LC_REEXPORT_DYLIB',
    'LC_LOAD_UPWARD_DYLIB',
    'LC_LAZY_LOAD_DYLIB',
    'LC_LOAD_DYLINKER',
}
SAFE_COMPONENT = re.compile(r'[A-Za-z0-9._+@-]+')
UUID = re.compile(r'[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}')
MAX_IMAGES = 64
MAX_IMAGE_BYTES = 128 * 1024 * 1024


class Unsupported(Exception):
    pass


def report(**fields):
    print('SC1404 git_inventory ' + json.dumps(fields, sort_keys=True))


def safe_path_text(value):
    path = value[1:] if value.startswith('/') else value
    return all(part not in {'.', '..'} and SAFE_COMPONENT.fullmatch(part) for part in path.split('/'))


def classify_target(target):
    if target.startswith(('@@HOMEBREW_', '@@CELLAR')):
        return 'bottle-placeholder'
    if target.startswith('@rpath/'):
        return 'rpath-dependent'
    if target.startswith('@loader_path/'):
        return 'loader-relative'
    if target.startswith('@executable_path/'):
        return 'executable-relative'
    if not target.startswith('/'):
        return 'other-relative'
    if not safe_path_text(target):
        return 'unsupported-path-spelling'
    if target.startswith(SYSTEM_PREFIXES):
        return 'apple-system'
    path = Path(target)
    if path.is_relative_to(PREFIX):
        return 'homebrew'
    return 'outside-approved-prefixes'


def parse_commands(output):
    """Extract paths and UUID from arm64 `otool -l` load command blocks."""
    uuid = None
    edges = []
    for block in re.split(r'^Load command \d+[ \t]*$', output, flags=re.MULTILINE)[1:]:
        command = re.search(r'^\s*cmd (LC_[A-Z0-9_]+)\s*$', block, re.MULTILINE)
        if command is None:
            raise Unsupported('unrecognized-load-command')
        kind = command.group(1)
        if kind == 'LC_UUID':
            value = re.search(r'^\s*uuid (\S+)\s*$', block, re.MULTILINE)
            if uuid is not None or value is None or not UUID.fullmatch(value.group(1)):
                raise Unsupported('invalid-arm64-uuid')
            uuid = value.group(1).upper()
        elif kind in LOAD_COMMANDS or kind in {'LC_RPATH', 'LC_DYLD_ENVIRONMENT'}:
            field = 'path' if kind == 'LC_RPATH' else 'name'
            value = re.search(rf'^\s*{field} (.+) \(offset \d+\)\s*$', block, re.MULTILINE)
            if value is None:
                raise Unsupported('missing-load-command-value')
            edges.append((kind, value.group(1)))
    if uuid is None or not edges:
        raise Unsupported('missing-arm64-load-metadata')
    return uuid, edges


def canonical_homebrew(path):
    try:
        actual = path.resolve(strict=True)
    except (OSError, RuntimeError):
        raise Unsupported('missing-or-unresolvable-cellar-image') from None
    if not actual.is_relative_to(CELLAR) or not safe_path_text(str(actual)):
        raise Unsupported('resolved-outside-cellar')
    return actual


def identity(entry):
    return (entry.st_dev, entry.st_ino, entry.st_size, entry.st_ctime_ns, entry.st_mtime_ns)


def inspect_image(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as image:
            before = os.fstat(image.fileno())
            if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= MAX_IMAGE_BYTES:
                raise Unsupported('unsupported-image-type-or-size')
            sha = hashlib.sha256()
            remaining = before.st_size
            while remaining:
                chunk = image.read(min(remaining, 1024 * 1024))
                if not chunk:
                    raise Unsupported('image-changed-during-inventory')
                sha.update(chunk)
                remaining -= len(chunk)
            output = subprocess.run(
                ['/usr/bin/xcrun', 'otool', '-arch', 'arm64', '-l', str(path)],
                env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=True,
                timeout=20,
            ).stdout
            if identity(before) != identity(os.fstat(image.fileno())) or identity(before) != identity(path.lstat()):
                raise Unsupported('image-changed-during-inventory')
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Unsupported('cannot-inspect-arm64-image') from None
    uuid, edges = parse_commands(output)
    return sha.hexdigest(), uuid, edges


def main():
    seen = set()
    pending = [GIT]
    complete = True
    while pending:
        requested = pending.pop()
        try:
            resolved = canonical_homebrew(requested)
            if resolved in seen:
                continue
            if len(seen) >= MAX_IMAGES:
                report(result='unsupported', reason='image-limit')
                complete = False
                break
            seen.add(resolved)
            sha, uuid, edges = inspect_image(resolved)
            if canonical_homebrew(requested) != resolved:
                raise Unsupported('alias-changed-during-inventory')
        except Unsupported as error:
            report(result='unsupported', image=str(requested), reason=str(error))
            complete = False
            continue
        report(result='arm64-image', requested=str(requested), canonical=str(resolved), uuid=uuid, sha256=sha)
        for kind, target in edges:
            if kind == 'LC_DYLD_ENVIRONMENT':
                report(result='unsupported', image=str(resolved), command=kind, category='embedded-loader-environment')
                complete = False
                continue
            category = classify_target(target)
            if kind == 'LC_RPATH':
                safe_target = {'target': target} if category in {'homebrew', 'apple-system'} else {}
                report(result='unsupported', image=str(resolved), command=kind,
                       category='run-path-search', **safe_target)
                complete = False
                continue
            if category == 'apple-system':
                # System edges may be served by the OS dyld cache, not files at their install names.
                report(result='apple-system-edge', image=str(resolved), command=kind, target=target)
                continue
            if category != 'homebrew':
                report(result='unsupported', image=str(resolved), command=kind, category=category)
                complete = False
                continue
            try:
                dependency = canonical_homebrew(Path(target))
            except Unsupported as error:
                report(result='unsupported', image=str(resolved), command=kind, target=target, reason=str(error))
                complete = False
                continue
            report(result='homebrew-edge', image=str(resolved), command=kind, target=target, canonical=str(dependency))
            pending.append(Path(target))
    report(result='inventory-complete' if complete else 'inventory-incomplete', git_executed=False, runtime_verified=False)


if __name__ == '__main__':
    main()
