"""fake-contracts-verified: what the fast tests' fakes assume about PostgreSQL and RabbitMQ is checked
against the real services.

The fakes in test/unit/ take every SQL statement and management API path and response from modules in
test/contracts/. Each such module must be imported by at least one test in test/unit/ (so a fake uses
it) and by at least one container test directly in test/ (so a real database or broker checks it).
Tests in test/unit/ may not write SQL or management API paths inline, where no container test sees them.
"""
import re

from .kit import Rule, owned_files, read, relative

CONTRACTS = 'test/contracts/'
UNIT = 'test/unit/'
SUFFIXES = {'.mjs', '.js', '.ts', '.mts'}
# A management API path, or the start of an SQL statement, written in a test in test/unit/.
INLINE = re.compile(r'/api/|\b(?:SELECT|INSERT\s+INTO|DELETE\s+FROM)\b|\bUPDATE\s+\w+\s+SET\b')


def imports(text, name):
    return re.search(r'["\'](?:\.\.?/)+contracts/' + re.escape(name) + r'["\']', text) is not None


def checked(context):
    files = {relative(context.root, path): path for path in owned_files(context, SUFFIXES)}
    contracts = sorted(rel for rel in files if rel.startswith(CONTRACTS) and '/' not in rel[len(CONTRACTS):])
    unit = {rel: read(files[rel]) for rel in files if rel.startswith(UNIT)}
    container = {rel: read(files[rel]) for rel in files
                 if rel.startswith('test/') and '/' not in rel[len('test/'):] and '.test.' in rel}
    for rel in contracts:
        name = rel[len(CONTRACTS):]
        if not any(imports(text, name) for text in unit.values()):
            yield files[rel], 1, f'no test in {UNIT} imports {rel}: a contract no fake uses is not one'
        if not any(imports(text, name) for text in container.values()):
            yield files[rel], 1, (f'no container test directly in test/ imports {rel}: check what the fakes assume '
                                  'against a real PostgreSQL or RabbitMQ')
    for rel, text in sorted(unit.items()):
        for number, line in enumerate(text.splitlines(), 1):
            if INLINE.search(line):
                yield files[rel], number, (f'SQL or a management API path written inline in {UNIT}: take it from a module '
                                           f'in {CONTRACTS}, which a container test checks against the real service')


RULES = (
    Rule('fake-contracts-verified', 'tests',
         'fakes whose SQL or management API assumptions no container test checks against the real service', checked),
)
