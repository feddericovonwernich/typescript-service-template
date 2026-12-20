"""Proves tests-typecheck through the real TypeScript compiler.

The fixtures borrow the service's installed node_modules, so these checks fail (never skip) when the
dependencies are not installed: install them first.
"""
from pathlib import Path
import json
import os
import unittest

from checks.support import Repository, breaches, symlink
from rules.typecheck import CONFIG, RULES, TSC

RULE = RULES[0]
SERVICE = Path(__file__).resolve().parents[2]
TSCONFIG = json.dumps({'compilerOptions': {'strict': True, 'noEmit': True, 'module': 'NodeNext',
                                           'moduleResolution': 'NodeNext', 'allowImportingTsExtensions': True,
                                           'types': []},
                       'include': ['src/**/*.ts', 'test/**/*.ts']})
SOURCE = 'export function twice(value: number): number {\n  return value * 2;\n}\n'


class TestsTypecheckTest(unittest.TestCase):
    def found(self, files, config=True):
        base = {'.gitignore': 'node_modules\n', 'src/twice.ts': SOURCE}
        if config:
            base[CONFIG] = TSCONFIG
        repository = Repository(dict(base, **files))
        self.addCleanup(repository.close)
        symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        return breaches(RULE, repository.context())

    def test_the_compiler_is_installed(self):
        self.assertTrue(os.path.exists(SERVICE / TSC), 'run pnpm install --frozen-lockfile --ignore-scripts in the service root')

    def test_tests_that_type_check_are_accepted(self):
        test = 'import { twice } from "../src/twice.ts";\nexport const four: number = twice(2);\n'
        self.assertEqual(self.found({'test/twice.test.ts': test}), [])

    def test_a_type_error_in_a_test_is_refused_at_its_line(self):
        test = 'import { twice } from "../src/twice.ts";\n\nexport const four: string = twice("2");\n'
        found = self.found({'test/twice.test.ts': test})
        self.assertTrue(found)
        self.assertTrue(all(path == 'test/twice.test.ts' and line == 3 for path, line, _ in found))
        self.assertTrue(all('error TS' in message for _, _, message in found))

    def test_a_missing_configuration_is_refused(self):
        found = self.found({}, config=False)
        self.assertEqual([(path, line) for path, line, _ in found], [(CONFIG, 0)])


if __name__ == '__main__':
    unittest.main()
