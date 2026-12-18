"""guard-config: with a base, guards/config.json only loosens when HISTORY.md records why.

Loosening means a higher size_limit, a new exclude prefix (recorded by every registered rule it
hides: file-size and relative-links-resolve), a dropped size extension, a moved baseline or history
file, a different change_ref, a rule removed from enforced_elsewhere or moved to another place, any
change to test_command (runtime rules and the product tests run through it), a layout folder dropped
or given a glob it did not have (even one an old glob covers: globs are compared as text), a
different skills_folder or a dropped skill harness, a generated file dropped or given another
command, and a pattern removed or changed in anything but its message. Each needs a new valid
`- **Changed:** <change>, <date>, <what and why>` line in the affected rule's history entry, or the
entry moved to Retired in the same change with a valid `- **Retired:**` record. The base's settings are read as data, never run. A setting the base file did not
set is compared with the kit's default. A moved data file is still compared with its old path by
the rule that owns it, so a recorded move never resets a ratchet.
"""
from .history import CHANGED, key, parse, record
from .kit import Rule, base_config, base_path, read, text_at_base
from .options import CONFIG_FILE


EXCLUDE_READERS = ('file-size', 'relative-links-resolve')  # the rules that skip excluded paths


def loosened(before, now, registered=EXCLUDE_READERS):
    """(rule id the change affects, what loosened) for each loosening."""
    if now.size_limit > before.size_limit:
        yield 'file-size', f'size_limit rose from {before.size_limit} to {now.size_limit}'
    for prefix in sorted(set(now.exclude) - set(before.exclude)):
        for rule_id in EXCLUDE_READERS:
            if rule_id in registered:
                yield rule_id, f'exclude gained {prefix}'
    for suffix in sorted(set(before.size_extensions) - set(now.size_extensions)):
        yield 'file-size', f'size_extensions dropped {suffix}'
    for name, rule_id in (('size_baseline', 'file-size'), ('history', 'guard-history'), ('change_ref', 'guard-history')):
        if getattr(now, name) != getattr(before, name):
            yield rule_id, f'{name} changed'
    for rule_id, where in sorted(before.enforced_elsewhere.items()):
        if rule_id not in now.enforced_elsewhere:
            yield rule_id, f'{rule_id} left enforced_elsewhere'
        elif now.enforced_elsewhere[rule_id] != where:
            yield rule_id, f'{rule_id} moved from {where[0]} to {now.enforced_elsewhere[rule_id][0]}'
    for folder, patterns in sorted(before.layout.items()):
        shown = folder or '.'
        if folder not in now.layout:
            yield 'layout', f'layout no longer restricts {shown}/'
        else:
            for pattern in sorted(set(now.layout[folder]) - set(patterns)):
                yield 'layout', f'layout now allows {pattern} in {shown}/'
    if now.skills_folder != before.skills_folder:
        yield 'agent-skills-discoverable', 'skills_folder changed'
    for harness in sorted(set(before.skill_harnesses) - set(now.skill_harnesses)):
        yield 'agent-skills-discoverable', f'skill_harnesses dropped {harness}'
    for rel, argv in sorted(before.generated.items()):
        if rel not in now.generated:
            yield 'generated-files-current', f'generated dropped {rel}'
        elif now.generated[rel] != argv:
            yield 'generated-files-current', f'the command that generates {rel} changed'
    current = {pattern.id: pattern for pattern in now.patterns}
    for pattern in before.patterns:
        if pattern.id not in current:
            yield pattern.id, f'pattern {pattern.id} was removed'
        elif (current[pattern.id].scope, current[pattern.id].pattern, current[pattern.id].files,
              current[pattern.id].owners, current[pattern.id].skip) != (
                pattern.scope, pattern.pattern, pattern.files, pattern.owners, pattern.skip):
            yield pattern.id, f'pattern {pattern.id} changed its scope, pattern, files, owners or skip'
    if now.test_command != before.test_command:  # null (not set up) and [] (no product tests) differ too
        yield 'guard-config', 'test_command changed (runtime rules and the product tests run through it)'


def retired_here(base_text, now_text, rule_id, change_ref):
    """Whether this change moves the rule's entry to Retired with a valid Retired record."""
    now = parse(now_text) if now_text is not None else None
    before = parse(base_text) if base_text is not None else None
    if not now or rule_id not in now[0]['Retired'] or (before and rule_id in before[0]['Retired']):
        return False
    return record(now[0]['Retired'][rule_id][1].get('Retired', ''), change_ref)


def changed_lines(text, rule_id):
    """Every Changed value in one rule's entry, valid or not."""
    parsed = parse(text) if text is not None else None
    for section in (parsed[0].values() if parsed else ()):
        if rule_id in section:
            return CHANGED.findall(section[rule_id][2])
    return []


def recorded(before, now, change_ref):
    """Whether `now` adds a record: more distinct records than the base, and one the base did not say,
    valid under the current change_ref. Records are compared by what they say, not by which pattern
    accepts them, so changing change_ref neither creates nor removes old records. guard-history also
    keeps old Changed lines append-only."""
    said = {key(value) for value in before}
    added = [value for value in now if key(value) not in said]
    return (len({key(value) for value in now}) > len(said)
            and any(record(value, change_ref) for value in added))


def checked(context):
    if not context.base:
        return
    where = context.root / CONFIG_FILE
    try:
        before = base_config(context)
    except ValueError as error:
        yield where, 1, f'cannot read the base settings: {error}'
        return
    if before is None:
        return
    history_now = context.root / context.config.history
    now_text = read(history_now) if history_now.is_file() else None
    base_text = text_at_base(context, base_path(context, 'history'))
    change_ref = context.config.change_ref
    for rule_id, what in loosened(before[0], context.config, set(context.rules)):
        if retired_here(base_text, now_text, rule_id, change_ref):
            continue
        if not recorded(changed_lines(base_text, rule_id), changed_lines(now_text, rule_id), change_ref):
            yield where, 1, (f'{what}: loosening a guard needs a new "- **Changed:** <change>, <date>, <why>" line '
                             f'in the {rule_id} history entry, or the entry moved to Retired with its record')


RULES = (
    Rule('guard-config', 'repo', 'guard configuration loosened without a recorded reason', checked),
)
