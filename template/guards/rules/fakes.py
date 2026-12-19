"""fake-contracts-verified: what the fast tests' fakes assume about PostgreSQL and RabbitMQ is checked
against the real services.

Fakes (tests in test/unit/ and helpers anywhere in test/ outside test/contracts/) take every SQL statement
and management API path and response from modules in test/contracts/. Each such module must be imported
by at least one fake, and every name a fake imports from it must also be imported by a container test
directly in test/ (so a real database or broker checks it). Fakes may not write SQL or management API
paths in string literals.

A small JavaScript lexer sets comments aside and tells string literals from code, so an import in a
comment or a string does not count and SQL is found in any string, template or not, in any case.
"""
import posixpath
import re

from .kit import Rule, owned_files, read, relative

CONTRACTS = 'test/contracts/'
SUFFIXES = {'.mjs', '.js', '.ts', '.mts', '.cjs', '.cts'}
TEST_FILE = re.compile(r'\.test\.[cm]?[jt]s$')
SQL = re.compile(r'^\s*(?:select|truncate)\b|\bselect\b[\s\S]*?\bfrom\b|\binsert\s+into\b|\bdelete\s+from\b'
                 r'|\bupdate\s+\S+\s+set\b|\bwith\s+\w+\s+as\s*\(', re.IGNORECASE)
API = re.compile(r'(?:^|/)api/')

BACKTICK = chr(96)


def js_scan(text):
    """Splits JavaScript or TypeScript source into code and string literals, dropping comments.

    Returns (code, strings). In code, each string, template or regular-expression literal is replaced by a
    placeholder ("\x00<index>\x00" for strings, "\x00r\x00" for a regular expression) and each comment by its
    newlines, so line numbers stay true. strings holds (value, line) for every string and template literal;
    a template's ${...} expressions are scanned as code, and their strings are listed too."""
    out, strings = [], []
    i, n, line, prev = 0, len(text), 1, ''

    def literal(value, start):
        strings.append((value, start))
        return '"\x00%d\x00"' % (len(strings) - 1)

    while i < n:
        c = text[i]
        if text.startswith('//', i):
            end = text.find('\n', i)
            i = n if end < 0 else end
            continue
        if text.startswith('/*', i):
            end = text.find('*/', i + 2)
            end = n if end < 0 else end + 2
            breaks = text.count('\n', i, end)
            out.append('\n' * breaks)
            line += breaks
            i = end
            continue
        if c in '"\'':
            j, value = i + 1, []
            while j < n and text[j] != c and text[j] != '\n':
                if text[j] == '\\' and j + 1 < n:
                    value.append(text[j + 1])
                    j += 2
                    continue
                value.append(text[j])
                j += 1
            out.append(literal(''.join(value), line))
            i, prev = j + 1, '"'
            continue
        if c == BACKTICK:
            j, value, start = i + 1, [], line
            while j < n and text[j] != BACKTICK:
                if text[j] == '\\' and j + 1 < n:
                    value.append(text[j + 1])
                    j += 2
                    continue
                if text.startswith('$' + '{', j):
                    depth, k = 1, j + 2
                    while k < n and depth:
                        if text[k] == '{': depth += 1
                        elif text[k] == '}': depth -= 1
                        elif text[k] in '"\'' + BACKTICK:
                            quote, k = text[k], k + 1
                            while k < n and text[k] != quote:
                                k += 2 if text[k] == '\\' else 1
                        k += 1
                    inner_code, inner_strings = js_scan(text[j + 2:k - 1])
                    offset = line + text.count('\n', i, j) - 1
                    strings.extend((v, l + offset) for v, l in inner_strings)
                    value.append(' ')
                    j = k
                    continue
                value.append(text[j])
                j += 1
            breaks = text.count('\n', i, j)
            out.append(literal(''.join(value), start) + '\n' * breaks)
            line += breaks
            i, prev = j + 1, '"'
            continue
        if c == '/' and (prev == '' or prev in '(,=:[!&|?{};+-*%<>~^'):
            j, in_class = i + 1, False
            while j < n and text[j] != '\n' and (in_class or text[j] != '/'):
                if text[j] == '\\':
                    j += 1
                elif text[j] == '[':
                    in_class = True
                elif text[j] == ']':
                    in_class = False
                j += 1
            out.append('"\x00r\x00"')
            i, prev = j + 1, '"'
            continue
        out.append(c)
        if c == '\n':
            line += 1
        elif not c.isspace():
            prev = c
        i += 1
    return ''.join(out), strings


IMPORT_FORMS = re.compile(
    r'\bimport\s+(?P<clause>[^;"]*?)\s*from\s*"\x00(?P<a>\d+)\x00"'
    r'|\bimport\s*\(\s*"\x00(?P<b>\d+)\x00"\s*[,)]'
    r'|\bimport\s*"\x00(?P<c>\d+)\x00"')


def js_imports(text):
    """(specifier, clause, line) for each import declaration and import() call in code; clause is None for
    a side-effect import or an import() call. Type-only declarations are left out."""
    code, strings = js_scan(text)
    found = []
    for match in IMPORT_FORMS.finditer(code):
        index = match['a'] or match['b'] or match['c']
        clause = match['clause']
        if clause is not None and re.match(r'type\s', clause.strip() + ' ') and not clause.strip().startswith('type,'):
            continue
        found.append((strings[int(index)][0], clause, code.count('\n', 0, match.start()) + 1))
    return found


def imported(rel, text, target):
    """The names one file imports from the module at target (a root-relative path): '*' for a namespace
    import or an import() call, 'default' for a default import."""
    names = set()
    for spec, clause, _ in js_imports(text):
        if not spec.startswith('.') or posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec)) != target:
            continue
        if clause is None or re.search(r'\*\s*as\s', clause):
            names.add('*')
            continue
        braces = re.search(r'\{([^}]*)\}', clause)
        for part in (braces.group(1).split(',') if braces else []):
            name = re.split(r'\s+as\s+', part.strip())[0].strip()
            if name:
                names.add(name)
        if re.match(r'\s*[A-Za-z_$][\w$]*\s*(?:,|$)', clause):
            names.add('default')
    return names


def checked(context):
    files = {relative(context.root, path): path for path in owned_files(context, SUFFIXES)}
    texts = {rel: read(path) for rel, path in files.items() if rel.startswith('test/')}
    contracts = sorted(rel for rel in texts if rel.startswith(CONTRACTS) and '/' not in rel[len(CONTRACTS):])
    container = {rel: text for rel, text in texts.items() if '/' not in rel[len('test/'):] and TEST_FILE.search(rel)}
    fakes = {rel: text for rel, text in texts.items() if rel not in container and not rel.startswith(CONTRACTS)}
    for rel in contracts:
        used = set().union(*(imported(other, text, rel) for other, text in fakes.items()))
        verified = set().union(*(imported(other, text, rel) for other, text in container.items()))
        if not used:
            yield files[rel], 1, f'no fake (a test in test/unit/ or a test helper) imports {rel}: a contract no fake uses is not one'
        elif '*' in verified:
            continue
        elif '*' in used:
            yield files[rel], 1, (f'a fake imports all of {rel} (import * or import()): a container test directly in '
                                  'test/ must import all of it too')
        else:
            for name in sorted(used - verified):
                yield files[rel], 1, (f'a fake imports {name} from {rel}, but no container test directly in test/ does: '
                                      'check that assumption against a real PostgreSQL or RabbitMQ')
    for rel, text in sorted(fakes.items()):
        for value, line in js_scan(text)[1]:
            if SQL.search(value) or API.search(value):
                yield files[rel], line, ('SQL or a management API path written in a fake: take it from a module in '
                                         f'{CONTRACTS}, which a container test checks against the real service')


RULES = (
    Rule('fake-contracts-verified', 'tests',
         'fakes whose SQL or management API assumptions no container test checks against the real service', checked),
)
