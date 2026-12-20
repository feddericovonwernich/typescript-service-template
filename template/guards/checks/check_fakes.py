from pathlib import Path
import unittest

from checks.support import Repository, breaches, symlink
from rules.fakes import RULES

SERVICE = Path(__file__).resolve().parents[2]

RULE = RULES[0]
CONTRACT = 'export const sql = { readiness: "SELECT 1" };\nconst paths = {};\nexport { paths };\n'
UNIT = 'import { sql, paths } from "../contracts/postgres.ts";\ntest("ready", () => [sql, paths]);\n'
CONTAINER = 'import {\n  sql,\n  paths as p,\n} from "./contracts/postgres.ts";\ntest("prepares", () => [sql, p]);\n'


class FakeContractsTest(unittest.TestCase):
    def found(self, files):
        repository = Repository(dict({'test/contracts/postgres.ts': CONTRACT, '.gitignore': 'node_modules\n',
                                      'package.json': '{}'}, **files))
        self.addCleanup(repository.close)
        symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        return breaches(RULE, repository.context())

    def test_a_contract_used_by_a_fake_and_checked_by_a_container_test_is_accepted(self):
        self.assertEqual(self.found({'test/unit/outbox.test.ts': UNIT, 'test/postgres.test.ts': CONTAINER}), [])
        namespace = 'import * as contract from "./contracts/postgres.ts";\n'
        self.assertEqual(self.found({'test/unit/outbox.test.ts': UNIT, 'test/postgres.test.ts': namespace}), [])

    def test_every_name_a_fake_imports_needs_a_container_test_import(self):
        found = self.found({'test/unit/outbox.test.ts': UNIT,
                            'test/postgres.test.ts': 'import { sql } from "./contracts/postgres.ts";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.ts', 1)])
        self.assertIn('imports paths', found[0][2])
        whole = 'const contract = await import("../contracts/postgres.ts");\n'
        found = self.found({'test/unit/outbox.test.ts': whole, 'test/postgres.test.ts': CONTAINER})
        self.assertIn('all of', found[0][2])

    def test_comments_strings_templates_and_other_folders_are_not_imports(self):
        for container in ('// import { sql, paths } from "./contracts/postgres.ts";\n',
                          'run(); // import { sql, paths } from "./contracts/postgres.ts";\n',
                          '/* import { sql, paths } from "./contracts/postgres.ts"; */\n',
                          'const note = \'import { sql, paths } from "./contracts/postgres.ts"\';\n',
                          'const src = `\nimport { sql, paths } from "./contracts/postgres.ts";\n`;\n',
                          'import { sql, paths } from "./other/contracts/postgres.ts";\n',
                          'import "./contracts/postgres.ts";\n',
                          'type C = typeof import("./contracts/postgres.ts");\n',
                          'loader.import("./contracts/postgres.ts");\n',
                          'const require = (x) => x;\nrequire("./contracts/postgres.ts");\n',
                          'const { require } = { require: (x) => x };\nrequire("./contracts/postgres.ts");\n',
                          'import { sql, paths } from "../contracts/postgres.ts";\n'):
            found = self.found({'test/unit/outbox.test.ts': UNIT, 'test/postgres.test.ts': container})
            self.assertEqual(len(found), 2, container)
            self.assertTrue(all('no container test' in message for _, _, message in found), container)

    def test_a_contract_no_fake_uses_is_refused(self):
        found = self.found({'test/postgres.test.ts': CONTAINER,
                            'test/unit/other.test.ts': 'import { x } from "../contracts/postgres-other.ts";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.ts', 1)])
        self.assertIn('no fake', found[0][2])

    def test_compact_imports_and_re_exports_are_imports(self):
        compact = 'import{sql,paths}from"./contracts/postgres.ts";\n'
        self.assertEqual(self.found({'test/unit/outbox.test.ts': UNIT, 'test/postgres.test.ts': compact}), [])
        helper = 'export { extra } from "../contracts/postgres.ts";\n'
        found = self.found({'test/unit/outbox.test.ts': UNIT, 'test/support/h.ts': helper,
                            'test/postgres.test.ts': CONTAINER})
        self.assertIn('imports extra', found[0][2])

    def test_create_require_is_the_real_require_and_a_parameter_shadows_only_its_function(self):
        for container in ('import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n'
                          'const { sql, paths } = require("./contracts/postgres.ts");\n',
                          'function f(require) { return require; }\nconst c = require("./contracts/postgres.ts");\n'):
            self.assertEqual(self.found({'test/unit/outbox.test.ts': UNIT, 'test/postgres.test.cjs': container}), [], container)

    def test_without_the_parser_the_rule_refuses(self):
        repository = Repository({'test/contracts/postgres.ts': CONTRACT, 'package.json': '{}'})
        self.addCleanup(repository.close)
        found = breaches(RULE, repository.context())
        self.assertEqual(len(found), 1)
        self.assertIn('pnpm install', found[0][2])

    def test_a_helper_counts_as_a_fake_and_a_nested_test_is_not_a_container_test(self):
        helper = 'import { sql } from "../contracts/postgres.ts";\nexport const answer = () => sql;\n'
        found = self.found({'test/support/fake-pg.ts': helper, 'test/support/check.test.ts': CONTAINER})
        self.assertEqual(len(found), 1)
        self.assertIn('no container test', found[0][2])

    def test_sql_or_management_paths_in_fake_strings_are_refused_at_their_line(self):
        found = self.found({
            'test/postgres.test.ts': CONTAINER + 'query("SELECT 1"); fetch("/api/overview");\n',
            'test/unit/a.test.ts': UNIT + 'const q = "select id from t";\nconst r = \'SELECT "id" FROM message_outbox\';\n',
            'test/unit/b.test.ts': 'fetch("/api/connections");\nnew URL("api/queues", base);\n',
            'test/unit/c.test.ts': 'run(`UPDATE "message_outbox"\n  SET sent_at = now()`);\n',
            'test/unit/d.test.ts': 'run(`insert\n  into t values (1)`);\nrun("DELETE FROM t"); run("truncate t");\n',
            'test/support/e.ts': 'export const q = "SELECT 1";\n',
            'test/unit/g.test.ts': 'const g = "src/*";\nconst q = "SELECT id FROM message_outbox";\nconst h = "*/";\n',
            'test/unit/f.test.ts': ('import { test } from "vitest";\n'
                                     'test("select the oldest row, then read from the outbox", () => {});\n'
                                     'test.each([1])("select row %s from the outbox", () => {}); '
                                     'test(`select the oldest row from ${queue}`, () => {});\n'
                                     '// select id from t\nconst url = "http://mgmt.test:15672";\n'),
            'test/unit/h.test.ts': ('const a = "INSERT\\nINTO t VALUES (1)";\nif (/^select id from message_outbox/i.test(q)) {}\n'
                                     'const b = /\\/api\\/queues\\//;\nconst c = /^SELECT 1$/;\nconst d = /INSERT\\s+INTO/i;\n'
                                     'const e = /^(?:SELECT) 1$/i;\n'),
            'test/unit/i.test.ts': ('const it = (q) => q;\nit("SELECT id FROM message_outbox");\n'
                                     '{ const { test } = { test: (q) => q }; test("DELETE FROM t"); }\n'
                                     'for (const it of [(q) => q]) it("SELECT id FROM t");\n'
                                     'try {} catch (test) { test("DELETE FROM t"); }\n'),
            'test/support/k.json': '{"a": NaN}\n',
            'test/support/j.tsx': 'export const q = <b>{"DELETE FROM t"}</b>;\n',
            'test/support/answers.json': '{\n  "ok": "fine",\n  "connections": "/api/connections"\n}\n',
        })
        self.assertEqual([(path, line) for path, line, _ in found],
                         [('test/support/answers.json', 3), ('test/support/e.ts', 1), ('test/support/j.tsx', 1),
                          ('test/support/k.json', 1),
                          ('test/unit/a.test.ts', 3), ('test/unit/a.test.ts', 4),
                          ('test/unit/b.test.ts', 1), ('test/unit/b.test.ts', 2), ('test/unit/c.test.ts', 1),
                          ('test/unit/d.test.ts', 1), ('test/unit/d.test.ts', 3), ('test/unit/d.test.ts', 3),
                          ('test/unit/g.test.ts', 2), ('test/unit/h.test.ts', 1), ('test/unit/h.test.ts', 2),
                          ('test/unit/h.test.ts', 3), ('test/unit/h.test.ts', 4), ('test/unit/h.test.ts', 5),
                          ('test/unit/h.test.ts', 6), ('test/unit/i.test.ts', 2), ('test/unit/i.test.ts', 3),
                          ('test/unit/i.test.ts', 4), ('test/unit/i.test.ts', 5)])


if __name__ == '__main__':
    unittest.main()
