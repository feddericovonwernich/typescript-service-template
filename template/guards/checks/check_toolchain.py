"""Proves toolchain-config-not-loosened through the real ESLint and TypeScript.

The fixtures borrow the service's installed node_modules, so these checks fail (never skip) when the
dependencies are not installed: install them first.
"""
import json
from pathlib import Path
import unittest

from checks.check_history import entry, history
from checks.support import Repository, breaches, symlink
from rules.toolchain import RULES, RULE_ID

RULE = RULES[0]
SERVICE = Path(__file__).resolve().parents[2]


def eslint(rules, ignores=(), linter=None):
    blocks = [{'ignores': list(ignores)}] if ignores else []
    if linter:
        blocks.append({'linterOptions': linter})
    blocks.append({'files': ['src/**/*.mjs'], 'rules': rules})
    return f'export default {json.dumps(blocks)};\n'


def tsconfig(include=('src/**/*.mjs',), exclude=None, **options):
    config = {'compilerOptions': dict({'strict': True, 'noUnusedLocals': True, 'allowJs': True}, **options),
              'include': list(include)}
    if exclude is not None:
        config['exclude'] = list(exclude)
    return json.dumps(config)


BASE = {'eslint.config.mjs': eslint({'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]},
                                    linter={'reportUnusedDisableDirectives': 'error'}),
        'tsconfig.json': tsconfig()}
RECORD = '#9, 2026-12-20, the generated client breaks no-console on purpose.'


class ToolchainConfigTest(unittest.TestCase):
    def found(self, now, recorded=False, base=BASE, link=True):
        files = dict({'.gitignore': 'node_modules\n', 'src/a.mjs': 'export const a = 1;\n',
                      'src/b.mjs': 'export const b = 2;\n', 'guards/HISTORY.md': history([entry(RULE_ID, 'repo')])},
                     **base)
        repository = Repository(files)
        self.addCleanup(repository.close)
        if link:
            symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        revision = repository.commit()
        for name, text in now.items():
            if text is None:
                (repository.root / name).unlink()
            else:
                repository.write({name: text})
        if recorded:
            repository.write({'guards/HISTORY.md': history([entry(RULE_ID, 'repo', Changed=RECORD)])})
        return [(path, message.split(':')[0]) for path, _, message in
                breaches(RULE, repository.context(revision, change_ref=r'#\d+'))]

    def test_eslint_and_typescript_are_installed(self):
        self.assertTrue((SERVICE / 'node_modules' / 'eslint').exists(), 'run pnpm install in the service root')

    def test_an_unchanged_configuration_passes(self):
        self.assertEqual(self.found({}), [])

    def test_tightening_passes(self):
        self.assertEqual(self.found({
            'eslint.config.mjs': eslint({'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}],
                                         'no-var': 'error'}, linter={'reportUnusedDisableDirectives': 'error'}),
            'tsconfig.json': tsconfig(include=('src/**/*.mjs', 'test/**/*.mjs'), noImplicitOverride=True)}), [])

    def test_a_rule_turned_off_downgraded_or_dropped_is_refused(self):
        for rules in ({'eqeqeq': 'off', 'no-console': ['error', {'allow': ['warn']}]},
                      {'eqeqeq': 'warn', 'no-console': ['error', {'allow': ['warn']}]},
                      {'no-console': ['error', {'allow': ['warn']}]}):
            with self.subTest(rules=rules):
                found = self.found({'eslint.config.mjs': eslint(rules, linter={'reportUnusedDisableDirectives': 'error'})})
                self.assertEqual(found, [('eslint.config.mjs', 'eqeqeq turned off or downgraded (src/a.mjs, src/b.mjs)')])

    def test_changed_rule_options_are_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn', 'log']}]},
            linter={'reportUnusedDisableDirectives': 'error'})})
        self.assertEqual(found, [('eslint.config.mjs', 'no-console options changed (src/a.mjs, src/b.mjs)')])

    def test_a_file_no_longer_linted_is_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]}, ignores=['src/b.mjs'],
            linter={'reportUnusedDisableDirectives': 'error'})})
        self.assertEqual(found, [('eslint.config.mjs', 'ESLint no longer lints the file (src/b.mjs)')])

    def test_weaker_disable_directive_reporting_is_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]},
            linter={'reportUnusedDisableDirectives': 'warn'})})
        self.assertEqual(found, [('eslint.config.mjs',
                                  'unused disable directives reported less strictly '
                                  '(eslint.config.mjs, src/a.mjs, src/b.mjs)')])

    def test_a_compiler_flag_turned_off_is_refused(self):
        for options, flag in (({'noUnusedLocals': False}, 'noUnusedLocals'),
                              ({'strictNullChecks': False}, 'strictNullChecks'),
                              ({'strict': False}, 'strict')):
            with self.subTest(flag=flag):
                found = self.found({'tsconfig.json': tsconfig(**options)})
                self.assertIn(('tsconfig.json', f'tsconfig.json turned off {flag}'), found)

    def test_a_tsconfig_that_covers_less_is_refused(self):
        self.assertEqual(self.found({'tsconfig.json': tsconfig(include=('src/a.mjs',))}),
                         [('tsconfig.json', 'tsconfig.json include dropped src/**/*.mjs')])
        self.assertEqual(self.found({'tsconfig.json': tsconfig(exclude=('src/b.mjs',))}),
                         [('tsconfig.json', 'tsconfig.json exclude added src/b.mjs')])
        self.assertEqual(self.found({'tsconfig.json': None}), [('tsconfig.json', 'tsconfig.json is gone')])

    def test_a_new_record_allows_loosening(self):
        found = self.found({'eslint.config.mjs': eslint({'eqeqeq': 'off'}), 'tsconfig.json': tsconfig(strict=False)},
                           recorded=True)
        self.assertEqual(found, [])

    def test_without_a_base_nothing_is_compared(self):
        repository = Repository(BASE)
        self.addCleanup(repository.close)
        self.assertEqual(breaches(RULE, repository.context()), [])

    def test_missing_packages_are_refused(self):
        found = self.found({'eslint.config.mjs': eslint({'eqeqeq': 'off'})}, link=False)
        self.assertEqual(found, [('eslint.config.mjs', 'ESLint and TypeScript are needed to compare the configuration with the base')])


if __name__ == '__main__':
    unittest.main()
