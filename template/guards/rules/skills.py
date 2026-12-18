"""agent-skills-discoverable: every skill for agents working here is complete and visible to each harness.

Skills live in `skills_folder` (default .agent/skills), one folder each, with a SKILL.md (a regular
file) whose front matter gives `name:` (the folder's name) and a non-empty `description:`. These
checks run whenever the skills folder exists. Each folder in `skill_harnesses` (e.g. .claude/skills,
.omp/skills) is either one relative link to the skills folder, or holds a relative link to every
skill and nothing else: no copies, no stale, absolute or outside links. Only what Git sees counts:
ignored files are skipped, and an ignored link does not count. Links need a checkout with symlinks
enabled. `exclude` does not apply.
"""
import os
import re
import shlex

from .kit import Rule, read, repository_paths

FRONT = re.compile(r'\A---[ \t]*\n(.*?)\n---[ \t]*(?:\n|\Z)', re.DOTALL)
KEY = re.compile(r'([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$')
BLOCK = re.compile(r'[|>][+-]?[1-9]?[+-]?(?:[ \t]+#.*)?')
NULL = ('', '~', 'null', 'Null', 'NULL')
QUOTED = {"'": re.compile(r"'((?:[^']|'')*)'"), '"': re.compile(r'"((?:[^"\\]|\\.)*)"')}
COLLECTION = re.compile(r'-(?:[ \t]|$)|[^ \t#][^#]*?:(?:[ \t]|$)')  # an indented list item or map key


def scalar(raw):
    """A one-line YAML scalar as text: quotes removed, a trailing # comment dropped, null read as ''.

    Anything outside the subset (an unclosed quote, text after the closing quote, a list or a map)
    reads as '', so a name or description written that way is refused rather than guessed."""
    if raw[:1] in ('"', "'"):
        found = QUOTED[raw[0]].match(raw)
        rest = raw[found.end():].strip() if found else None
        if rest is None or (rest and not rest.startswith('#')):
            return ''
        body = found[1]
        return (body.replace("''", "'") if raw[0] == "'" else re.sub(r'\\(.)', r'\1', body)).strip()
    value = '' if raw.startswith('#') else re.split(r'[ \t]#', raw, maxsplit=1)[0].strip()
    return '' if value in NULL or value[:1] in ('[', '{') else value


def front_matter(text):
    """{key: text} from the SKILL.md front matter's top-level keys, or None without front matter.

    A documented subset of YAML: plain, quoted and block (| or >) scalars, comments and nulls."""
    found = FRONT.match(text.lstrip('\ufeff'))
    if not found:
        return None
    lines, values, i = found[1].split('\n'), {}, 0
    while i < len(lines):
        pair = KEY.match(lines[i])
        i += 1
        if not pair:
            continue
        raw = (pair[2] or '').strip()
        if raw.startswith('#') or BLOCK.fullmatch(raw) or not raw:
            block = []
            while i < len(lines) and (not lines[i].strip() or lines[i][:1] in ' \t'):
                block.append(lines[i].strip())
                i += 1
            text = ' '.join(line for line in block if line)
            if BLOCK.fullmatch(raw):
                values[pair[1]] = text
            else:  # a plain scalar continued on indented lines; a list or map is not text
                first = next((line for line in block if line), '')
                values[pair[1]] = '' if COLLECTION.match(first) else scalar(text)
        else:
            values[pair[1]] = scalar(raw)
    return values


def children(paths, folder):
    """{name: True when it is a folder} for the entries Git sees directly inside `folder`."""
    prefix, found = folder + '/', {}
    for rel in paths:
        if rel.startswith(prefix):
            head, _, rest = rel[len(prefix):].partition('/')
            found[head] = found.get(head, False) or bool(rest)
    return found


def link_text(path):
    return os.readlink(path).replace('\\', '/').rstrip('/')


def skill_problems(context, paths, names):
    config = context.config
    for name in names:
        rel = f'{config.skills_folder}/{name}/SKILL.md'
        skill = context.root / rel
        if rel not in paths:
            yield context.root / config.skills_folder / name, 1, (
                f'{config.skills_folder}/{name} has no SKILL.md: add one, or move the folder out')
            continue
        if skill.is_symlink() or not skill.is_file():
            yield skill, 1, 'SKILL.md is a link or not a file: keep the skill itself in its folder'
            continue
        values = front_matter(read(skill))
        if values is None:
            yield skill, 1, 'SKILL.md starts with front matter between --- lines, giving name: and description:'
            continue
        if values.get('name') != name:
            yield skill, 1, f'front matter name: must be {name}, the folder name'
        if not values.get('description'):
            yield skill, 1, 'front matter description: says when to use the skill; harnesses list skills by it'


def linked(root, rel):
    """Whether the path or a folder above it, below the root, is a link."""
    parts = rel.split('/')
    return any(os.path.islink(root.joinpath(*parts[:end])) for end in range(1, len(parts) + 1))


def harness_problems(context, paths, names, harness):
    config, root = context.config, context.root
    place = root / harness
    whole = os.path.relpath(config.skills_folder, os.path.dirname(harness) or '.').replace(os.sep, '/')
    if place.is_symlink():
        if harness in paths and link_text(place) == whole and place.is_dir() and not linked(root, config.skills_folder):
            return
        yield place, 1, (f'{harness} is a link, but not the relative link {whole} to {config.skills_folder}/: '
                         f'replace it with `rm {shlex.quote(harness)} && ln -s {shlex.quote(whole)} {shlex.quote(harness)}`')
        return
    present = children(paths, harness)
    for name in names:
        target = os.path.relpath(f'{config.skills_folder}/{name}', harness).replace(os.sep, '/')
        if name not in present:
            yield place / name, 1, (
                f'{name} is not linked for this harness (a link Git ignores does not count): '
                f'mkdir -p {shlex.quote(harness)} && ln -s {shlex.quote(target)} {shlex.quote(harness + "/" + name)}')
    for entry_name, is_folder in sorted(present.items()):
        entry = place / entry_name
        if is_folder or not entry.is_symlink():
            yield entry, 1, (f'{harness}/{entry_name} is not a link: put the skill in {config.skills_folder}/ '
                             'and link it here, so every harness sees the same skill')
            continue
        target = os.path.relpath(f'{config.skills_folder}/{entry_name}', harness).replace(os.sep, '/')
        if entry_name not in names or link_text(entry) != target or not entry.is_dir():
            yield entry, 1, (f'{harness}/{entry_name} is a stale, absolute or outside link: link the skill with the '
                             f'same name as {target}, or remove it')


def checked(context):
    folder = context.config.skills_folder
    if linked(context.root, folder):
        yield context.root / folder, 1, (f'{folder} is a link or lies under one: keep the skills in a real folder '
                                         'of this repository, so the checks below see what harnesses load')
        return
    paths = set(repository_paths(context, honor_exclude=False))
    folders = children(paths, folder)
    for name in sorted(folders):
        if os.path.islink(context.root / folder / name):  # Git may still list the files it had before
            folders[name] = False
            yield context.root / folder / name, 1, (f'{folder}/{name} is a link: put the skill itself in {folder}/, '
                                                    'so it is checked')
    names = sorted(name for name, is_folder in folders.items() if is_folder and not name.startswith('.'))
    yield from skill_problems(context, paths, names)
    for harness in context.config.skill_harnesses:
        yield from harness_problems(context, paths, names, harness)


RULES = (
    Rule('agent-skills-discoverable', 'repo', 'skills that are incomplete or that a harness cannot see', checked),
)
