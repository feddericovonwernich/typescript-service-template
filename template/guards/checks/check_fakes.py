from pathlib import Path
import unittest

from checks.support import Repository, breaches, symlink
from rules.fakes import RULES

SERVICE = Path(__file__).resolve().parents[2]

RULE = RULES[0]
CONTRACT = 'export const sql = { readiness: "SELECT 1" };\nconst paths = {};\nexport { paths };\n'
UNIT = 'import { sql, paths } from "../contracts/postgres.mjs";\ntest("ready", () => [sql, paths]);\n'
CONTAINER = 'import {\n  sql,\n  paths as p,\n} from "./contracts/postgres.mjs";\ntest("prepares", () => [sql, p]);\n'


class FakeContractsTest(unittest.TestCase):
    def found(self, files):
        repository = Repository(dict({'test/contracts/postgres.mjs': CONTRACT, '.gitignore': 'node_modules\n',
                                      'package.json': '{}'}, **files))
        self.addCleanup(repository.close)
        symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        return breaches(RULE, repository.context())

    def test_a_contract_used_by_a_fake_and_checked_by_a_container_test_is_accepted(self):
        self.assertEqual(self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.mjs': CONTAINER}), [])
        namespace = 'import * as contract from "./contracts/postgres.mjs";\n'
        self.assertEqual(self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.mjs': namespace}), [])

    def test_every_name_a_fake_imports_needs_a_container_test_import(self):
        found = self.found({'test/unit/outbox.test.mjs': UNIT,
                            'test/postgres.test.mjs': 'import { sql } from "./contracts/postgres.mjs";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.mjs', 1)])
        self.assertIn('imports paths', found[0][2])
        whole = 'const contract = await import("../contracts/postgres.mjs");\n'
        found = self.found({'test/unit/outbox.test.mjs': whole, 'test/postgres.test.mjs': CONTAINER})
        self.assertIn('all of', found[0][2])

    def test_comments_strings_templates_and_other_folders_are_not_imports(self):
        for container in ('// import { sql, paths } from "./contracts/postgres.mjs";\n',
                          'run(); // import { sql, paths } from "./contracts/postgres.mjs";\n',
                          '/* import { sql, paths } from "./contracts/postgres.mjs"; */\n',
                          'const note = \'import { sql, paths } from "./contracts/postgres.mjs"\';\n',
                          'const src = `\nimport { sql, paths } from "./contracts/postgres.mjs";\n`;\n',
                          'import { sql, paths } from "./other/contracts/postgres.mjs";\n',
                          'import "./contracts/postgres.mjs";\n',
                          'type C = typeof import("./contracts/postgres.mjs");\n',
                          'loader.import("./contracts/postgres.mjs");\n',
                          'const require = (x) => x;\nrequire("./contracts/postgres.mjs");\n',
                          'const { require } = { require: (x) => x };\nrequire("./contracts/postgres.mjs");\n',
                          'import { sql, paths } from "../contracts/postgres.mjs";\n'):
            found = self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.mjs': container})
            self.assertEqual(len(found), 2, container)
            self.assertTrue(all('no container test' in message for _, _, message in found), container)

    def test_a_contract_no_fake_uses_is_refused(self):
        found = self.found({'test/postgres.test.mjs': CONTAINER,
                            'test/unit/other.test.mjs': 'import { x } from "../contracts/postgres-other.mjs";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.mjs', 1)])
        self.assertIn('no fake', found[0][2])

    def test_compact_imports_and_re_exports_are_imports(self):
        compact = 'import{sql,paths}from"./contracts/postgres.mjs";\n'
        self.assertEqual(self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.mjs': compact}), [])
        helper = 'export { extra } from "../contracts/postgres.mjs";\n'
        found = self.found({'test/unit/outbox.test.mjs': UNIT, 'test/support/h.mjs': helper,
                            'test/postgres.test.mjs': CONTAINER})
        self.assertIn('imports extra', found[0][2])

    def test_create_require_is_the_real_require_and_a_parameter_shadows_only_its_function(self):
        for container in ('import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n'
                          'const { sql, paths } = require("./contracts/postgres.mjs");\n',
                          'function f(require) { return require; }\nconst c = require("./contracts/postgres.mjs");\n'):
            self.assertEqual(self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.cjs': container}), [], container)

    def test_without_the_parser_the_rule_refuses(self):
        repository = Repository({'test/contracts/postgres.mjs': CONTRACT, 'package.json': '{}'})
        self.addCleanup(repository.close)
        found = breaches(RULE, repository.context())
        self.assertEqual(len(found), 1)
        self.assertIn('pnpm install', found[0][2])

    def test_a_helper_counts_as_a_fake_and_a_nested_test_is_not_a_container_test(self):
        helper = 'import { sql } from "../contracts/postgres.mjs";\nexport const answer = () => sql;\n'
        found = self.found({'test/support/fake-pg.mjs': helper, 'test/support/check.test.mjs': CONTAINER})
        self.assertEqual(len(found), 1)
        self.assertIn('no container test', found[0][2])

    def test_sql_or_management_paths_in_fake_strings_are_refused_at_their_line(self):
        found = self.found({
            'test/postgres.test.mjs': CONTAINER + 'query("SELECT 1"); fetch("/api/overview");\n',
            'test/unit/a.test.mjs': UNIT + 'const q = "select id from t";\nconst r = \'SELECT "id" FROM message_outbox\';\n',
            'test/unit/b.test.mjs': 'fetch("/api/connections");\nnew URL("api/queues", base);\n',
            'test/unit/c.test.mjs': 'run(`UPDATE "message_outbox"\n  SET sent_at = now()`);\n',
            'test/unit/d.test.mjs': 'run(`insert\n  into t values (1)`);\nrun("DELETE FROM t"); run("truncate t");\n',
            'test/support/e.mjs': 'export const q = "SELECT 1";\n',
            'test/unit/g.test.mjs': 'const g = "src/*";\nconst q = "SELECT id FROM message_outbox";\nconst h = "*/";\n',
            'test/unit/f.test.mjs': ('import { test } from "vitest";\n'
                                     'test("select the oldest row, then read from the outbox", () => {});\n'
                                     'test.each([1])("select row %s from the outbox", () => {}); '
                                     'test(`select the oldest row from ${queue}`, () => {});\n'
                                     '// select id from t\nconst url = "http://mgmt.test:15672";\n'),
            'test/unit/h.test.mjs': ('const a = "INSERT\\nINTO t VALUES (1)";\nif (/^select id from message_outbox/i.test(q)) {}\n'
                                     'const b = /\\/api\\/queues\\//;\nconst c = /^SELECT 1$/;\nconst d = /INSERT\\s+INTO/i;\n'
                                     'const e = /^(?:SELECT) 1$/i;\n'),
            'test/unit/i.test.mjs': ('const it = (q) => q;\nit("SELECT id FROM message_outbox");\n'
                                     '{ const { test } = { test: (q) => q }; test("DELETE FROM t"); }\n'
                                     'for (const it of [(q) => q]) it("SELECT id FROM t");\n'
                                     'try {} catch (test) { test("DELETE FROM t"); }\n'),
            'test/support/k.json': '{"a": NaN}\n',
            'test/support/j.tsx': 'export const q = <b>{"DELETE FROM t"}</b>;\n',
            'test/support/answers.json': '{\n  "ok": "fine",\n  "connections": "/api/connections"\n}\n',
        })
        self.assertEqual([(path, line) for path, line, _ in found],
                         [('test/support/answers.json', 3), ('test/support/e.mjs', 1), ('test/support/j.tsx', 1),
                          ('test/support/k.json', 1),
                          ('test/unit/a.test.mjs', 3), ('test/unit/a.test.mjs', 4),
                          ('test/unit/b.test.mjs', 1), ('test/unit/b.test.mjs', 2), ('test/unit/c.test.mjs', 1),
                          ('test/unit/d.test.mjs', 1), ('test/unit/d.test.mjs', 3), ('test/unit/d.test.mjs', 3),
                          ('test/unit/g.test.mjs', 2), ('test/unit/h.test.mjs', 1), ('test/unit/h.test.mjs', 2),
                          ('test/unit/h.test.mjs', 3), ('test/unit/h.test.mjs', 4), ('test/unit/h.test.mjs', 5),
                          ('test/unit/h.test.mjs', 6), ('test/unit/i.test.mjs', 2), ('test/unit/i.test.mjs', 3),
                          ('test/unit/i.test.mjs', 4), ('test/unit/i.test.mjs', 5)])


if __name__ == '__main__':
    unittest.main()
