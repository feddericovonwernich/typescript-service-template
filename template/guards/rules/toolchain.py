"""toolchain-config-not-loosened: with a base, the lint and compiler configuration only loosens on record.

The base revision's tree (every file Git tracks under the root) is written to a temporary folder
whose node_modules links to the installed packages, and both trees are resolved the same way by
toolchain_facts.mjs: ESLint's own lookup (nested config files included) for every lintable file of
the current tree, and TypeScript's own parser for tsconfig.json and tsconfig.test.json, extends
included. Loosening means:
- a file ESLint no longer lints, a new global ignore pattern (even one no file matches yet), or a
  new ESLint configuration file besides the root eslint.config.mjs;
- a rule turned off, downgraded or dropped, or its options changed (in either direction: they are
  compared as data);
- other per-file ESLint settings changed: language options (parser, project), settings or the
  processor, or a plugin removed;
- weaker reporting of unused disable directives or inline configs, or inline configuration newly
  allowed;
- any compiler option changed other than a strictness flag turned on (noCheck, paths, types, outDir
  and the rest), and a strictness flag turned off;
- a tsconfig whose include or files lose an entry, whose exclude gains one, or that is gone;
- a base whose configuration cannot be resolved.
Each needs a new valid `- **Changed:** <change>, <date>, <what and why>` line in this rule's
history entry. Without a base nothing is compared.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from .kit import Rule, base_path, git, owned_files, read, repository_paths, text_at_base
from .settings import changed_lines, recorded

RULE_ID = 'toolchain-config-not-loosened'
FACTS = Path(__file__).resolve().parent / 'toolchain_facts.mjs'
WHERE = 'eslint.config.mjs'
CONFIGS = (WHERE, 'tsconfig.json', 'tsconfig.test.json')
NESTED = re.compile(r'(?:^|/)eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)$')
LINTED = {'.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'}
STRICT_FAMILY = ('noImplicitAny', 'noImplicitThis', 'strictNullChecks', 'strictFunctionTypes',
                 'strictBindCallApply', 'strictPropertyInitialization', 'strictBuiltinIteratorReturn',
                 'useUnknownInCatchVariables', 'alwaysStrict')
STRICT_ON = ('strict', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noImplicitReturns',
             'noFallthroughCasesInSwitch', 'noImplicitOverride', 'noPropertyAccessFromIndexSignature',
             'noUnusedLocals', 'noUnusedParameters', 'verbatimModuleSyntax', 'isolatedModules',
             'forceConsistentCasingInFileNames') + STRICT_FAMILY
SEVERITY = {'off': 0, 'warn': 1, 'error': 2, 0: 0, 1: 1, 2: 2, True: 1, False: 0}
INSTALL = 'run pnpm install --frozen-lockfile --ignore-scripts'
CAUSE = re.compile(r'^(?:[A-Z][A-Za-z]*)?Error\b|^error TS\d+')
DERIVED = ('pathsBasePath', 'configFilePath')  # set by TypeScript from where the file is, not by it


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
    return flags


def eslint_loosened(before, now):
    """{what loosened: [files]} between two {file: resolved config} maps."""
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
        was_other, is_other = was.get('other', {}), is_.get('other', {})
        for key in sorted(set(was_other) | set(is_other)):
            if key == 'plugins':  # a new plugin only adds rules, which are compared above
                if set(was_other.get(key) or ()) - set(is_other.get(key) or ()):
                    found.setdefault('ESLint plugins removed', []).append(rel)
            elif was_other.get(key) != is_other.get(key):
                found.setdefault(f'ESLint {key} changed', []).append(rel)
        was_lo, is_lo = was.get('linterOptions', {}), is_.get('linterOptions', {})
        for key in ('reportUnusedDisableDirectives', 'reportUnusedInlineConfigs'):
            if severity(is_lo.get(key, 0)) < severity(was_lo.get(key, 0)):
                found.setdefault(f'{key} weakened', []).append(rel)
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
    for option in sorted(set(was['options']) | set(is_['options'])):
        if option in STRICT_ON or option in DERIVED:
            continue
        if was['options'].get(option) != is_['options'].get(option):
            yield f'{name} changed compiler option {option}'
    for key in ('include', 'files'):
        dropped = sorted(set(was[key] or ()) - set(is_[key] or ()))
        if dropped:
            yield f'{name} {key} dropped {", ".join(dropped)}'
    added = sorted(set(is_['exclude'] or ()) - set(was['exclude'] or ()))
    if added:
        yield f'{name} exclude added {", ".join(added)}'


def cause(output):
    """The line of a Node or compiler failure that says what failed, not the stack below it."""
    lines = [line.strip() for line in output.strip().splitlines() if line.strip()]
    for line in lines:
        if CAUSE.match(line):
            return line
    return lines[0] if lines else 'no output'


def facts(tree, rels):
    result = subprocess.run(['node', str(FACTS), str(tree)], cwd=tree, input='\n'.join(rels),
                            capture_output=True, text=True)
    if result.returncode:
        raise ValueError(cause(result.stderr or result.stdout))
    return json.loads(result.stdout)


def extract_base(context, into):
    """The base revision's tree under the root, written to `into` with paths relative to the root.

    Read object by object (ls-tree, then cat-file), so .gitattributes export rules cannot drop or
    rewrite a file the way git archive would. Symlinks are kept when they stay inside the tree. Any
    configuration file the base has must come out, or the comparison would see no configuration."""
    listed = git(context.root, 'ls-tree', '-r', '-z', context.base, '--', '.').stdout.decode('utf-8', errors='replace')
    entries = []
    for record in filter(None, listed.split('\0')):
        meta, rel = record.split('\t', 1)
        mode, kind, sha = meta.split()
        if kind == 'blob':
            entries.append((mode, sha, rel))
    batch = subprocess.run(['git', 'cat-file', '--batch'], cwd=context.root, capture_output=True,
                           input=''.join(f'{sha}\n' for _, sha, _ in entries).encode())
    if batch.returncode:
        raise ValueError(f'git cat-file failed: {batch.stderr.decode(errors="replace").strip()}')
    stream, offset = batch.stdout, 0
    top = os.path.realpath(into)
    for mode, sha, rel in entries:
        header_end = stream.index(b'\n', offset)
        header = stream[offset:header_end].split()
        if len(header) != 3:
            raise ValueError(f'{rel} cannot be read at the base: {b" ".join(header).decode(errors="replace")}')
        size = int(header[2])
        body = stream[header_end + 1:header_end + 1 + size]
        offset = header_end + 1 + size + 1
        path = into / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if mode == '120000':
            target = body.decode('utf-8', errors='replace')
            if not os.path.realpath(os.path.join(path.parent, target)).startswith(top + os.sep):
                continue  # a link out of the tree is not followed
            os.symlink(target, path)
        else:
            path.write_bytes(body)
    for name in CONFIGS:
        if text_at_base(context, name) is not None and not (into / name).exists():
            raise ValueError(f'{name} is at the base but was not extracted')


def loosenings(context, rels):
    """(where, what) for each loosening; a base that cannot be resolved is one too."""
    root = context.root
    with tempfile.TemporaryDirectory(prefix='guards-toolchain-base-') as tmp:
        base = Path(tmp)
        try:
            extract_base(context, base)
            os.symlink(root / 'node_modules', base / 'node_modules')
            before = facts(base, rels)
        except (ValueError, OSError, json.JSONDecodeError) as error:
            return [(WHERE, f'the base configuration cannot be resolved ({error})')]
    now = facts(root, rels)
    found = []
    if before['eslint'] is not None:
        for what, hit in eslint_loosened(before['eslint'], now['eslint'] or {}).items():
            shown = ', '.join(hit[:3]) + (f' and {len(hit) - 3} more' if len(hit) > 3 else '')
            found.append((WHERE, f'{what} ({shown})'))
        for pattern in sorted(set(now['globalIgnores']) - set(before['globalIgnores'])):
            found.append((WHERE, f'new global ignore {pattern}'))
    for name, was in sorted(before['tsconfig'].items()):
        found += [(name, what) for what in tsconfig_loosened(name, was, now['tsconfig'].get(name))]
    # Another ESLint configuration overrides the root one for its folder, even before the folder
    # holds a file to compare. Listed first: the rules it drops follow.
    nested = [(WHERE, f'new ESLint configuration {rel}') for rel in repository_paths(context, honor_exclude=False)
              if NESTED.search(rel) and rel != WHERE and text_at_base(context, rel) is None]
    return nested + found


def checked(context):
    if not context.base:
        return
    root = context.root
    if not (root / 'node_modules' / 'eslint').exists() or not (root / 'node_modules' / 'typescript').exists():
        yield root / WHERE, 0, f'ESLint and TypeScript are needed to compare the configuration with the base: {INSTALL}'
        return
    rels = sorted(path.relative_to(root).as_posix() for path in owned_files(context, LINTED, honor_exclude=False))
    try:
        found = loosenings(context, rels)
    except (ValueError, json.JSONDecodeError) as error:
        yield root / WHERE, 0, f'cannot resolve the current lint or compiler configuration: {error}'
        return
    if not found:
        return
    history = context.config.history
    now_text = read(root / history) if (root / history).is_file() else None
    base_text = text_at_base(context, base_path(context, 'history'))
    if recorded(changed_lines(base_text, RULE_ID), changed_lines(now_text, RULE_ID), context.config.change_ref):
        return
    for where, what in found:
        # A new ESLint configuration explains the losses after it, so it sorts first (line 0).
        line = 0 if what.startswith('new ESLint configuration') else 1
        yield root / where, line, (f'{what}: loosening the lint or compiler configuration needs a new '
                                f'"- **Changed:** <change>, <date>, <why>" line in the {RULE_ID} history entry')


RULES = (Rule(RULE_ID, 'repo', 'lint or compiler configuration loosened without a recorded reason', checked),)
