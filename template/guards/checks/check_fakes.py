import unittest

from checks.support import Repository, breaches
from rules.fakes import RULES

RULE = RULES[0]
CONTRACT = 'export const sql = { readiness: "SELECT 1" };\nconst paths = {};\nexport { paths };\n'
UNIT = 'import { sql, paths } from "../contracts/postgres.mjs";\ntest("ready", () => [sql, paths]);\n'
CONTAINER = 'import {\n  sql,\n  paths as p,\n} from "./contracts/postgres.mjs";\ntest("prepares", () => [sql, p]);\n'


class FakeContractsTest(unittest.TestCase):
    def found(self, files):
        repository = Repository(dict({'test/contracts/postgres.mjs': CONTRACT}, **files))
        self.addCleanup(repository.close)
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
                          'import { sql, paths } from "../contracts/postgres.mjs";\n'):
            found = self.found({'test/unit/outbox.test.mjs': UNIT, 'test/postgres.test.mjs': container})
            self.assertEqual(len(found), 2, container)
            self.assertTrue(all('no container test' in message for _, _, message in found), container)

    def test_a_contract_no_fake_uses_is_refused(self):
        found = self.found({'test/postgres.test.mjs': CONTAINER,
                            'test/unit/other.test.mjs': 'import { x } from "../contracts/postgres-other.mjs";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.mjs', 1)])
        self.assertIn('no fake', found[0][2])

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
            'test/unit/f.test.mjs': ('test("selects the oldest row, then reads from the outbox", () => {});\n'
                                     '// select id from t\nconst url = "http://mgmt.test:15672";\n'
                                     'const pattern = /api\\/"x/;\n'),
        })
        self.assertEqual([(path, line) for path, line, _ in found],
                         [('test/support/e.mjs', 1), ('test/unit/a.test.mjs', 3), ('test/unit/a.test.mjs', 4),
                          ('test/unit/b.test.mjs', 1), ('test/unit/b.test.mjs', 2), ('test/unit/c.test.mjs', 1),
                          ('test/unit/d.test.mjs', 1), ('test/unit/d.test.mjs', 3), ('test/unit/d.test.mjs', 3),
                          ('test/unit/g.test.mjs', 2)])


if __name__ == '__main__':
    unittest.main()
