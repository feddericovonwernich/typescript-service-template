"""Proves architecture-boundaries through the real dependency-cruiser and the shipped rules.

The fixtures borrow the service's installed node_modules and its .dependency-cruiser.cjs, so these
checks fail (never skip) when the dependencies are not installed: install them first.
"""
from pathlib import Path
import os
import shutil
import unittest

from checks.support import Repository, breaches, symlink
from rules.architecture import CONFIG, RULES

RULE = RULES[0]
SERVICE = Path(__file__).resolve().parents[2]


class ArchitectureTest(unittest.TestCase):
    def repo(self, files):
        repository = Repository(dict({'.gitignore': 'node_modules\n'}, **files))
        self.addCleanup(repository.close)
        shutil.copy2(SERVICE / CONFIG, repository.root / CONFIG)
        symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        return repository

    def found(self, repository, **kwargs):
        return breaches(RULE, repository.context(**kwargs))

    def test_the_dependencies_are_installed(self):
        self.assertTrue(os.path.exists(SERVICE / 'node_modules/.bin/depcruise'),
                        'run pnpm install --frozen-lockfile --ignore-scripts in the service root')

    def test_domain_depending_on_an_adapter_is_refused_at_the_import(self):
        repository = self.repo({
            'src/adapters/repository.ts': 'export const load = () => 1;\n',
            'src/domain/entity.ts': "// entity\nimport { load } from '../adapters/repository.ts';\nexport const e = () => load();\n",
        })
        found = self.found(repository)
        self.assertEqual([(path, line) for path, line, _ in found], [('src/domain/entity.ts', 2)])
        self.assertIn('domain-independent', found[0][2])

    def test_adapters_depending_on_the_domain_are_accepted(self):
        repository = self.repo({
            'src/domain/entity.ts': 'export const entity = () => 1;\n',
            'src/adapters/repository.ts': "import { entity } from '../domain/entity.ts';\nexport const load = () => entity();\n",
        })
        self.assertEqual(self.found(repository), [])

    def test_application_code_importing_an_infrastructure_library_is_refused(self):
        repository = self.repo({'src/application/port.ts': "import pg from 'pg';\nexport const pool = pg.Pool;\n"})
        found = self.found(repository)
        self.assertTrue(found)
        self.assertTrue(all(path == 'src/application/port.ts' and line == 1 for path, line, _ in found))

    def test_type_only_imports_are_refused_like_value_imports(self):
        repository = self.repo({
            'src/adapters/outbound/db.ts': 'export interface Db { q(): void }\n',
            'src/domain/entity.ts': "import type { Db } from '../adapters/outbound/db.ts';\nexport type E = Db;\n",
            'src/application/port.ts': "import type { Pool } from 'pg';\nexport type P = Pool;\n",
        })
        found = self.found(repository)
        self.assertEqual(sorted({path for path, _, _ in found}), ['src/application/port.ts', 'src/domain/entity.ts'])

    def test_infrastructure_reached_through_a_local_module_is_refused(self):
        repository = self.repo({
            'src/telemetry.ts': "import { metrics } from '@opentelemetry/api';\nexport const meter = metrics;\n",
            'src/domain/entity.ts': "// entity\nimport { meter } from '../telemetry.ts';\nexport const e = meter;\n",
        })
        found = self.found(repository)
        self.assertIn(('src/domain/entity.ts', 2), [(path, line) for path, line, _ in found])
        self.assertTrue(any('through src/telemetry.ts' in message for _, _, message in found))

    def test_unresolved_and_scoped_infrastructure_packages_are_refused(self):
        repository = self.repo({
            'src/application/migrate.ts': "import { runner } from 'node-pg-migrate';\nexport const m = runner;\n",
            'src/domain/plugin.ts': "import swagger from '@fastify/swagger';\nexport const p = swagger;\n",
        })
        found = self.found(repository)
        self.assertTrue(any('node-pg-migrate' in m and p == 'src/application/migrate.ts' for p, _, m in found))
        self.assertTrue(any('@fastify/swagger' in m and p == 'src/domain/plugin.ts' for p, _, m in found))

    def test_a_cycle_of_type_only_imports_is_accepted_and_a_runtime_cycle_is_not(self):
        repository = self.repo({
            'src/domain/a.ts': "import type { B } from './b.ts';\nexport interface A { b: B }\n",
            'src/domain/b.ts': "import type { A } from './a.ts';\nexport interface B { a: A }\n",
        })
        self.assertEqual(self.found(repository), [])
        repository.write({'src/domain/a.ts': "import { b } from './b.ts';\nexport const a = () => b;\n",
                          'src/domain/b.ts': "import { a } from './a.ts';\nexport const b = () => a;\n"})
        self.assertTrue(any('no-circular-dependencies' in m for _, _, m in self.found(repository)))

    def test_a_cycle_with_one_type_only_import_is_accepted(self):
        repository = self.repo({
            'src/domain/a.ts': "import type { B } from './b.ts';\nexport interface A { b: B }\nexport const a = 1;\n",
            'src/domain/b.ts': "import { a } from './a.ts';\nexport interface B { n: number }\nexport const b = a;\n",
        })
        self.assertEqual(self.found(repository), [])

    def test_a_runtime_cycle_hidden_behind_type_only_cycles_is_refused(self):
        # The analyzer reports this cycle only through shorter cycles that each contain a type-only
        # edge, so filtering its reports accepted it (found in review of service-workflows#27).
        files = {}
        for name, (runtime, typed) in {'a': ('b', 'c'), 'b': ('c', 'a'), 'c': ('a', 'b')}.items():
            files[f'src/domain/{name}.ts'] = (
                f"import {{ {runtime} }} from './{runtime}.ts';\nimport type {{ {typed.upper()} }} from './{typed}.ts';\n"
                f"export interface {name.upper()} {{ tag?: string }}\nexport const {name} = () => 1;\n")
        found = self.found(self.repo(files))
        self.assertEqual([(p, m.split(':')[0]) for p, _, m in found], [('src/domain/a.ts', 'no-circular-dependencies')])

    def test_a_chained_breach_points_at_the_import_not_a_comment(self):
        repository = self.repo({
            'src/telemetry.ts': "import { metrics } from '@opentelemetry/api';\nexport const meter = metrics;\n",
            'src/domain/entity.ts': "// uses telemetry\nimport { meter } from '../telemetry.ts';\nexport const e = meter;\n",
        })
        self.assertEqual({line for _, line, _ in self.found(repository)}, {2})

    def test_inbound_adapters_calling_outbound_adapters_are_refused(self):
        repository = self.repo({
            'src/adapters/outbound/db.ts': 'export const db = 1;\n',
            'src/adapters/inbound/http.ts': "import { db } from '../outbound/db.ts';\nexport const h = db;\n",
        })
        self.assertIn('inbound-independent-of-outbound', self.found(repository)[0][2])

    def test_a_missing_rules_file_is_refused(self):
        repository = self.repo({'src/domain/entity.ts': 'export const entity = 1;\n'})
        (repository.root / CONFIG).unlink()
        self.assertIn('is missing', self.found(repository)[0][2])

    def test_a_changed_rules_file_needs_a_recorded_reason(self):
        history = '## Active\n\n### architecture-boundaries\n- **Scope:** code\n{}\n## Retired\n'
        repository = self.repo({'src/domain/entity.ts': 'export const entity = 1;\n',
                                'guards/HISTORY.md': history.format('')})
        base = repository.commit()
        with open(repository.root / CONFIG, 'a') as rules:
            rules.write('// loosened\n')
        self.assertIn('needs a new', self.found(repository, base=base)[-1][2])
        repository.write({'guards/HISTORY.md': history.format('- **Changed:** local-tighten, 2026-12-18, added a rule')})
        self.assertEqual(self.found(repository, base=base), [])


if __name__ == '__main__':
    unittest.main()
