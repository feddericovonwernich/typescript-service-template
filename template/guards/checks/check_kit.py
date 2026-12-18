import importlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

from checks.check_history import entry, history
from checks.support import Repository, breaches
from rules.kit import command_rule, program, relative

KIT = Path(__file__).resolve().parents[1]
NESTED = 'GUARDS_NESTED_RUN'


class ProgramTest(unittest.TestCase):
    def test_a_repository_wrapper_resolves_from_the_root_and_a_bare_name_from_path(self):
        repository = Repository({'gradlew': '#!/bin/sh\nexit 0\n'})
        self.addCleanup(repository.close)
        os.chmod(repository.root / 'gradlew', 0o755)
        self.assertEqual(program(['./gradlew', 'test'], repository.root)[1:], ['test'])
        self.assertTrue(program(['./gradlew'], repository.root)[0].startswith(str(repository.root)))
        self.assertIsNone(program(['./missing'], repository.root))
        self.assertIsNotNone(program(['git', '--version'], repository.root))  # the kit needs Git on PATH

    def test_a_path_on_another_volume_is_reported_absolute(self):
        original = os.path.relpath

        def other_volume(path, start=None):
            raise ValueError('path is on mount D:, start on mount C:')

        os.path.relpath = other_volume
        try:
            self.assertEqual(relative(KIT, '/elsewhere/x.ts'), '/elsewhere/x.ts')
        finally:
            os.path.relpath = original


class CommandRuleTest(unittest.TestCase):
    def context(self):
        repository = Repository({'src/app.ts': 'x\n'})
        self.addCleanup(repository.close)
        return repository.context()

    def rule(self, script, **kwargs):
        return command_rule('lint', 'code', 'lint findings', [sys.executable, '-c', script], **kwargs)

    def test_a_tool_reports_breaches_in_any_language_and_path_form(self):
        context = self.context()
        absolute = str(context.root / 'src' / 'app.ts')
        script = ("print('src/app.ts:3:7: no-console: use the logger'); print('src/app.ts:9: no column');"
                  f"print({absolute + ':4:1: absolute'!r}); print(r'C:\\\\repo\\\\x.ts:7:3: drive')")
        found = breaches(self.rule(script, advice='(see HISTORY.md)'), context)
        self.assertEqual([(path, line) for path, line, _ in found if not path.endswith('x.ts')],
                         [('src/app.ts', 3), ('src/app.ts', 4), ('src/app.ts', 9)])
        self.assertTrue(any(line == 7 and message.startswith('drive') for _, line, message in found))
        self.assertIn('no-console: use the logger (see HISTORY.md)', [message for _, _, message in found])

    def test_a_clean_tool_run_is_accepted(self):
        self.assertEqual(breaches(self.rule('pass'), self.context()), [])

    def test_a_failing_or_missing_tool_is_a_breach_not_a_pass(self):
        context = self.context()
        failing = breaches(self.rule('import sys; print("boom"); sys.exit(3)'), context)
        self.assertEqual([message for _, _, message in failing], [f'{sys.executable} failed (exit 3): boom'])
        missing = command_rule('y', 'code', 'y', ['no-such-tool-for-guards'])
        self.assertIn('no-such-tool-for-guards is not installed', breaches(missing, context)[0][2])


def kit_modules():
    """The rule modules this kit holds, with their rules, other than the always-required history and patterns."""
    names = ('size', 'links', 'layout', 'skills', 'generated', 'settings')
    present = [name for name in names if (KIT / 'rules' / f'{name}.py').exists()]
    return {name: importlib.import_module(f'rules.{name}').RULES for name in present}


@unittest.skipIf(os.environ.get(NESTED), 'already inside an adopted copy')
class AdoptionTest(unittest.TestCase):
    """Adopt a copy of the kit as SKILL.md describes, in a throwaway repository, and run the full command.

    Only the kit's code is copied. Configuration, registry and history are written here, so the
    adopter's own settings never change the result. The copy's runner runs these checks again,
    so this class skips itself there.
    """

    def adopt(self, test_command='PRODUCT', history_text=None, drop=True):
        repository = Repository()
        self.addCleanup(repository.close)
        guards = repository.root / 'guards'
        modules = kit_modules()
        kept = dict(modules)
        if drop and kept:
            kept.pop(next(iter(kept)))  # adopting includes dropping a rule you do not need
        shutil.copytree(KIT / 'rules', guards / 'rules', ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copy2(KIT / 'run.py', guards / 'run.py')
        (guards / 'checks').mkdir()
        for name in ['__init__', 'support', 'check_history', 'check_patterns', 'check_kit'] + [f'check_{m}' for m in kept]:
            shutil.copy2(KIT / 'checks' / f'{name}.py', guards / 'checks' / f'{name}.py')
        for name in set(modules) - set(kept):
            (guards / 'rules' / f'{name}.py').unlink()
        imports = ', '.join(sorted(['history', 'patterns'] + list(kept)))
        rules = ' + '.join(f'{m}.RULES' for m in ['history'] + sorted(kept))
        (guards / 'rules' / '__init__.py').write_text(
            f'from . import {imports}\n\nRULES = {rules}\n\n\ndef registry(config=None):\n'
            '    return patterns.registry(RULES, config)\n', encoding='utf-8')
        if test_command == 'PRODUCT':
            test_command = [sys.executable, 'product_test.py']
        settings = {'_about': 'Adopted as SKILL.md says; non-ASCII on purpose: café.',
                    'test_command': None if test_command is None else list(test_command),
                    'exclude': ['vendor/'], 'size_extensions': ['.ts', '.py'],
                    'enforced_elsewhere': {'no-debug': ['test_command', 'product_test.py']} if test_command else {},
                    'patterns': [{'id': 'no-print-debugging', 'scope': 'code', 'pattern': r'\bbreakpoint\(',
                                  'files': ['**/*.py'], 'owners': ['guards/**'], 'message': 'remove the breakpoint'}]}
        if 'layout' in kept:
            settings['layout'] = {'.': ['guards/', 'product_test.py', 'gen.txt', '.gitignore']}
        if 'generated' in kept:
            settings['generated'] = {'gen.txt': [sys.executable, '-c', 'print("generated")']}
        (guards / 'config.json').write_text(json.dumps(settings, ensure_ascii=False), encoding='utf-8')
        ids = {rule.id: rule.scope for rule in importlib.import_module('rules.history').RULES}
        if test_command:
            ids['no-debug'] = 'runtime'  # a rule the product tests' hook enforces
        ids['no-print-debugging'] = 'code'  # a pattern rule declared in config.json
        for rule_list in kept.values():
            ids.update({rule.id: rule.scope for rule in rule_list})
        dropped = [rule for name, rule_list in modules.items() if name not in kept for rule in rule_list]
        repository.write({
            'guards/HISTORY.md': history_text or history(
                [entry(rule_id, scope=scope, Added='local-adopt-guards, 2026-01-01') for rule_id, scope in ids.items()],
                [entry(rule.id, scope=rule.scope, Added='local-adopt-guards, 2026-01-01',
                       retired='local-adopt-guards, 2026-01-01, not needed here.') for rule in dropped]),
            'guards/size-baseline.json': '{}',
            'product_test.py': ('# The no-debug hook would live in the product tests.\nimport os\n'
                                'with open("product-ran.txt", "a") as f:\n    f.write(os.getcwd() + "\\n")\n'),
            '.gitignore': 'product-ran.txt\n__pycache__/\n',
            'gen.txt': 'generated\n',
        })
        return repository

    def run_kit(self, repository, *args):
        return subprocess.run([sys.executable, 'guards/run.py', *args], cwd=repository.root, capture_output=True,
                              text=True, env=dict(os.environ, **{NESTED: '1'}), timeout=300)

    def test_an_adopted_kit_runs_its_checks_and_the_product_tests_once_in_the_root(self):
        repository = self.adopt()
        result = self.run_kit(repository)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((repository.root / 'product-ran.txt').read_text().splitlines(), [str(repository.root)])

    def test_template_placeholders_stop_the_run(self):
        placeholder = history([entry('guard-history', scope='repo', Added='#PR, YYYY-MM-DD')])
        result = self.run_kit(self.adopt(history_text=placeholder, drop=False), '--guards')
        self.assertEqual(result.returncode, 1)
        self.assertIn('guard-history: fill in **Added:**', result.stdout)

    def test_a_failing_kit_check_fails_the_run(self):
        repository = self.adopt()
        repository.write({'guards/checks/check_broken.py': 'import unittest\nclass T(unittest.TestCase):\n'
                                                           '    def test_x(self):\n        self.fail()\n'})
        self.assertEqual(self.run_kit(repository).returncode, 1)
        self.assertFalse((repository.root / 'product-ran.txt').exists())

    def test_setup_problems_exit_2(self):
        self.assertEqual(self.run_kit(self.adopt(test_command=None)).returncode, 2)
        self.assertEqual(self.run_kit(self.adopt(test_command=('no-such-test-tool',))).returncode, 2)
        result = self.run_kit(self.adopt(), '--base', 'no-such-revision')
        self.assertEqual(result.returncode, 2)
        self.assertIn('is not available', result.stderr)
        for empty in ('', ' '):
            result = self.run_kit(self.adopt(), '--base', empty)
            self.assertEqual(result.returncode, 2)
            self.assertIn('--base is empty', result.stderr)


class IsolationTest(unittest.TestCase):
    """Runs in every copy too: it uses only checks every adoption keeps."""

    def test_checks_never_touch_the_calling_repository(self):
        outer = Repository({'staged.ts': 'x\n'})
        self.addCleanup(outer.close)
        head = outer.commit()
        outer.write({'second.ts': 'y\n'})
        outer.git('add', 'second.ts')
        env = dict(os.environ, GIT_DIR=str(outer.root / '.git'), GIT_INDEX_FILE=str(outer.root / '.git' / 'index'),
                   GIT_WORK_TREE=str(outer.root), **{NESTED: '1'})
        command = [sys.executable, '-m', 'unittest', 'checks.check_history']
        result = subprocess.run(command, cwd=KIT, env=env, capture_output=True, text=True, timeout=300)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outer.git('ls-files').stdout.decode().split(), ['second.ts', 'staged.ts'])
        self.assertEqual(outer.git('rev-parse', 'HEAD').stdout.decode().strip(), head)


if __name__ == '__main__':
    unittest.main()
