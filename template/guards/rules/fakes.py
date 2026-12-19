"""fake-contracts-verified: what the fast tests' fakes assume about PostgreSQL and RabbitMQ is checked
against the real services.

Fakes (tests in test/unit/ and helpers anywhere in test/ outside test/contracts/) take every SQL statement
and management API path and response from modules in test/contracts/. Each such module must be imported
by at least one fake, and each of its exports must be imported by a container test directly in test/ (so a
real database or broker checks it). Fakes may not write SQL or management API paths inline.

The checks are lexical: they read real import statements (comments removed, specifiers resolved against
the importing file) and string contents, case-insensitively and across lines.
"""
import posixpath
import re

from .kit import Rule, owned_files, read, relative

CONTRACTS = 'test/contracts/'
SUFFIXES = {'.mjs', '.js', '.ts', '.mts', '.cjs', '.cts'}
TEST_FILE = re.compile(r'\.test\.[cm]?[jt]s$')
IMPORT = re.compile(r'^[ \t]*import\s+(?P<clause>[^;]*?)\s*from\s*["\'](?P<spec>[^"\']+)["\']', re.MULTILINE)
EXPORT = re.compile(r'^export\s+(?:async\s+)?(?:const|let|var|function|class)\s+(?P<name>[A-Za-z_$][\w$]*)', re.MULTILINE)
# SQL inside one string or template literal (no quote between the keywords), and management API paths.
INLINE = re.compile(r'''\bselect\b[^"'`]{0,300}?\bfrom\b|\binsert\s+into\b|\bdelete\s+from\b|\btruncate\s+(?:table\s+)?["\w]'''
                    r'''|\bupdate\s+(?:"[^"]+"|[\w.]+)\s+set\b|\bwith\s+\w+\s+as\s*\(|(?:["'`]/?|/)api/''', re.IGNORECASE)


def code(text):
    """The text with block comments and whole-line // comments blanked, keeping line numbers."""
    text = re.sub(r'/\*[\s\S]*?\*/', lambda m: '\n' * m.group().count('\n'), text)
    return '\n'.join('' if line.lstrip().startswith('//') else line for line in text.splitlines())


def imported(rel, text, target):
    """The names one file imports from the module at target (a root-relative path); '*' for a namespace."""
    names = set()
    for found in IMPORT.finditer(code(text)):
        spec = found['spec']
        if not spec.startswith('.'):
            continue
        if posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec)) != target:
            continue
        clause = found['clause']
        if re.search(r'\*\s*as\s', clause):
            names.add('*')
        braces = re.search(r'\{([^}]*)\}', clause)
        for part in (braces.group(1).split(',') if braces else []):
            name = part.strip().split(' as ')[0].strip()
            if name:
                names.add(name)
        if not braces and not names:
            names.add('default')
    return names


def checked(context):
    files = {relative(context.root, path): path for path in owned_files(context, SUFFIXES)}
    texts = {rel: read(path) for rel, path in files.items() if rel.startswith('test/')}
    contracts = sorted(rel for rel in texts if rel.startswith(CONTRACTS) and '/' not in rel[len(CONTRACTS):])
    container = {rel: text for rel, text in texts.items() if '/' not in rel[len('test/'):] and TEST_FILE.search(rel)}
    fakes = {rel: text for rel, text in texts.items() if rel not in container and not rel.startswith(CONTRACTS)}
    for rel in contracts:
        exports = {found['name'] for found in EXPORT.finditer(code(texts[rel]))}
        if not exports:
            yield files[rel], 1, 'a contract module must export what the fakes assume (export const ...)'
            continue
        if not any(imported(other, text, rel) for other, text in fakes.items()):
            yield files[rel], 1, f'no fake (a test in test/unit/ or a test helper) imports {rel}: a contract no fake uses is not one'
        checked_names = set().union(*(imported(other, text, rel) for other, text in container.items()))
        for name in sorted(() if '*' in checked_names else exports - checked_names):
            yield files[rel], 1, (f'no container test directly in test/ imports {name} from {rel}: check what the '
                                  'fakes assume against a real PostgreSQL or RabbitMQ')
    for rel, text in sorted(fakes.items()):
        body = code(text)
        for found in INLINE.finditer(body):
            line = body.count('\n', 0, found.start()) + 1
            yield files[rel], line, ('SQL or a management API path written inline in a fake: take it from a module in '
                                     f'{CONTRACTS}, which a container test checks against the real service')


RULES = (
    Rule('fake-contracts-verified', 'tests',
         'fakes whose SQL or management API assumptions no container test checks against the real service', checked),
)
