"""toolchain-config-not-loosened: with a base, the lint and compiler configuration only loosens on record.

The base's eslint.config.mjs, tsconfig.json and tsconfig.test.json are copied to a temporary
folder whose node_modules links to the installed packages, and resolved, as the
current ones are, by toolchain_facts.mjs: ESLint's own calculateConfigForFile and isPathIgnored for
every lintable file of the current tree, and TypeScript's own parser for each tsconfig, extends
included. Loosening means a file ESLint no longer lints, a rule turned off, downgraded or dropped, a
rule's options changed (in either direction: they are compared as data), a weaker report of unused
disable directives, inline configuration newly allowed, a strictness flag turned off, or a tsconfig
that covers less (an include entry dropped, an exclude entry or file dropped or added) or is gone.
Each needs a new valid `- **Changed:** <change>, <date>, <what and why>` line in this rule's
history entry. Without a base nothing is compared.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from .kit import Rule, base_path, git, owned_files, read, text_at_base
from .settings import changed_lines, recorded

RULE_ID = 'toolchain-config-not-loosened'
FACTS = Path(__file__).resolve().parent / 'toolchain_facts.mjs'
FILES = ('eslint.config.mjs', 'tsconfig.json', 'tsconfig.test.json')
LINTED = {'.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'}
STRICT_FAMILY = ('noImplicitAny', 'noImplicitThis', 'strictNullChecks', 'strictFunctionTypes',
                 'strictBindCallApply', 'strictPropertyInitialization', 'strictBuiltinIteratorReturn',
                 'useUnknownInCatchVariables', 'alwaysStrict')
STRICT_ON = ('strict', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noImplicitReturns',
             'noFallthroughCasesInSwitch', 'noImplicitOverride', 'noPropertyAccessFromIndexSignature',
             'noUnusedLocals', 'noUnusedParameters', 'verbatimModuleSyntax', 'isolatedModules',
             'forceConsistentCasingInFileNames')
STRICT_OFF = ('allowUnreachableCode', 'allowUnusedLabels')  # strict when explicitly false
SEVERITY = {'off': 0, 'warn': 1, 'error': 2, 0: 0, 1: 1, 2: 2}
INSTALL = 'run pnpm install --frozen-lockfile --ignore-scripts'


def severity(entry):
    value = entry[0] if isinstance(entry, list) and entry else entry
    return SEVERITY.get(value, 0)


def options(entry):
    return entry[1:] if isinstance(entry, list) else []


def strict_flags(opts):
    """Each strictness flag's effective value: a strict-family flag follows strict unless set."""
    flags = {name: bool(opts.get(name)) for name in STRICT_ON}
    for name in STRICT_FAMILY:
        flags[name] = bool(opts[name]) if name in opts else bool(opts.get('strict'))
    for name in STRICT_OFF:
        flags[name] = opts.get(name) is False
    return flags


def eslint_loosened(before, now):
    """What loosened between two {file: resolved config} maps, keyed by what, with the files it hits."""
    found = {}
    for rel, was in sorted(before.items()):
        if was.get('ignored'):
            continue
        is_ = now.get(rel) or {'ignored': True}
        if is_.get('ignored'):
            found.setdefault('ESLint no longer lints the file', []).append(rel)
            continue
        for rule, entry in sorted(was.get('rules', {}).items()):
            if severity(entry) == 0:
                continue
            current = is_.get('rules', {}).get(rule)
            if current is None or severity(current) < severity(entry):
                found.setdefault(f'{rule} turned off or downgraded', []).append(rel)
            elif options(current) != options(entry):
                found.setdefault(f'{rule} options changed', []).append(rel)
        was_lo, is_lo = was.get('linterOptions', {}), is_.get('linterOptions', {})
        if severity(is_lo.get('reportUnusedDisableDirectives', 0)) < severity(was_lo.get('reportUnusedDisableDirectives', 0)):
            found.setdefault('unused disable directives reported less strictly', []).append(rel)
        if was_lo.get('noInlineConfig') and not is_lo.get('noInlineConfig'):
            found.setdefault('inline configuration allowed', []).append(rel)
    return found


def tsconfig_loosened(name, was, is_):
    if is_ is None:
        yield f'{name} is gone'
        return
    before, now = strict_flags(was['options']), strict_flags(is_['options'])
    for flag in sorted(before):
        if before[flag] and not now[flag]:
            yield f'{name} turned off {flag}'
    for key in ('include', 'files'):
        dropped = sorted(set(was[key] or ()) - set(is_[key] or ()))
        if dropped:
            yield f'{name} {key} dropped {", ".join(dropped)}'
    added = sorted(set(is_['exclude'] or ()) - set(was['exclude'] or ()))
    if added:
        yield f'{name} exclude added {", ".join(added)}'


def facts(root, config_dir, rels):
    result = subprocess.run(['node', str(FACTS), str(root), str(config_dir)], cwd=root, input='\n'.join(rels),
                            capture_output=True, text=True)
    if result.returncode:
        raise ValueError(' | '.join((result.stderr or result.stdout).strip().splitlines()[-3:]) or 'no output')
    return json.loads(result.stdout)


def base_copy(context):
    """A temporary folder with the base's configuration files and a link to the installed packages."""
    copy = Path(tempfile.mkdtemp(prefix='guards-toolchain-base-'))
    os.symlink(context.root / 'node_modules', copy / 'node_modules')
    for name in FILES:
        text = text_at_base(context, name)
        if text is not None:
            (copy / name).write_text(text, encoding='utf-8')
    return copy


def checked(context):
    if not context.base:
        return
    root = context.root
    if not any(text_at_base(context, name) is not None for name in FILES):
        return
    if not (root / 'node_modules' / 'eslint').exists() or not (root / 'node_modules' / 'typescript').exists():
        yield root / FILES[0], 0, f'ESLint and TypeScript are needed to compare the configuration with the base: {INSTALL}'
        return
    rels = sorted(path.relative_to(root).as_posix() for path in owned_files(context, LINTED, honor_exclude=False))
    copy = base_copy(context)
    try:
        before = facts(root, copy, rels)
        now = facts(root, root, rels)
    except (ValueError, json.JSONDecodeError) as error:
        yield root / FILES[0], 0, f'cannot resolve the lint or compiler configuration: {error}'
        return
    finally:
        shutil.rmtree(copy, ignore_errors=True)
    loosened = []
    if before['eslint'] is not None:
        for what, hit in eslint_loosened(before['eslint'], now['eslint'] or {}).items():
            shown = ', '.join(hit[:3]) + (f' and {len(hit) - 3} more' if len(hit) > 3 else '')
            loosened.append((FILES[0], f'{what} ({shown})'))
    for name, was in sorted(before['tsconfig'].items()):
        loosened += [(name, what) for what in tsconfig_loosened(name, was, now['tsconfig'].get(name))]
    if not loosened:
        return
    history = context.config.history
    now_text = read(root / history) if (root / history).is_file() else None
    base_text = text_at_base(context, base_path(context, 'history'))
    if recorded(changed_lines(base_text, RULE_ID), changed_lines(now_text, RULE_ID), context.config.change_ref):
        return
    for where, what in loosened:
        yield root / where, 1, (f'{what}: loosening the lint or compiler configuration needs a new '
                                f'"- **Changed:** <change>, <date>, <why>" line in the {RULE_ID} history entry')


RULES = (Rule(RULE_ID, 'repo', 'lint or compiler configuration loosened without a recorded reason', checked),)
