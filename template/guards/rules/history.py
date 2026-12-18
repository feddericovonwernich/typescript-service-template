"""guard-history: every rule has a complete entry in HISTORY.md, and no entry is ever deleted.

Active entries match the registered rules (with their scope) plus the rules enforced elsewhere
(config.enforced_elsewhere); each field is filled in; a Retired entry names the change that retired
it and why. With a base revision, every entry at the base is still present, Active or Retired.
"""
from datetime import date
import re

from .kit import Rule, base_path, read, text_at_base
from .options import SCOPES, WHERE

FIELDS = ('Scope', 'Added', 'Prevents', 'Incident', 'Comply')
ENTRY = re.compile(r'^### (\S+)[ \t]*$', re.MULTILINE)
SECTION = re.compile(r'^## (Active|Retired)[ \t]*$', re.MULTILINE)
FIELD = re.compile(r'^- \*\*([A-Za-z]+):\*\*[ \t]*(.*)$', re.MULTILINE)
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
# The template's own markers: a value that is wholly <...>, or the #PR and YYYY-MM-DD stand-ins.
PLACEHOLDER = re.compile(r'^<[^>]*>\.?$|#PR\b|YYYY-MM-DD|\bTODO\b|\bTBD\b')
CHANGED = re.compile(r'^- \*\*Changed:\*\*[ \t]*(.*)$', re.MULTILINE)


# Every record reads "<change>, <date>[, <reason>]". The grammar is fixed; change_ref is applied to the change alone.
# A time of day, with an optional zone: not a reason by itself.
TIME = re.compile(r'(?<![\w:])T?\d{1,2}(?::\d{2}){1,2}(?:\.\d+)?(?:[ \t]*(?i:[ap]\.?m\.?)(?![\w]))?'
                  r'(?:[ \t]*(?:(?i:z|utc|gmt)|[A-Z]{3,4}|[+-]\d{2}:?\d{2})(?![\w:]))?(?![\w:])')
# A reason that is only a time, with any zone written any way (CET, cet, Europe/Berlin, +01:00).
TIME_ONLY = re.compile(r'T?\d{1,2}(?::\d{2}){1,2}(?:\.\d+)?[ \t]*(?:[ap]\.?m\.?)?[ \t]*'
                       r'(?:z|[a-z]{2,5}|[a-z]+(?:/[a-z_+-]+)+|[+-]\d{2}:?\d{2})?[ \t.]*', re.IGNORECASE)
RECORD = re.compile(r'(.+?), (\d{4}-\d{2}-\d{2})(?:(?:[,;:][ \t]*|[ \t]+)(.*))?')


def parts(value, change_ref):
    """(change, date, reason) when the change matches change_ref whole and the date exists, else None."""
    found = RECORD.fullmatch(value.strip())
    if not found or PLACEHOLDER.search(found[1]) or not re.fullmatch(change_ref, found[1]):
        return None
    try:
        date.fromisoformat(found[2])
    except ValueError:
        return None
    return found[1], found[2], ' '.join((found[3] or '').split())


def record(value, change_ref):
    """parts() with a real reason: separated from the date, with words in it, and no template marker."""
    found = parts(value, change_ref)
    if (not found or TIME_ONLY.fullmatch(found[2]) or not re.search(r'[^\W\d_]{2,}', TIME.sub(' ', found[2]))
            or PLACEHOLDER.search(found[2])):
        return None
    return found


def key(value):
    """What a record says, whatever change_ref accepts: (change, date, reason) with spaces collapsed."""
    found = RECORD.fullmatch(value.strip())
    if not found:
        return ' '.join(value.split())
    return found[1], found[2], ' '.join((found[3] or '').split())


def valid_changes(body, change_ref):
    """The parsed (change, date, reason) of each valid Changed line, in order."""
    return [found for found in (record(value, change_ref) for value in CHANGED.findall(body)) if found]


def without_fences(text):
    """The text with fenced code blanked line by line, so examples are not parsed as entries."""
    out, fence = [], None
    for line in text.split('\n'):
        mark = FENCE.match(line)
        if fence:
            out.append('')
            if mark and mark[1][0] == fence[0] and len(mark[1]) >= len(fence):
                fence = None
        elif mark:
            fence = mark[1]
            out.append('')
        else:
            out.append(line)
    return '\n'.join(out)


def parse(text):
    """({'Active': {id: (line, fields, body)}, 'Retired': {...}}, duplicates), or None without both sections."""
    text = without_fences(text)
    if [m[1] for m in SECTION.finditer(text)] != ['Active', 'Retired']:
        return None
    sections, duplicates = {'Active': {}, 'Retired': {}}, []
    marks = [(m.start(), m[1]) for m in SECTION.finditer(text)]
    for i, (start, name) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(text)
        body = text[start:end]
        heads = list(ENTRY.finditer(body))
        for j, head in enumerate(heads):
            stop = heads[j + 1].start() if j + 1 < len(heads) else len(body)
            line = text.count('\n', 0, start + head.start()) + 1
            fields = dict(FIELD.findall(body[head.end():stop]))
            if any(head[1] in section for section in sections.values()):
                duplicates.append((line, head[1]))
            sections[name][head[1]] = (line, fields, body[head.end():stop])
    return sections, duplicates


def complete(fields, body, retired, change_ref):
    filled = {}
    for name in FIELDS + (('Retired',) if retired else ()):
        value = fields.get(name, '').strip()
        if not value or PLACEHOLDER.search(value):
            yield f'fill in **{name}:**'
        else:
            filled[name] = value
    if 'Scope' in filled and filled['Scope'] not in SCOPES:
        yield f"Scope is one of {', '.join(SCOPES)}"
    for name in ('Added', 'Retired'):
        if name in filled and not parts(filled[name], change_ref):
            yield f'{name} starts with the change and the date, e.g. "#12, 2026-01-31" or "local-adopt-guards, 2026-01-31"'
    if 'Retired' in filled and parts(filled['Retired'], change_ref) and not record(filled['Retired'], change_ref):
        yield 'Retired gives the reason after the change and date'
    seen = set()
    for value in CHANGED.findall(body):
        found = record(value, change_ref)
        if found and found in seen:
            yield 'each Changed line records a different change; remove the repeated one'
        seen.add(found)
        if not found:
            yield 'each Changed line gives the change, the date and the reason, e.g. "#12, 2026-01-31, generated code moved"'


def elsewhere(context, path):
    """Problems with config.enforced_elsewhere."""
    for rule_id, value in context.config.enforced_elsewhere.items():
        if not (isinstance(value, tuple) and len(value) == 2 and WHERE.fullmatch(value[0])):
            yield path, 1, f"{rule_id}: enforced_elsewhere takes ('test_command' or 'ci:<job>', file): fix guards/config.json"
            continue
        if value[0] == 'test_command' and not context.config.test_command:
            yield path, 1, f'{rule_id} is said to run in test_command, which runs nothing: set test_command or move the rule'
        target = context.root / value[1]
        if not target.is_file() or not re.search(rf'(?<![\w-]){re.escape(rule_id)}(?![\w-])', read(target)):
            yield path, 1, f'{rule_id} is said to be configured in {value[1]}, which does not name it: fix guards/config.json'


def checked(context):
    config = context.config
    path = context.root / config.history
    if not path.is_file():
        yield path, 1, f'missing: record every rule in {config.history}'
        return
    parsed = parse(read(path))
    if parsed is None:
        yield path, 1, 'needs exactly one "## Active" section followed by one "## Retired" section'
        return
    sections, duplicates = parsed
    for line, rule_id in duplicates:
        yield path, line, f'{rule_id} has more than one entry: keep one, in Active or Retired'
    for name, entries in sections.items():
        for rule_id, (line, fields, body) in entries.items():
            for problem in complete(fields, body, name == 'Retired', config.change_ref):
                yield path, line, f'{rule_id}: {problem}'
    yield from elsewhere(context, path)
    expected = set(context.rules) | set(config.enforced_elsewhere)
    active = sections['Active']
    for rule_id in sorted(expected - set(active)):
        yield path, 1, f'{rule_id} has no Active entry: add one (or move it back from Retired)'
    for rule_id in sorted(set(active) - expected):
        yield path, active[rule_id][0], (f'{rule_id} is Active but nothing enforces it: register it, name it in '
                                         'config.enforced_elsewhere, or move it to Retired')
    for rule_id, scope in sorted(context.rules.items()):
        recorded = active.get(rule_id, (0, {}, ''))[1].get('Scope')
        if recorded in SCOPES and recorded != scope:
            yield path, active[rule_id][0], f'{rule_id}: the rule is registered with scope {scope}, not {recorded}'
    if context.base:
        before_rel = base_path(context, 'history')  # where the history was, if it moved
        raw = text_at_base(context, before_rel)
        if raw is not None:
            before = parse(raw)
            if before is None:
                yield path, 1, f'{before_rel} at {context.base} has no Active and Retired sections to compare with'
                return
            now = set(active) | set(sections['Retired'])
            for rule_id in sorted((set(before[0]['Active']) | set(before[0]['Retired'])) - now):
                yield path, 1, f'{rule_id} was deleted from the history: entries are never deleted; move it to Retired'
            current = dict(sections['Retired'], **active)
            for section in before[0].values():
                for rule_id, (_, _, body) in sorted(section.items()):
                    if rule_id not in current:
                        continue
                    kept = {' '.join(value.split()) for value in CHANGED.findall(current[rule_id][2])}
                    for value in CHANGED.findall(body):
                        if ' '.join(value.split()) not in kept:
                            yield path, current[rule_id][0], (
                                f'{rule_id}: the Changed line "{value.strip()}" was edited or removed: '
                                'Changed lines are never edited or deleted; add a new one')


RULES = (
    Rule('guard-history', 'repo', 'rules without a complete history entry, and deleted entries', checked),
)
