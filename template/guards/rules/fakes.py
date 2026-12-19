"""fake-contracts-verified: what the fast tests' fakes assume about PostgreSQL and RabbitMQ is checked
against the real services.

Fakes (tests in test/unit/ and helpers anywhere in test/ outside test/contracts/) take every SQL statement
and management API path and response from modules in test/contracts/. Each such module must be imported
by at least one fake, and every name a fake imports from it must also be imported by a container test
directly in test/ (so a real database or broker checks it). Fakes may not write SQL or management API
paths in string, template or regular-expression literals.

Imports and literals are read with the service's own TypeScript parser (js_facts.mjs next to this file),
so comments, strings and type-only imports are never mistaken for imports, and escapes are decoded.
Install the dependencies first (pnpm install --frozen-lockfile --ignore-scripts): without them the rule
refuses, never skips.
"""
import json
import posixpath
import re
import subprocess
from pathlib import Path

from .kit import Rule, owned_files, read, relative


def owned_rels(context):
    return [relative(context.root, path) for path in owned_files(context, {'.json'})]

CONTRACTS = 'test/contracts/'
SUFFIXES = {'.mjs', '.js', '.ts', '.mts', '.cjs', '.cts', '.jsx', '.tsx'}
TEST_FILE = re.compile(r'\.test\.[cm]?[jt]s$')
SQL = re.compile(r'^\s*(?:select|truncate)\b|\bselect\b[\s\S]*?\bfrom\b|\binsert\s+into\b|\bdelete\s+from\b'
                 r'|\bupdate\s+\S+\s+set\b|\bwith\s+\w+\s+as\s*\(', re.IGNORECASE)
API = re.compile(r'(?:^|/)api/')
FACTS = Path(__file__).resolve().parent / 'js_facts.mjs'


def facts(root, rels):
    """{rel: {"imports": [...], "strings": [...]}} from js_facts.mjs, or None when it cannot run."""
    if not rels:
        return {}
    try:
        result = subprocess.run(['node', str(FACTS), str(root), *rels], cwd=root, capture_output=True, text=True)
    except OSError:
        return None
    if result.returncode:
        return None
    return json.loads(result.stdout)


def json_strings(text):
    """(string, line) for each string in a JSON document (keys too); None when it is not JSON."""
    try:
        document = json.loads(text, parse_constant=lambda name: (_ for _ in ()).throw(ValueError(name)))
    except ValueError:
        return None
    found, stack = [], [document]
    while stack:
        value = stack.pop()
        if isinstance(value, str):
            found.append(value)
        elif isinstance(value, dict):
            found.extend(value)
            stack.extend(value.values())
        elif isinstance(value, list):
            stack.extend(value)
    lines = text.splitlines()
    return [(value, next((n for n, line in enumerate(lines, 1) if json.dumps(value)[1:-1] in line), 1)) for value in found]


def imported(rel, found, target):
    """The names one file imports at runtime from the module at target (a root-relative path)."""
    names = set()
    for entry in found['imports']:
        spec = entry['spec']
        if spec.startswith('.') and posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec)) == target:
            names.update(entry['names'])
    return names


def checked(context):
    files = {relative(context.root, path): path for path in owned_files(context, SUFFIXES)}
    tests = sorted(rel for rel in files if rel.startswith('test/'))
    if not tests:
        return
    parsed = facts(context.root, tests)
    if parsed is None:
        yield context.root / 'package.json', 1, ('cannot read the tests with the TypeScript parser: run '
                                                 'pnpm install --frozen-lockfile --ignore-scripts first')
        return
    contracts = [rel for rel in tests if rel.startswith(CONTRACTS) and '/' not in rel[len(CONTRACTS):]]
    container = [rel for rel in tests if '/' not in rel[len('test/'):] and TEST_FILE.search(rel)]
    fakes = [rel for rel in tests if rel not in container and not rel.startswith(CONTRACTS)]
    for rel in contracts:
        used = set().union(*(imported(other, parsed[other], rel) for other in fakes))
        verified = set().union(*(imported(other, parsed[other], rel) for other in container))
        if not used:
            yield files[rel], 1, f'no fake (a test in test/unit/ or a test helper) imports {rel}: a contract no fake uses is not one'
        elif '*' in verified:
            continue
        elif '*' in used:
            yield files[rel], 1, (f'a fake imports all of {rel} (import *, import(), require() or export *): a container '
                                  'test directly in test/ must import all of it too')
        else:
            for name in sorted(used - verified):
                yield files[rel], 1, (f'a fake imports {name} from {rel}, but no container test directly in test/ does: '
                                      'check that assumption against a real PostgreSQL or RabbitMQ')
    for rel in sorted(rel for rel in owned_rels(context) if rel.startswith('test/') and rel.endswith('.json')):
        values = json_strings(read(context.root / rel))
        if values is None:
            yield context.root / rel, 1, 'a JSON file in test/ that is not valid JSON cannot be checked for SQL or management paths'
            continue
        for value, line in values:
            if SQL.search(value) or API.search(value):
                yield context.root / rel, line, ('SQL or a management API path in a test fixture: build the answer from a '
                                                 f'module in {CONTRACTS}, which a container test checks against the real service')
    for rel in fakes:
        for entry in parsed[rel]['strings']:
            if SQL.search(entry['text']) or API.search(entry['text']):
                yield files[rel], entry['line'], ('SQL or a management API path written in a fake: take it from a module '
                                                  f'in {CONTRACTS}, which a container test checks against the real service')


RULES = (
    Rule('fake-contracts-verified', 'tests',
         'fakes whose SQL or management API assumptions no container test checks against the real service', checked),
)
