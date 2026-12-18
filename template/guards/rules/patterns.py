"""Pattern rules: text a repository allows only in the files that own it, declared in guards/config.json.

Each entry of `patterns` is a rule of its own, with its own id and HISTORY.md entry: a regular
expression, the files it applies to, the files allowed to contain it (its owners), and what to do
instead. Globs are root-relative, in the kit's dialect (* ? [set] within a folder, ** across
folders). Matching is line by line and lexical: comments and strings count too. `exclude` does not
apply: `files` and `owners` scope the rule, and `skip` leaves out files the repository does not own
(vendored or generated code). A pattern whose files match nothing is a breach, so a
mistyped glob cannot leave the rule inert: each `files` glob must match at least one file (owners
and binary files count as matched; skipped files do not). Where the language's linter has the same rule, use it
through command_rule instead.
"""
import re

from .kit import Rule, glob, owned_files, relative
from .options import CONFIG_FILE, Config


def rule(pattern):
    expression = re.compile(pattern.pattern)
    files = [glob(item) for item in pattern.files]
    owners = [glob(item) for item in pattern.owners]
    skip = [glob(item) for item in pattern.skip]
    message = pattern.message
    if pattern.owners:
        message = f"{message.rstrip('.')}. Allowed only in {', '.join(pattern.owners)}."

    def checked(context):
        matched = set()
        for path in owned_files(context, honor_exclude=False):
            rel = relative(context.root, path)
            hits = {index for index, item in enumerate(files) if item.match(rel)}
            if not hits or any(item.match(rel) for item in skip):
                continue
            matched |= hits
            if any(item.match(rel) for item in owners):
                continue
            raw = path.read_bytes()
            if b'\0' in raw[:8192]:
                continue  # binary
            lines = raw.decode('utf-8', errors='replace').replace('\r\n', '\n').split('\n')
            if lines[-1] == '':
                lines.pop()  # the final line end does not start another line
            for number, line in enumerate(lines, 1):
                if expression.search(line):
                    yield path, number, message
        for index, item in enumerate(pattern.files):
            if index not in matched:
                yield context.root / CONFIG_FILE, 1, (
                    f'pattern {pattern.id}: files glob {item} matches no file in the repository: '
                    'fix the glob, or remove it')

    return Rule(pattern.id, pattern.scope, f'text matching {pattern.pattern} outside its owners', checked)


def rules_for(config):
    return tuple(rule(pattern) for pattern in config.patterns)


def registry(rules, config=None):
    """`rules` plus one rule for each pattern in the configuration. Every id is registered once, and a
    registered rule is not also named in enforced_elsewhere, which is for rules this command does not run."""
    kit_ids = {rule.id for rule in rules}
    rules = tuple(rules) + (rules_for(config) if config is not None else ())
    ids = [rule.id for rule in rules]
    duplicates = sorted({rule_id for rule_id in ids if ids.count(rule_id) > 1})
    if duplicates:
        raise ValueError(f"rule ids registered twice: {', '.join(duplicates)}")
    both = sorted(set(ids) & set(config.enforced_elsewhere if config is not None else ()))
    if both:
        raise ValueError(f"{', '.join(both)}: registered here and also named in enforced_elsewhere; keep one")
    for setting, rule_id in SETTINGS_OF.items():
        if config is not None and getattr(config, setting) != getattr(Config(), setting) and rule_id not in kit_ids:
            raise ValueError(f'{setting} is set in guards/config.json, but {rule_id} is not registered: restore its '
                             'module, its check and its line in guards/rules/__init__.py and move its entry back to '
                             'Active, or clear the setting')
    return rules


# Settings that configure one kit rule: setting one while its rule is not registered would do nothing.
SETTINGS_OF = {'layout': 'layout', 'generated': 'generated-files-current',
               'skill_harnesses': 'agent-skills-discoverable', 'skills_folder': 'agent-skills-discoverable'}


RULES = ()  # pattern rules come from the configuration: see rules_for
