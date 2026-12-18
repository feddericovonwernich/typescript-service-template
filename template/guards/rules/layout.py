"""layout: each configured folder holds only the entries its layout allows.

`layout` in guards/config.json maps a folder ("." for the root) to the names allowed directly in it:
globs over one entry name, ending in "/" for a folder ("src/", "*.md", ".*/"), in the kit's glob
dialect (* ? [set]). Anything else the repository holds there, tracked or untracked and not ignored,
symlinks and submodules included, is refused. Folders not listed are not restricted. `exclude` does
not apply: the layout names its own folders.
"""
import os

from .kit import Rule, glob, repository_paths


def entries(root, paths, folder):
    """{entry name, with "/" for a folder: first path that shows it} directly inside `folder`."""
    prefix = folder + '/' if folder else ''
    found = {}
    for rel in paths:
        if not rel.startswith(prefix):
            continue
        head, _, rest = rel[len(prefix):].partition('/')
        path = root / (prefix + head)
        is_folder = bool(rest) or (os.path.isdir(path) and not os.path.islink(path))  # a submodule is one path
        found.setdefault(head + ('/' if is_folder else ''), rel)
    return found


def allowed(entry, patterns):
    is_folder = entry.endswith('/')
    return any(pattern.endswith('/') == is_folder and glob(pattern.rstrip('/')).match(entry.rstrip('/'))
               for pattern in patterns)


def checked(context):
    layout = context.config.layout
    if not layout:
        return
    paths = repository_paths(context, honor_exclude=False)
    for folder, patterns in sorted(layout.items()):
        shown = folder or '.'
        for entry, rel in sorted(entries(context.root, paths, folder).items()):
            if not allowed(entry, patterns):
                where = (folder + '/' if folder else '') + entry
                yield context.root / where.rstrip('/'), 1, (
                    f"{where} is not allowed in {shown}/ (allowed: {', '.join(patterns)}): move it where the "
                    'layout puts it; widening the layout in guards/config.json needs a Changed record')


RULES = (
    Rule('layout', 'repo', 'files and folders placed where the layout does not allow them', checked),
)
