#!/usr/bin/env python3
"""Check every guard rule, run the guards' own checks, then the repository's tests. Exit 0 only if all pass.

    python3 guards/run.py                       # everything
    python3 guards/run.py --guards              # guard rules only, while iterating
    python3 guards/run.py --checks              # guard rules and the kit's checks, without the product tests
    python3 guards/run.py --base origin/main    # also compare with the base (CI: the PR base)

Exit status: 0 all passed, 1 a rule, check or test failed, 2 the guards cannot run (setup).
The kit needs Python 3.9+ and Git, and is exercised on Linux; paths are reported with forward
slashes everywhere. The repository may be in any language. Set it up in guards/config.json.
"""
import argparse
import os
from pathlib import Path
import subprocess
import sys

KIT = Path(__file__).resolve().parent
ROOT = KIT.parent
sys.path.insert(0, str(KIT))

from rules import registry  # noqa: E402
from rules.kit import Context, GuardError, program, read, relative, verify_base  # noqa: E402
from rules.options import CONFIG_FILE, parse  # noqa: E402


def isolated_environment():
    """The environment for the kit's checks: no inherited Git repository, config or hooks."""
    env = {key: value for key, value in os.environ.items() if not key.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GUARDS_ISOLATED='1')
    return env


def check(context):
    """Every breach as (path relative to the root, line, rule id, message), sorted."""
    breaches = []
    try:
        for rule in registry(context.config):
            for path, line, message in rule.check(context):
                breaches.append((relative(context.root, path), line, rule.id, message))
    except (GuardError, ValueError):
        for path, line, rule_id, message in sorted(breaches):  # found before the setup problem: still true
            print(f'{path}:{line}: [{rule_id}] {message}')
        raise
    return sorted(breaches)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--guards', action='store_true', help='check the guard rules only')
    parser.add_argument('--checks', action='store_true', help="guard rules and the kit's checks, not the product tests")
    parser.add_argument('--base', help='Git revision to compare with, so ratchets and history only move forward')
    args = parser.parse_args(argv)
    try:
        config, _ = parse(read(ROOT / CONFIG_FILE)) if (ROOT / CONFIG_FILE).is_file() else (None, None)
        if config is None:
            raise GuardError(f'{CONFIG_FILE} is missing: copy it from the kit and set it up')
        if args.base is not None:
            if not args.base.strip():
                raise GuardError('--base is empty: pass a revision, or leave --base out to check without a base')
            verify_base(ROOT, args.base)
        context = Context(ROOT, args.base, config, {rule.id: rule.scope for rule in registry(config)})
        breaches = check(context)
    except (GuardError, ValueError) as error:
        print(f'guards cannot run: {error}', file=sys.stderr)
        return 2
    for path, line, rule_id, message in breaches:
        print(f'{path}:{line}: [{rule_id}] {message}')
    if breaches:
        print(f'{len(breaches)} guard breach(es); guards/HISTORY.md says why each rule exists and how to comply.')
        return 1
    print(f'{len(registry(config))} guard rules hold' + (f' against {args.base}.' if args.base else '.'), flush=True)
    for rule_id, (where, _) in sorted(config.enforced_elsewhere.items()):
        print(f'{rule_id} is configured to run in {where}; this command does not verify it.')
    if args.guards:
        return 0
    checks = [sys.executable, '-m', 'unittest', 'discover', '-s', str(KIT / 'checks'), '-t', str(KIT), '-p', 'check_*.py']
    if subprocess.run(checks, cwd=KIT, env=isolated_environment()).returncode:
        print("the guards' own checks failed.", file=sys.stderr)
        return 1
    if args.checks:
        return 0
    if config.test_command is None:
        print(f'set test_command in {CONFIG_FILE} (or [] with the reason in a _test_command note).', file=sys.stderr)
        return 2
    if not config.test_command:
        return 0
    command = program(list(config.test_command), ROOT)
    if command is None:
        print(f'test_command program not found: {config.test_command[0]} (install it, or fix {CONFIG_FILE})',
              file=sys.stderr)
        return 2
    return 1 if subprocess.run(command, cwd=ROOT).returncode else 0


if __name__ == '__main__':
    sys.exit(main())
