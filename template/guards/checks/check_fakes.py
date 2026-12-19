import unittest

from checks.support import Repository, breaches
from rules.fakes import RULES

RULE = RULES[0]
CONTRACT = 'export const sql = { readiness: "SELECT 1" };\n'
UNIT = 'import { sql } from "../contracts/postgres.mjs";\ntest("ready", () => sql.readiness);\n'
CONTAINER = 'import { sql } from "./contracts/postgres.mjs";\ntest("prepares", () => sql.readiness);\n'


class FakeContractsTest(unittest.TestCase):
    def found(self, files):
        repository = Repository(files)
        self.addCleanup(repository.close)
        return breaches(RULE, repository.context())

    def test_a_contract_used_by_a_fake_and_a_container_test_is_accepted(self):
        self.assertEqual(self.found({'test/contracts/postgres.mjs': CONTRACT, 'test/unit/outbox.test.mjs': UNIT,
                                     'test/postgres.test.mjs': CONTAINER}), [])

    def test_a_contract_no_container_test_checks_is_refused(self):
        found = self.found({'test/contracts/postgres.mjs': CONTRACT, 'test/unit/outbox.test.mjs': UNIT})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.mjs', 1)])
        self.assertIn('container test', found[0][2])

    def test_a_contract_no_fake_uses_is_refused(self):
        found = self.found({'test/contracts/postgres.mjs': CONTRACT, 'test/postgres.test.mjs': CONTAINER,
                            'test/unit/other.test.mjs': 'import { x } from "../contracts/postgres-other.mjs";\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('test/contracts/postgres.mjs', 1)])
        self.assertIn('no test in test/unit/', found[0][2])

    def test_an_import_from_a_nested_test_folder_is_not_a_container_test(self):
        found = self.found({'test/contracts/postgres.mjs': CONTRACT, 'test/unit/outbox.test.mjs': UNIT,
                            'test/support/helper.test.mjs': CONTAINER})
        self.assertEqual(len(found), 1)

    def test_inline_sql_or_management_paths_in_unit_tests_are_refused_at_their_line(self):
        found = self.found({'test/unit/a.test.mjs': 'const ok = 1;\nconst q = "SELECT id FROM t";\n',
                            'test/unit/b.test.mjs': 'fetch("/api/connections");\n',
                            'test/unit/c.test.mjs': 'run("UPDATE message_outbox SET sent_at = now()");\n',
                            'test/unit/d.test.mjs': 'run("INSERT INTO t VALUES (1)"); run("DELETE FROM t");\n',
                            'test/unit/e.test.mjs': 'test("updates the selected settings", () => {});\n',
                            'test/journey.test.mjs': 'query("SELECT 1"); fetch("/api/overview");\n'})
        self.assertEqual([(path, line) for path, line, _ in found],
                         [('test/unit/a.test.mjs', 2), ('test/unit/b.test.mjs', 1), ('test/unit/c.test.mjs', 1),
                          ('test/unit/d.test.mjs', 1)])


if __name__ == '__main__':
    unittest.main()
