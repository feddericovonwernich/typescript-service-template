"""runtime-versions-agree: every place that names the Node.js or pnpm version names the pinned one.

The owners are .nvmrc (Node.js) and the packageManager field of package.json (pnpm). The engines
field, every node base image and the pnpm download in the Dockerfile, and README.md must say the same
versions. A file that stops naming a version, or an image with a moving tag, is refused too.
"""
import json
import re

from .kit import Rule, read

# Any FROM line whose image is node (with or without flags or a registry); its tag must be the pinned version.
NODE_FROM = re.compile(r'^\s*FROM\s+(?:--\S+\s+)*(?:\S+/)?node(?::(?P<tag>[^@\s]+))?(?:@\S+)?(?:\s+AS\s+\S+)?\s*$', re.IGNORECASE)
NODE_TAG = re.compile(r'(?P<version>\d+\.\d+\.\d+)(?:-[A-Za-z0-9.]+)*')
PNPM_DOWNLOAD = re.compile(r'pnpm/releases/download/v(?P<version>[^/\s]+)/')
PNPM_CHECK = re.compile(r'pnpm --version\)" = "(?P<version>[^"]+)"')
README_NODE = re.compile(r'Node\.js (?P<version>\d+\.\d+\.\d+)')
README_PNPM = re.compile(r'pnpm (?P<version>\d+\.\d+\.\d+)')


def node_images(dockerfile, node):
    images = 0
    for number, line in enumerate(read(dockerfile).splitlines(), 1):
        found = None if line.lstrip().startswith('#') else NODE_FROM.match(line)
        if not found:
            continue
        images += 1
        tag = NODE_TAG.fullmatch(found['tag'] or '')
        if '$' in (found['tag'] or ''):
            yield dockerfile, number, (f'write the node image tag literally (node:{node}-...): this rule does not read '
                                       'build arguments')
        elif not tag or tag['version'] != node:
            yield dockerfile, number, (f'the node base image must be tagged with the exact version {node} '
                                       '(from .nvmrc), not a moving or different tag')
    if not images:
        yield dockerfile, 1, f'no node:{node} base image found: build from the pinned Node.js image'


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
    if not re.fullmatch(rf'>={re.escape(node)}(?:\s.*)?', str(engines.get('node', ''))):
        yield manifest, 1, f'engines.node must start with ">={node}", the version in .nvmrc'
    if engines.get('pnpm') != pnpm:
        yield manifest, 1, f'engines.pnpm must be "{pnpm}", the version in packageManager'
    if (root / 'Dockerfile').is_file():
        yield from node_images(root / 'Dockerfile', node)
    checks = (
        ('Dockerfile', (('pnpm', 'the pnpm release download', PNPM_DOWNLOAD),
                        ('pnpm', 'the pnpm --version check', PNPM_CHECK))),
        ('README.md', (('node', 'the Node.js version', README_NODE), ('pnpm', 'the pnpm version', README_PNPM))),
    )
    for rel, patterns in checks:
        path = root / rel
        if not path.is_file():
            yield path, 1, f'{rel} is missing: it must state the pinned versions'
            continue
        # Dockerfile comments are not instructions: a commented-out check does not count.
        text = [('' if rel == 'Dockerfile' and line.lstrip().startswith('#') else line) for line in read(path).splitlines()]
        for kind, what, pattern in patterns:
            named = False
            for number, line in enumerate(text, 1):
                for found in pattern.finditer(line):
                    named = True
                    if found['version'] != expected[kind]:
                        yield path, number, (f'names {kind} {found["version"]}, but {owner[kind]} pins {expected[kind]}: '
                                             f'change the version in {owner[kind]} and here together')
            if not named:
                yield path, 1, f'{rel} must contain {what}, naming {kind} {expected[kind]}'


RULES = (
    Rule('runtime-versions-agree', 'repo', 'Node.js or pnpm versions that differ from the pinned ones', checked),
)
