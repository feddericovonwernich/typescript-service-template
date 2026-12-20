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


def eslint(rules, ignores=(), linter=None, settings=None):
    blocks = [{'ignores': list(ignores)}] if ignores else []
    if linter:
        blocks.append({'linterOptions': linter})
    block = {'files': ['src/**/*.mjs'], 'rules': rules}
    if settings:
        block['settings'] = settings
    blocks.append(block)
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
    def found(self, now, recorded=False, base=BASE, link=True, full=False, below=''):
        files = dict({'.gitignore': 'node_modules\n', 'src/a.mjs': 'export const a = 1;\n',
                      'src/b.mjs': 'export const b = 2;\n', 'src/c/d.mjs': 'export const d = 3;\n',
                      'guards/HISTORY.md': history([entry(RULE_ID, 'repo')])},
                     **base)
        repository = Repository({below + rel: text for rel, text in files.items()})
        self.addCleanup(repository.close)
        root = repository.root / below
        if link:
            symlink(root / 'node_modules', SERVICE / 'node_modules', self)
        revision = repository.commit()
        for name, text in now.items():
            if text is None:
                (root / name).unlink()
            else:
                repository.write({below + name: text})
        if recorded:
            repository.write({below + 'guards/HISTORY.md': history([entry(RULE_ID, 'repo', Changed=RECORD)])})
        return [(path, message if full else message.split(':')[0]) for path, _, message in
                breaches(RULE, repository.context(revision, root=root, change_ref=r'#\d+'))]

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
                self.assertEqual(found, [('eslint.config.mjs', 'eqeqeq turned off or downgraded (src/a.mjs, src/b.mjs, src/c/d.mjs)')])

    def test_changed_rule_options_are_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn', 'log']}]},
            linter={'reportUnusedDisableDirectives': 'error'})})
        self.assertEqual(found, [('eslint.config.mjs', 'no-console options changed (src/a.mjs, src/b.mjs, src/c/d.mjs)')])

    def test_a_file_no_longer_linted_is_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]}, ignores=['src/b.mjs'],
            linter={'reportUnusedDisableDirectives': 'error'})})
        self.assertEqual(found, [('eslint.config.mjs', 'ESLint no longer lints the file (src/b.mjs)'),
                                 ('eslint.config.mjs', 'new global ignore src/b.mjs')])

    def test_weaker_disable_directive_reporting_is_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]},
            linter={'reportUnusedDisableDirectives': 'warn'})})
        self.assertEqual(found, [('eslint.config.mjs',
                                  'reportUnusedDisableDirectives weakened '
                                  '(eslint.config.mjs, src/a.mjs, src/b.mjs and 1 more)')])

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

    def test_a_root_below_the_git_top_level_compares_its_own_tree(self):
        self.assertEqual(self.found({}, below='service/'), [])
        self.assertEqual(self.found({'tsconfig.json': tsconfig(noUnusedLocals=False)}, below='service/'),
                         [('tsconfig.json', 'tsconfig.json turned off noUnusedLocals')])

    def test_a_nested_eslint_config_is_refused(self):
        found = self.found({'src/c/eslint.config.mjs': 'export default [{ files: ["**/*.mjs"], rules: {} }];\n'})
        self.assertIn(('eslint.config.mjs', 'eqeqeq turned off or downgraded (src/c/d.mjs, src/c/eslint.config.mjs)'),
                      found)

    def test_a_nested_eslint_config_in_an_empty_folder_is_refused(self):
        found = self.found({'src/empty/eslint.config.mjs': 'export default [];\n'})
        self.assertIn(('eslint.config.mjs', 'new ESLint configuration src/empty/eslint.config.mjs'), found)

    def test_an_ignore_that_matches_no_file_yet_is_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]}, ignores=['src/domain/**'],
            linter={'reportUnusedDisableDirectives': 'error'})})
        self.assertEqual(found, [('eslint.config.mjs', 'new global ignore src/domain/**')])

    def test_global_ignores_in_every_form_eslint_accepts_are_refused(self):
        rules = '{ eqeqeq: "error", "no-console": ["error", { allow: ["warn"] }] }'
        tail = (f'{{ linterOptions: {{ reportUnusedDisableDirectives: "error" }} }}, '
                f'{{ files: ["src/**/*.mjs"], rules: {rules} }}];\n')
        for config, pattern in (
                ('import { globalIgnores } from "eslint/config";\nexport default [globalIgnores(["src/domain/**"]), ' + tail,
                 'src/domain/**'),
                ('export default [{ name: "future", ignores: ["src/domain/**"] }, ' + tail, 'src/domain/**'),
                ('export default [{ basePath: "src", ignores: ["domain/**"] }, ' + tail, 'src/domain/**'),
                ('import { globalIgnores } from "eslint/config";\n'
                 'export default Promise.resolve([globalIgnores(["src/domain/**"]), ' + tail.replace('];', ']);'),
                 'src/domain/**')):
            with self.subTest(pattern=config.split('[')[1][:30]):
                self.assertIn(('eslint.config.mjs', f'new global ignore {pattern}'),
                              self.found({'eslint.config.mjs': config}))

    def test_a_negated_global_ignore_only_widens(self):
        config = ('export default [{ ignores: ["!src/keep.mjs"] }, { linterOptions: { reportUnusedDisableDirectives: "error" } }, '
                  '{ files: ["src/**/*.mjs"], rules: { eqeqeq: "error", "no-console": ["error", { allow: ["warn"] }] } }];\n')
        self.assertEqual(self.found({'eslint.config.mjs': config}), [])

    def test_an_implicit_include_that_becomes_explicit_is_refused(self):
        base = dict(BASE, **{'tsconfig.json': json.dumps({'compilerOptions': {'strict': True, 'allowJs': True}})})
        self.assertEqual(self.found({'tsconfig.json': json.dumps({'compilerOptions': {'strict': True, 'allowJs': True},
                                                                  'include': ['src/a.mjs']})}, base=base),
                         [('tsconfig.json', 'tsconfig.json include dropped **/*')])

    def test_a_base_config_behind_a_symlink_or_export_ignore_resolves(self):
        base = dict(BASE, **{'guards/tsconfig.real.json': tsconfig(), '.gitattributes': 'guards/ export-ignore\n'})
        del base['tsconfig.json']
        files = dict({'.gitignore': 'node_modules\n', 'src/a.mjs': 'export const a = 1;\n',
                      'guards/HISTORY.md': history([entry(RULE_ID, 'repo')])}, **base)
        repository = Repository(files)
        self.addCleanup(repository.close)
        symlink(repository.root / 'tsconfig.json', 'guards/tsconfig.real.json', self)
        symlink(repository.root / 'node_modules', SERVICE / 'node_modules', self)
        revision = repository.commit()
        self.assertEqual(breaches(RULE, repository.context(revision, change_ref=r'#\d+')), [])

    def test_changed_settings_are_refused(self):
        found = self.found({'eslint.config.mjs': eslint(
            {'eqeqeq': 'error', 'no-console': ['error', {'allow': ['warn']}]},
            linter={'reportUnusedDisableDirectives': 'error'}, settings={'vitest': {'typecheck': True}})})
        self.assertEqual(found, [('eslint.config.mjs', 'ESLint settings changed (src/a.mjs, src/b.mjs, src/c/d.mjs)')])

    def test_other_compiler_options_and_no_check_are_refused(self):
        self.assertEqual(self.found({'tsconfig.json': tsconfig(noCheck=True)}),
                         [('tsconfig.json', 'tsconfig.json changed compiler option noCheck')])
        self.assertEqual(self.found({'tsconfig.json': tsconfig(paths={'pg': ['./stub.d.ts']})}),
                         [('tsconfig.json', 'tsconfig.json changed compiler option paths')])

    def test_a_base_with_local_extends_and_imports_resolves(self):
        base = dict(BASE, **{'tsconfig.base.json': tsconfig(), 'tsconfig.json': json.dumps({'extends': './tsconfig.base.json'}),
                             'eslint.rules.mjs': 'export const rules = { eqeqeq: "error" };\n',
                             'eslint.config.mjs': 'import { rules } from "./eslint.rules.mjs";\n'
                                                  'export default [{ files: ["src/**/*.mjs"], rules }];\n'})
        self.assertEqual(self.found({}, base=base), [])
        self.assertEqual(self.found({'tsconfig.base.json': tsconfig(strict=False)}, base=base),
                         [('tsconfig.json', f'tsconfig.json turned off {flag}') for flag in sorted(
                             ('strict', 'noImplicitAny', 'noImplicitThis', 'strictNullChecks', 'strictFunctionTypes',
                              'strictBindCallApply', 'strictPropertyInitialization', 'strictBuiltinIteratorReturn',
                              'useUnknownInCatchVariables', 'alwaysStrict'))])

    def test_an_unresolvable_base_is_refused_unless_recorded(self):
        base = dict(BASE, **{'eslint.config.mjs': 'import "./gone.mjs";\nexport default [];\n'})
        found = self.found({'eslint.config.mjs': eslint({'eqeqeq': 'error'})}, base=base, full=True)
        self.assertEqual(len(found), 1)
        self.assertTrue(found[0][1].startswith('the base configuration cannot be resolved (Error [ERR_MODULE_NOT_FOUND]'))
        self.assertIn('gone.mjs', found[0][1])
        self.assertEqual(self.found({'eslint.config.mjs': eslint({'eqeqeq': 'error'})}, base=base, recorded=True), [])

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
