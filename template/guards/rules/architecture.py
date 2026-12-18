"""architecture-boundaries: the hexagonal/DDD dependency rules, enforced by dependency-cruiser.

The rules live in .dependency-cruiser.cjs at the root, a byte copy of the central gate's
scripts/typescript-architecture.cjs in service-workflows (the template repository's CI checks the
copy has not drifted). This rule runs the pinned dependency-cruiser over src/, with type-only imports
included (--ts-pre-compilation-deps, stricter than the central gate's default), and refuses:
- every violation it reports (domain or application code depending on adapters, entry points or
  infrastructure libraries; inbound adapters depending on outbound ones; circular dependencies);
- domain or application code that reaches an infrastructure package (fastify, @fastify/*, pg, pg-*,
  node-pg-migrate, amqplib, amqp-*, @opentelemetry/*) directly or through any chain of local modules;
- an analysis that skipped a production source file, or that could not run;
- with a base, any change to .dependency-cruiser.cjs without a new Changed line in this rule's
  history entry (the file can be loosened as easily as tightened, and only a reviewer can tell).
"""
import json
import os
import re
import subprocess

from .kit import Rule, base_path, owned_files, program, read, relative, text_at_base
from .settings import changed_lines, recorded

RULE_ID = 'architecture-boundaries'
CONFIG = '.dependency-cruiser.cjs'
DEPCRUISE = 'node_modules/.bin/depcruise'
INFRASTRUCTURE = ('fastify', 'pg', 'node-pg-migrate', 'amqplib')
INFRASTRUCTURE_PREFIXES = ('@fastify/', 'pg-', 'amqp-', '@opentelemetry/')
INNER = ('src/domain/', 'src/application/')
GENERATED = 'src/contracts/generated/'
ADVICE = {
    'domain-independent': 'domain code stays pure: move the dependency behind an application port',
    'application-independent': 'depend on a port in src/application/ and implement it in src/adapters/',
    'inbound-independent-of-outbound': 'route through an application port instead of calling an outbound adapter',
    'no-circular-dependencies': 'break the cycle by moving the shared type to the inner layer',
}


def infrastructure(name):
    return name in INFRASTRUCTURE or name.startswith(INFRASTRUCTURE_PREFIXES)


def package_name(root, resolved):
    """The npm package a resolved node_modules path belongs to, or None."""
    try:
        path = os.path.realpath(root / resolved)
    except OSError:
        return None
    directory = os.path.dirname(path)
    while os.path.basename(directory) != 'node_modules' and os.path.dirname(directory) != directory:
        manifest = os.path.join(directory, 'package.json')
        if os.path.isfile(manifest):
            try:
                name = json.loads(read(manifest)).get('name')
            except ValueError:
                return None
            if isinstance(name, str) and name:
                return name
        directory = os.path.dirname(directory)
    return None


def specifier_package(specifier):
    """The package a bare import specifier names ('pg', '@fastify/cors/x' -> '@fastify/cors'), or None."""
    if not specifier or specifier.startswith(('.', '/', 'node:')) or specifier.startswith('#'):
        return None
    parts = specifier.split('/')
    return '/'.join(parts[:2]) if specifier.startswith('@') and len(parts) > 1 else parts[0]


def import_line(path, specifier):
    """The first line naming the imported module, so the breach points at the import; 1 if not found."""
    if not specifier or not path.is_file():
        return 1
    quoted = re.compile(r'''['"]''' + re.escape(specifier) + r'''['"]''')
    for number, line in enumerate(read(path).splitlines(), 1):
        if quoted.search(line):
            return number
    return 1


def analyze(context):
    root = context.root
    config = root / CONFIG
    if not config.is_file():
        yield config, 1, f'{CONFIG} is missing: restore it from the template (it holds the architecture rules)'
        return
    argv = program([DEPCRUISE, '--config', CONFIG, '--ts-pre-compilation-deps', '--output-type', 'json', 'src'], root)
    if argv is None:
        yield root / DEPCRUISE, 1, 'dependency-cruiser is not installed: run pnpm install --frozen-lockfile --ignore-scripts'
        return
    result = subprocess.run(argv, cwd=root, capture_output=True)
    try:
        data = json.loads(result.stdout.decode('utf-8', errors='replace'))
        summary, modules = data['summary'], data['modules']
        violations, cruised = summary['violations'], summary['totalCruised']
    except (ValueError, KeyError, TypeError):
        tail = ' | '.join(result.stderr.decode('utf-8', errors='replace').strip().splitlines()[-3:]) or 'no output'
        yield config, 1, f'dependency-cruiser failed (exit {result.returncode}): {tail}'
        return
    if result.returncode not in (0, 1) or not isinstance(violations, list) or not isinstance(modules, list):
        yield config, 1, f'dependency-cruiser failed (exit {result.returncode})'
        return
    for violation in violations:
        name = violation.get('rule', {}).get('name', 'unknown')
        cycle = violation.get('cycle') or []
        if name == 'no-circular-dependencies' and cycle and any(
                'type-only' in step.get('dependencyTypes', []) for step in cycle):
            continue  # a cycle broken by a type-only import has no runtime effect; the central gate does not see it either
        source, target = violation.get('from', ''), violation.get('to', '')
        where = root / source
        yield where, import_line(where, violation.get('unresolvedTo')), (
            f'{name}: {source} must not depend on {target}; {ADVICE.get(name, "follow the rule in " + CONFIG)}')
    seen, local, packages = set(), {}, {}
    for module in modules:
        source = module.get('source', '') if isinstance(module, dict) else ''
        seen.add(source)
        local[source], packages[source] = [], []
        for dependency in module.get('dependencies', []):
            resolved = dependency.get('resolved', '')
            specifier = dependency.get('module')
            if resolved.startswith('src/'):
                local[source].append((resolved, specifier))
                continue
            names = {specifier_package(specifier)}
            if resolved.startswith('node_modules/'):
                names.add(package_name(root, resolved))
            for name in sorted(n for n in names if n and infrastructure(n)):
                packages[source].append((name, specifier))
    for source in sorted(local):
        if not source.startswith(INNER):
            continue
        reported, chain, queue = set(), {source: (None, None)}, [source]
        while queue:  # breadth first, so each package is reported with its shortest chain
            current = queue.pop(0)
            for name, specifier in packages.get(current, []):
                if name in reported:
                    continue
                reported.add(name)
                path, step = [], current
                while step is not None:
                    path.append(step)
                    step = chain[step][0]
                path.reverse()
                where = root / source
                first = path[1] if len(path) > 1 else None
                via = '' if first is None else f" through {' -> '.join(path[1:])}"
                yield where, import_line(where, specifier if first is None else chain[first][1]), (
                    f'{source} reaches the infrastructure package {name}{via}: keep it in src/adapters/ behind a port')
            for following, used in local.get(current, []):
                if following not in chain:
                    chain[following] = (current, used)
                    queue.append(following)
    sources = [relative(root, path) for path in owned_files(context, {'.ts'})]
    sources = [rel for rel in sources if rel.startswith('src/') and not rel.startswith(GENERATED)]
    if type(cruised) is not int or cruised < 1 or not sources:
        yield config, 1, 'dependency-cruiser analyzed no source files: check that src/ holds the service code'
    for rel in sources:
        if rel not in seen:
            yield root / rel, 1, 'dependency-cruiser did not analyze this file: import it from the service or remove it'


def unchanged_config(context):
    if not context.base:
        return
    before = text_at_base(context, CONFIG)
    now_path = context.root / CONFIG
    if before is None or (now_path.is_file() and read(now_path) == before):
        return
    history = context.root / context.config.history
    now_text = read(history) if history.is_file() else None
    base_text = text_at_base(context, base_path(context, 'history'))
    if not recorded(changed_lines(base_text, RULE_ID), changed_lines(now_text, RULE_ID), context.config.change_ref):
        yield now_path, 1, (f'{CONFIG} changed: a change to the architecture rules needs a new '
                            f'"- **Changed:** <change>, <date>, <why>" line in the {RULE_ID} history entry')


def checked(context):
    yield from analyze(context)
    yield from unchanged_config(context)


RULES = (
    Rule(RULE_ID, 'code', 'dependencies that break the hexagonal/DDD layering, and silent changes to its rules', checked),
)
