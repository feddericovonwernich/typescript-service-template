"""runtime-versions-agree: every place that names the Node.js or pnpm version names the pinned one.

The owners are .nvmrc (Node.js) and the packageManager field of package.json (pnpm). The engines
field, the Dockerfile's base images and pnpm download, and README.md must say the same versions.
"""
import json
import re

from .kit import Rule, read

NODE_IMAGE = re.compile(r'^\s*FROM\s+node:(?P<version>[0-9][^-@\s]*)', re.IGNORECASE)
PNPM_DOWNLOAD = re.compile(r'pnpm/releases/download/v(?P<version>[^/\s]+)/')
PNPM_CHECK = re.compile(r'pnpm --version\)" = "(?P<version>[^"]+)"')
README_NODE = re.compile(r'Node\.js (?P<version>\d+\.\d+\.\d+)')
README_PNPM = re.compile(r'pnpm (?P<version>\d+\.\d+\.\d+)')


def mentions(path, patterns):
    if not path.is_file():
        return
    for number, line in enumerate(read(path).splitlines(), 1):
        for kind, pattern in patterns:
            for found in pattern.finditer(line):
                yield kind, number, found['version']


def checked(context):
    root = context.root
    nvmrc, manifest = root / '.nvmrc', root / 'package.json'
    if not nvmrc.is_file() or not read(nvmrc).strip():
        yield nvmrc, 1, '.nvmrc is missing or empty: it owns the Node.js version (e.g. 26.13.0)'
        return
    node = read(nvmrc).strip().lstrip('v')
    try:
        package = json.loads(read(manifest))
    except (OSError, ValueError):
        yield manifest, 1, 'package.json is missing or not JSON'
        return
    manager = package.get('packageManager', '')
    if not isinstance(manager, str) or not manager.startswith('pnpm@'):
        yield manifest, 1, 'packageManager must pin pnpm as "pnpm@<version>": it owns the pnpm version'
        return
    pnpm = manager[len('pnpm@'):].split('+')[0]
    expected = {'node': node, 'pnpm': pnpm}
    owner = {'node': '.nvmrc', 'pnpm': 'packageManager in package.json'}
    engines = package.get('engines', {}) if isinstance(package.get('engines'), dict) else {}
    if not str(engines.get('node', '')).startswith(f'>={node}'):
        yield manifest, 1, f'engines.node must start with ">={node}", the version in .nvmrc'
    if engines.get('pnpm') != pnpm:
        yield manifest, 1, f'engines.pnpm must be "{pnpm}", the version in packageManager'
    checks = (
        ('Dockerfile', (('node', NODE_IMAGE), ('pnpm', PNPM_DOWNLOAD), ('pnpm', PNPM_CHECK))),
        ('README.md', (('node', README_NODE), ('pnpm', README_PNPM))),
    )
    for rel, patterns in checks:
        for kind, number, version in mentions(root / rel, patterns):
            if version != expected[kind]:
                yield root / rel, number, (f'names {kind} {version}, but {owner[kind]} pins {expected[kind]}: '
                                           f'change the version in {owner[kind]} and here together')


RULES = (
    Rule('runtime-versions-agree', 'repo', 'Node.js or pnpm versions that differ from the pinned ones', checked),
)
