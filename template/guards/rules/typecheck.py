"""tests-typecheck: the tests type-check together with the service code.

tsconfig.json covers only src/, because the central quality gate builds dist/ from it, so the gate's
type check never reads test/. This rule generates the Protobuf code the sources import (when
buf.gen.yaml exists) and runs the pinned TypeScript compiler over tsconfig.test.json, which includes
src/ and test/. Each compiler error is a breach at its file and line.
"""
import os
import re
import subprocess

from .kit import Rule

CONFIG = 'tsconfig.test.json'
TSC = 'node_modules/.bin/tsc'
BUF = 'node_modules/.bin/buf'
TSC_LINE = re.compile(r'^(?P<path>[^(\n]+)\((?P<line>\d+),\d+\): (?P<message>error TS\d+: .+)$')
INSTALL = 'run pnpm install --frozen-lockfile --ignore-scripts'


def tail(output):
    return ' | '.join(output.strip().splitlines()[-3:]) or 'no output'


def checked(context):
    root = context.root
    if not (root / CONFIG).is_file():
        yield root / CONFIG, 0, f'{CONFIG} is missing: it type-checks the tests with the service code'
        return
    if not (root / TSC).exists():
        yield root / TSC, 0, f'TypeScript is not installed: {INSTALL}'
        return
    if (root / 'buf.gen.yaml').is_file():
        if not (root / BUF).exists():
            yield root / BUF, 0, f'buf is not installed, so the Protobuf code cannot be generated: {INSTALL}'
            return
        # buf finds its plugins (protoc-gen-es) on PATH, as under pnpm run.
        env = dict(os.environ, PATH=os.pathsep.join([str(root / 'node_modules/.bin'), os.environ.get('PATH', '')]))
        generated = subprocess.run([str(root / BUF), 'generate'], cwd=root, capture_output=True, text=True, env=env)
        if generated.returncode:
            yield root / 'buf.gen.yaml', 0, f'buf generate failed (exit {generated.returncode}): {tail(generated.stdout + generated.stderr)}'
            return
    result = subprocess.run([str(root / TSC), '-p', CONFIG, '--pretty', 'false'], cwd=root, capture_output=True, text=True)
    output = result.stdout + result.stderr
    matched = False
    for line in output.splitlines():
        found = TSC_LINE.match(line.strip())
        if found:
            matched = True
            yield root / found['path'], int(found['line']), found['message']
    if result.returncode and not matched:
        yield root / CONFIG, 0, f'tsc failed (exit {result.returncode}): {tail(output)}'


RULES = (Rule('tests-typecheck', 'tests',
              'tests or service code that do not type-check under tsconfig.test.json', checked),)
