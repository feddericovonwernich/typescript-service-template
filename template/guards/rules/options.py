"""The kit's configuration: its defaults, and the adopter's values read from guards/config.json.

The values are data, never code, so the guard-config rule can compare them with the base revision
without running anything from it. Keys starting with "_" are comments. Defaults live here, in kit
code, so the kit's own checks never depend on what the adopter sets.
"""
from dataclasses import dataclass, field, fields
import json
import re
from typing import Mapping, Optional, Tuple

CONFIG_FILE = 'guards/config.json'
# Source files the size rule counts by default.
SOURCE_EXTENSIONS = frozenset((
    '.py', '.pyi', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte',
    '.go', '.rs', '.java', '.kt', '.kts', '.scala', '.groovy', '.cs', '.fs', '.vb', '.swift', '.m', '.mm',
    '.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.rb', '.php', '.ex', '.exs', '.erl', '.clj',
    '.dart', '.lua', '.r', '.jl', '.sh', '.bash', '.zsh', '.ps1', '.sql',
))
SCOPES = ('code', 'tests', 'docs', 'repo', 'runtime')
# How a history entry names a change: a GitHub PR (#12), a GitLab merge request (!12), a commit,
# a tracker id (ABC-12), or local-<name> where there is no hosting or no PR yet.
CHANGE_REF = r'(?:#\d+|!\d+|[0-9a-f]{7,40}|[A-Z][A-Z0-9]+-\d+|local-[A-Za-z0-9][\w.-]*)'
# Where a rule recorded in enforced_elsewhere runs: the product tests, or a named CI job.
WHERE = re.compile(r'test_command|ci:\S.*')
EXTENSION = re.compile(r'\.[A-Za-z0-9_+-]+')


RULE_ID = re.compile(r'[a-z][a-z0-9]*(?:-[a-z0-9]+)*')
# The kit's own rule ids: a pattern never takes one, even when that rule's module was removed.
KIT_RULE_IDS = frozenset(('file-size', 'relative-links-resolve', 'layout', 'agent-skills-discoverable',
                          'generated-files-current', 'guard-history', 'guard-config'))


@dataclass(frozen=True)
class Pattern:
    """A text pattern allowed only in its owners: each one is a rule of its own, with its own history entry."""
    id: str
    scope: str
    pattern: str
    files: Tuple[str, ...]  # globs for the files it applies to, e.g. "tests/**/*.py"
    message: str  # what to do instead
    owners: Tuple[str, ...] = ()  # globs for the files allowed to contain it
    skip: Tuple[str, ...] = ()  # globs for files the repository does not own (vendored, generated)


@dataclass(frozen=True)
class Config:
    test_command: Optional[Tuple[str, ...]] = None
    exclude: Tuple[str, ...] = ()
    size_limit: int = 500
    size_extensions: frozenset = SOURCE_EXTENSIONS
    size_baseline: str = 'guards/size-baseline.json'
    history: str = 'guards/HISTORY.md'
    change_ref: str = CHANGE_REF
    enforced_elsewhere: Mapping[str, Tuple[str, str]] = field(default_factory=dict)
    layout: Mapping[str, Tuple[str, ...]] = field(default_factory=dict)  # folder -> allowed entry names
    skills_folder: str = '.agent/skills'
    skill_harnesses: Tuple[str, ...] = ()  # e.g. .claude/skills: each must link every skill
    generated: Mapping[str, Tuple[str, ...]] = field(default_factory=dict)  # file -> argv that prints it
    patterns: Tuple[Pattern, ...] = ()


def _strings(value, name):
    if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
        raise ValueError(f'{name} must be a list of non-empty strings')
    if any('\0' in item for item in value):
        raise ValueError(f'{name}: a string holds a NUL character')
    return value


def parse(text, where=CONFIG_FILE, base=False):
    """(Config, the keys the file sets). Raises ValueError naming the problem.

    `base` reads the settings of the revision a change is compared with. There, exclude is read as
    earlier kits read it: literal prefixes without a trailing slash, any spelling, each counted once.
    A prefix that never matched under them (./src) is then new when written canonically (src)."""
    try:
        data = json.loads(text)
    except ValueError as error:
        raise ValueError(f'{where} is not JSON: {error}')
    if not isinstance(data, dict):
        raise ValueError(f'{where} must be a JSON object')
    values = {key: value for key, value in data.items() if not key.startswith('_')}
    known = {item.name for item in fields(Config)}
    unknown = sorted(set(values) - known)
    if unknown:
        raise ValueError(f"{where}: unknown setting(s) {', '.join(unknown)}")
    out = {}
    for key, value in values.items():
        name = f'{where}: {key}'
        if key == 'test_command':
            out[key] = None if value is None else tuple(_strings(value, name))
        elif key == 'exclude':
            if base:  # as earlier kits read it: literal prefixes, without a trailing slash
                out[key] = tuple(dict.fromkeys(item.rstrip('/') for item in _strings(value, name)))
                continue
            prefixes = []
            for item in _strings(value, name):
                prefix = _path(item, name, root=False)
                if prefix != item.rstrip('/'):
                    raise ValueError(f'{name}: write {item!r} as {prefix + "/"!r}, relative to the root')
                if prefix in prefixes:
                    raise ValueError(f'{name}: a prefix is listed twice')
                prefixes.append(prefix)
            prefixes = tuple(prefixes)
            out[key] = prefixes
        elif key == 'size_extensions':
            suffixes = frozenset(item if item.startswith('.') else '.' + item
                                 for item in (raw.lower() for raw in _strings(value, name)))
            bad = sorted(item for item in suffixes if not EXTENSION.fullmatch(item))
            if bad:
                raise ValueError(f"{name}: {', '.join(bad)} is not a file extension like \".ts\"")
            out[key] = suffixes
        elif key == 'size_limit':
            if type(value) is not int or value < 1:
                raise ValueError(f'{name} must be a positive integer')
            out[key] = value
        elif key == 'enforced_elsewhere':
            if not isinstance(value, dict):
                raise ValueError(f'{name} must map rule ids to [where it runs, file]')
            pairs = {}
            for rule_id, pair in value.items():
                pair = _strings(pair, f'{name}.{rule_id}')
                if len(pair) != 2 or not WHERE.fullmatch(pair[0]):
                    raise ValueError(f'{name}.{rule_id} must be ["test_command" or "ci:<job name>", "file that names the rule"]')
                pairs[rule_id] = tuple(pair)
            out[key] = pairs
        elif key == 'layout':
            out[key] = _layout(value, name)
        elif key == 'skill_harnesses':
            harnesses = tuple(_path(item, name, root=False) for item in _strings(value, name))
            if len(set(harnesses)) != len(harnesses):
                raise ValueError(f'{name}: a folder is listed twice')
            out[key] = harnesses
        elif key == 'generated':
            if not isinstance(value, dict):
                raise ValueError(f'{name} must map a file to the command that prints it, e.g. {{"api.json": ["make", "api"]}}')
            generated = {}
            for rel, argv in value.items():
                path = _path(rel, name, root=False)
                if path in generated:
                    raise ValueError(f'{name}: {rel!r} names a file already listed')
                argv = _strings(argv, f'{name}.{rel}')
                if not argv:
                    raise ValueError(f'{name}.{rel} must be a command, e.g. ["./scripts/cli-docs"]')
                generated[path] = tuple(argv)
            out[key] = generated
        elif key == 'patterns':
            out[key] = _patterns(value, name)
        else:
            if not isinstance(value, str) or not value:
                raise ValueError(f'{name} must be a non-empty string')
            if key == 'skills_folder':
                value = _path(value, name, root=False)
            if key == 'change_ref':
                try:
                    re.compile(value)
                except (re.error, OverflowError, RecursionError) as error:
                    raise ValueError(f'{name} is not a valid regular expression: {error}')
            out[key] = value
    return Config(**out), frozenset(out)


def _path(value, name, root=True):
    """A path relative to the repository root, with forward slashes and no "." or empty parts; '' is the root."""
    if not isinstance(value, str):
        raise ValueError(f'{name}: {value!r} must be a path')
    text = value.replace('\\', '/')
    parts = [part for part in text.split('/') if part not in ('', '.')]
    if text.startswith('/') or (parts and re.match(r'[A-Za-z]:', parts[0])) or '..' in parts:
        raise ValueError(f'{name}: {value!r} must be a path inside the repository, relative to its root')
    if not parts and not root:
        raise ValueError(f'{name}: {value!r} must name something inside the repository, not its root')
    return '/'.join(parts)


def glob(pattern):
    """A compiled glob over root-relative, forward-slash paths. * ? and [set] stay within one folder
    ([!set] negates); ** crosses folders. Raises ValueError for a set that never closes."""
    out, i = '', 0
    while i < len(pattern):
        if pattern.startswith('**/', i):
            out, i = out + '(?:.*/)?', i + 3
        elif pattern.startswith('**', i):
            out, i = out + '.*', i + 2
        elif pattern[i] == '*':
            out, i = out + '[^/]*', i + 1
        elif pattern[i] == '?':
            out, i = out + '[^/]', i + 1
        elif pattern[i] == '[':
            j = i + 1
            negate = pattern[j:j + 1] in ('!', '^')
            j += negate
            j = pattern.find(']', j + 1 if pattern[j:j + 1] == ']' else j)
            if j < 0:
                raise ValueError(f'{pattern!r}: "[" opens a set that never closes')
            body = ''.join('\\' + char if char in '\\[]^' else char for char in pattern[i + 1 + negate:j])
            out, i = out + '(?!/)[' + ('^' if negate else '') + body + ']', j + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    try:
        return re.compile(out + r'\Z')
    except re.error as error:
        raise ValueError(f'{pattern!r} is not a valid glob: {error}')


def _glob(value, name):
    """A root-relative glob, normalized like a path ("./" and backslashes dropped) and checked."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{name}: {value!r} must be a non-empty glob')
    rel = _path(value, name, root=False)
    glob(rel)
    return rel


def _layout(value, name):
    if not isinstance(value, dict):
        raise ValueError(f'{name} must map a folder to the entry names allowed in it, e.g. {{".": ["src/", "README.md"]}}')
    out = {}
    for folder, allowed in value.items():
        rel = _path(folder, name)
        for entry in _strings(allowed, f'{name}.{folder}'):
            if '/' in entry.rstrip('/') or '\\' in entry or entry.rstrip('/') in ('', '.', '..'):
                raise ValueError(f'{name}.{folder}: {entry!r} must be one entry name or glob, with "/" at the end for a folder')
            try:
                glob(entry.rstrip('/'))
            except ValueError as error:
                raise ValueError(f'{name}.{folder}: {error}')
        if rel in out:
            raise ValueError(f'{name}: {folder!r} is listed twice')
        out[rel] = tuple(allowed)
    return out


def _patterns(value, name):
    if not isinstance(value, list):
        raise ValueError(f'{name} must be a list of patterns')
    out, seen = [], set()
    for index, item in enumerate(value):
        where = f'{name}[{index}]'
        if not isinstance(item, dict):
            raise ValueError(f'{where} must be an object')
        extra = sorted(set(item) - {'id', 'scope', 'pattern', 'files', 'owners', 'skip', 'message'} - {k for k in item if k.startswith('_')})
        if extra:
            raise ValueError(f"{where}: unknown key(s) {', '.join(extra)}")
        rule_id = item.get('id')
        if not isinstance(rule_id, str) or not RULE_ID.fullmatch(rule_id) or rule_id in seen or rule_id in KIT_RULE_IDS:
            raise ValueError(f'{where}: id must be a new lowercase rule id like "no-sleep-in-tests", not a kit rule id')
        seen.add(rule_id)
        if item.get('scope') not in SCOPES:
            raise ValueError(f"{where}: scope must be one of {', '.join(SCOPES)}")
        for key in ('pattern', 'message'):
            if not isinstance(item.get(key), str) or not item[key].strip():
                raise ValueError(f'{where}: {key} must be a non-empty string')
        try:
            re.compile(item['pattern'])
        except (re.error, OverflowError, RecursionError) as error:
            raise ValueError(f'{where}: pattern is not a valid regular expression: {error}')
        files = tuple(_glob(glob_, f'{where}.files') for glob_ in _strings(item.get('files'), f'{where}.files'))
        if not files:
            raise ValueError(f'{where}.files must list at least one glob, e.g. "tests/**/*.py"')
        lists = {}
        for key in ('owners', 'skip'):
            if not isinstance(item.get(key, []), list):
                raise ValueError(f'{where}.{key} must be a list of globs')
            lists[key] = tuple(_glob(glob_, f'{where}.{key}') for glob_ in item.get(key, []))
        out.append(Pattern(rule_id, item['scope'], item['pattern'], files, item['message'].strip(), **lists))
    return tuple(out)
