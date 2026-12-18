"""file-size: source files stay under a limit; existing large files sit in a baseline that only shrinks.

The baseline ({"path": lines}) is never deleted: an empty baseline means the rule is strict. With a
base revision (CI passes the PR base), entries may only disappear or go down, never appear or grow;
a baseline that moved is compared with its old path at the base.
Without a base, only freshness is checked, so a local run cannot prove monotonicity.
"""
import json

from .kit import Rule, at_base, base_path, owned_files, read, relative, text_at_base


def lines(path):
    data = path.read_bytes()
    return data.count(b'\n') + (1 if data and not data.endswith(b'\n') else 0)


def load(raw, where):
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise ValueError(f'{where} is not JSON: {error}')
    if not isinstance(data, dict) or not all(isinstance(k, str) and type(v) is int for k, v in data.items()):
        raise ValueError(f'{where} must map paths to line counts')
    return data


def oversized(context):
    config = context.config
    baseline_path = context.root / config.size_baseline
    before_rel = base_path(context, 'size_baseline') if context.base else None
    if not baseline_path.is_file():
        if context.base and at_base(context, before_rel) is not None:
            yield baseline_path, 1, 'the baseline was deleted: keep it, empty ({}) once no file is over the limit'
        else:
            yield baseline_path, 1, 'missing: create it with the files over the limit today, or {} if none'
        return
    try:
        baseline = load(read(baseline_path), config.size_baseline)
        raw = text_at_base(context, before_rel) if context.base else None  # where it was, if it moved
        before = load(raw, f'{before_rel} at {context.base}') if raw is not None else None
    except ValueError as error:
        yield baseline_path, 1, str(error)
        return
    limit = config.size_limit
    seen = set()
    for path in owned_files(context, config.size_extensions):
        rel = relative(context.root, path)
        count = lines(path)
        if count <= limit:
            continue
        seen.add(rel)
        allowed = baseline.get(rel)
        if allowed is None:
            yield path, 1, (f'{count} lines, over {limit}: split it into modules that each own one concept, '
                            'named for what they hold')
        elif count > allowed:
            yield path, 1, f'{count} lines, over its baseline of {allowed}: shrink it, never grow it'
        elif count < allowed:
            yield path, 1, f'shrank to {count} lines: lower its entry in {config.size_baseline} to {count}'
    for rel in sorted(set(baseline) - seen):
        yield baseline_path, 1, f'{rel} is no longer over {limit} lines: remove its entry'
    if before is not None:
        for rel, allowed in sorted(baseline.items()):
            if rel not in before:
                yield baseline_path, 1, (f'{rel} is new in the baseline: the baseline only shrinks; split the file '
                                         '(a renamed large file is split, not carried over)')
            elif allowed > before[rel]:
                yield baseline_path, 1, f'{rel} rose from {before[rel]} to {allowed}: the baseline only shrinks'


RULES = (
    Rule('file-size', 'code', 'source files over the size limit, and a baseline that appears or grows', oversized),
)
