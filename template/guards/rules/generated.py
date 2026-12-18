"""generated-files-current: a checked-in generated file is exactly what its generator prints.

`generated` in guards/config.json maps a file to the command (an argv, run from the root with no shell)
that prints it to stdout. The file must be a regular file Git does not ignore. Its bytes are read
before the command runs and compared with the output, with CRLF read as LF. The command must write
nothing: any path Git sees that it adds, deletes or changes is a breach. The rule never writes:
it does not undo what a generator wrote, so a generator that writes is fixed, not rerun. Wrap
pipelines in a script of the repository. `exclude` does not apply.
"""
import hashlib
import os
import shlex
import subprocess

from .kit import GuardError, Rule, git, program, repository_paths

TIMEOUT = 600


def first_difference(left, right):
    a, b = left.split(b'\n'), right.split(b'\n')
    for number, (x, y) in enumerate(zip(a, b), 1):
        if x != y:
            return number
    return min(len(a), len(b)) + 1


def fingerprint(context):
    """{path: what it is} for every path Git sees, ignored files left out: a file's hash, a link's target."""
    out = {}
    for rel in repository_paths(context, honor_exclude=False):
        path = context.root / rel
        try:
            if path.is_symlink():
                out[rel] = ('link', os.readlink(path))
            elif path.is_file():  # content and the executable bit, which Git records
                out[rel] = ('file', hashlib.sha256(path.read_bytes()).hexdigest(), bool(path.stat().st_mode & 0o100))
            else:
                out[rel] = ('other',)
        except OSError as error:
            out[rel] = ('unreadable', str(error))
    return out


def placement(context, rel, visible):
    """(problem or None, the file's bytes when it has none)."""
    path, parts = context.root / rel, rel.split('/')
    if any(os.path.islink(context.root.joinpath(*parts[:end])) for end in range(1, len(parts) + 1)):
        return 'is a link or lies under one: a generated file is a regular file in the repository', None
    if not os.path.lexists(path):
        return 'missing', None
    if not path.is_file():
        return 'is not a file: list each generated file in generated', None
    if rel not in visible:
        return 'is ignored by Git, so a fresh checkout has none: commit it, or remove it from generated', None
    try:
        return None, path.read_bytes()
    except OSError as error:
        return f'cannot be read ({error.strerror or error}): make it readable', None


def checked(context):
    root, items = context.root, sorted(context.config.generated.items())
    visible = set(repository_paths(context, honor_exclude=False))
    placed = {rel: placement(context, rel, visible) for rel, _ in items}  # judged before any generator runs
    problems = {rel: problem for rel, (problem, _) in placed.items()}
    files = {rel: raw for rel, (problem, raw) in placed.items() if problem is None}
    programs = {rel: program(list(argv), root) for rel, argv in items if problems[rel] is None}
    for rel, argv in items:  # every program is found before any runs, so a setup error leaves nothing changed
        if problems[rel] is None and programs[rel] is None:
            raise GuardError(f'generated: program not found for {rel}: {argv[0]} (install it, or fix guards/config.json)')
    after = None
    for rel, argv in items:
        path, command = root / rel, ' '.join(shlex.quote(part) for part in argv)
        parent = os.path.dirname(rel)
        make = f'mkdir -p {shlex.quote(parent)} && ' if parent and not (root / parent).is_dir() else ''
        regenerate = f'`{make}{command} > {shlex.quote(rel)}` (POSIX shell)'
        problem = problems[rel]
        if problem == 'missing':
            yield path, 1, f'missing: generate it with {regenerate} and commit it'
            continue
        if problem:
            yield path, 1, problem
            continue
        resolved = programs[rel]
        before = after or fingerprint(context)
        try:
            result = subprocess.run(resolved, cwd=root, capture_output=True, timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            result = None
        except OSError as error:
            raise GuardError(f'generated: cannot run {argv[0]} for {rel}: {error}')
        after = fingerprint(context)
        changed = sorted(other for other in set(before) | set(after) if before.get(other) != after.get(other))
        if changed:
            shown = ', '.join(changed[:5]) + (f' and {len(changed) - 5} more' if len(changed) > 5 else '')
            yield path, 1, (f'`{command}` changed {shown}: a generator listed in generated prints the file to stdout '
                            'and writes nothing; this rule does not undo its writes, so check git status')
        if result is None:
            yield path, 1, f'`{command}` ran longer than {TIMEOUT}s: make the generator faster'
            continue
        if changed:
            continue
        if result.returncode:
            tail = result.stderr.decode('utf-8', errors='replace').strip().splitlines()[-3:]
            yield path, 1, f"`{command}` failed (exit {result.returncode}): {' / '.join(tail) or 'no output'}"
            continue
        expected = result.stdout.replace(b'\r\n', b'\n')
        actual = files[rel].replace(b'\r\n', b'\n')
        if actual != expected:
            yield path, first_difference(actual, expected), (
                f'differs from the output of `{command}`: regenerate it with {regenerate} and commit both; '
                'never edit it by hand' + ('' if expected else ' (the command printed nothing: it must print the file)'))


RULES = (
    Rule('generated-files-current', 'code', 'generated files edited by hand or left stale', checked),
)
