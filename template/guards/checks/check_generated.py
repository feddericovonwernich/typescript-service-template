import json
import os
import shlex
import sys
import unittest

from checks.support import Repository, breaches, symlink
from rules.generated import RULES
from rules.kit import GuardError, Rule
from rules.options import parse

RULE = RULES[0]
PRINT = (sys.executable, '-c', 'print("a"); print("b")')
SHOWN = ' '.join(shlex.quote(part) for part in PRINT)


class GeneratedTest(unittest.TestCase):
    def repository(self, files):
        repository = Repository(files)
        self.addCleanup(repository.close)
        return repository

    def found(self, files, generated, repository=None):
        repository = repository or self.repository(files)
        return breaches(RULE, repository.context(generated=generated))

    def test_a_current_file_holds_whatever_its_line_ends(self):
        self.assertEqual(self.found({'out.txt': 'a\nb\n'}, {'out.txt': PRINT}), [])
        self.assertEqual(self.found({'out.txt': b'a\r\nb\r\n'}, {'out.txt': PRINT}), [])

    def test_a_stale_missing_or_failing_file_is_refused(self):
        self.assertEqual(self.found({'out.txt': 'a\nB\n'}, {'out.txt': PRINT}), [
            ('out.txt', 2, f'differs from the output of `{SHOWN}`: regenerate it with `{SHOWN} > out.txt` '
                           '(POSIX shell) and commit both; never edit it by hand')])
        self.assertEqual(self.found({}, {'out.txt': PRINT}),
                         [('out.txt', 1, f'missing: generate it with `{SHOWN} > out.txt` (POSIX shell) and commit it')])
        failing = (sys.executable, '-c', 'import sys; sys.exit("boom")')
        shown = ' '.join(shlex.quote(part) for part in failing)
        self.assertEqual(self.found({'out.txt': ''}, {'out.txt': failing}),
                         [('out.txt', 1, f'`{shown}` failed (exit 1): boom')])

    def test_bytes_are_compared_not_decoded_text(self):
        printer = (sys.executable, '-c', 'import sys; sys.stdout.buffer.write(bytes([255, 10]))')
        self.assertEqual(self.found({'out.bin': b'\xff\n'}, {'out.bin': printer}), [])
        self.assertEqual(len(self.found({'out.bin': b'\xfe\n'}, {'out.bin': printer})), 1)

    def test_a_generator_that_writes_is_refused_and_nothing_is_written_back(self):
        writer = (sys.executable, 'gen.py')
        changed = f'`{shlex.quote(sys.executable)} gen.py` changed '
        repository = self.repository({'gen.py': 'open("out.txt", "w").write("x\\n"); print("x")', 'out.txt': 'HAND\n'})
        self.assertTrue(self.found(None, {'out.txt': writer}, repository)[0][2].startswith(changed + 'out.txt: '))
        deleter = self.repository({'gen.py': 'import os; os.remove("out.txt"); print("x")', 'out.txt': 'x\n'})
        self.assertTrue(self.found(None, {'out.txt': writer}, deleter)[0][2].startswith(changed + 'out.txt: '))
        dirty = self.repository({'gen.py': 'open("src.txt", "w").write("gen"); print("x")', 'out.txt': 'x\n',
                                 'src.txt': 'base', 'tools/other': 'keep'})
        dirty.commit()
        dirty.write({'src.txt': 'local edit'})
        self.assertTrue(self.found(None, {'out.txt': writer}, dirty)[0][2].startswith(changed + 'src.txt: '))
        remover = self.repository({'gen.py': 'import os; os.remove("tools/other"); print("x")', 'out.txt': 'x\n',
                                   'tools/other': 'untracked'})
        self.assertTrue(self.found(None, {'out.txt': writer}, remover)[0][2].startswith(changed + 'tools/other: '))
        linker = self.repository({'out.txt': 'x\n', 'tools/other': 'keep',
                                  'gen.py': 'import os; os.remove("out.txt"); os.symlink("tools/other", "out.txt"); print("x")'})
        if hasattr(os, 'symlink') and sys.platform != 'win32':
            self.assertTrue(self.found(None, {'out.txt': writer}, linker)[0][2].startswith(changed + 'out.txt: '))
            self.assertEqual((linker.root / 'tools/other').read_text(), 'keep')

    def test_a_changed_executable_bit_is_a_write(self):
        if sys.platform == 'win32':
            self.skipTest('no executable bit')
        repository = self.repository({'gen.py': 'import os; os.chmod("tool", 0o755); print("x")', 'out.txt': 'x\n',
                                      'tool': 'echo'})
        found = self.found(None, {'out.txt': (sys.executable, 'gen.py')}, repository)
        self.assertTrue(found[0][2].startswith(f'`{shlex.quote(sys.executable)} gen.py` changed tool: '))

    def test_a_program_is_found_and_earlier_breaches_kept_before_a_setup_error(self):
        import io
        from contextlib import redirect_stdout
        import run
        writer = (sys.executable, 'gen.py')
        repository = self.repository({'gen.py': 'open("src.txt", "w").write("gen"); print("x")', 'a.txt': 'x\n',
                                      'b.txt': '', 'src.txt': 'base', 'gen': '#!/no/such/interpreter\n'})
        with self.assertRaises(GuardError):
            self.found(None, {'a.txt': writer, 'b.txt': ('no-such-generator',)}, repository)
        self.assertEqual((repository.root / 'src.txt').read_text(), 'base')
        if sys.platform == 'win32':
            return
        (repository.root / 'gen').chmod(0o755)
        self.addCleanup(setattr, run, 'registry', run.registry)

        def broken(context):
            raise ValueError('a setting that cannot be read')
        cases = ((GuardError, (RULE,), {'a.txt': writer, 'b.txt': ('./gen',)}),
                 (ValueError, (RULE, Rule('later', 'repo', 'x', broken)), {'a.txt': writer}))
        for error, rules, generated in cases:
            with self.subTest(error=error.__name__):
                run.registry = lambda config, rules=rules: rules  # these rules only, never the adopter's registry
                (repository.root / 'src.txt').write_text('base')
                output = io.StringIO()
                with redirect_stdout(output), self.assertRaises(error):
                    run.check(repository.context(generated=generated))
                self.assertIn('a.txt:1: [generated-files-current] `', output.getvalue())

    def test_a_generator_that_times_out_is_reported_with_what_it_wrote(self):
        import rules.generated as generated
        self.addCleanup(setattr, generated, 'TIMEOUT', generated.TIMEOUT)
        generated.TIMEOUT = 1
        repository = self.repository({'gen.py': 'import time; open("out.txt", "w").write("x"); time.sleep(30)',
                                      'out.txt': 'HAND\n'})
        found = self.found(None, {'out.txt': (sys.executable, 'gen.py')}, repository)
        shown = f'`{shlex.quote(sys.executable)} gen.py` '
        self.assertEqual([message[len(shown):].split(':')[0] for _, _, message in found],
                         ['changed out.txt', 'ran longer than 1s'])

    def test_a_missing_folder_is_part_of_the_command_to_regenerate(self):
        self.assertEqual(self.found({}, {'docs/cli ref.md': PRINT})[0][2],
                         f"missing: generate it with `mkdir -p docs && {SHOWN} > 'docs/cli ref.md'` (POSIX shell) "
                         'and commit it')

    def test_the_file_is_a_regular_file_git_sees(self):
        ignored = {'.gitignore': 'out.txt\n', 'out.txt': 'a\nb\n'}
        self.assertEqual([message.split(',')[0] for _, _, message in self.found(ignored, {'out.txt': PRINT})],
                         ['is ignored by Git'])
        repository = self.repository({'real.txt': 'a\nb\n'})
        symlink(repository.root / 'out.txt', 'real.txt', self)
        self.assertEqual([message.split(':')[0] for _, _, message in self.found(None, {'out.txt': PRINT}, repository)],
                         ['is a link or lies under one'])
        symlink(repository.root / 'ext', '..', self)
        self.assertEqual([message.split(':')[0] for _, _, message in self.found(None, {'ext/new.md': PRINT}, repository)],
                         ['is a link or lies under one'])
        if sys.platform != 'win32' and os.geteuid() != 0:
            locked = self.repository({'out.txt': 'a\nb\n'})
            (locked.root / 'out.txt').chmod(0)
            self.addCleanup((locked.root / 'out.txt').chmod, 0o644)
            self.assertEqual([message.split(' (')[0] for _, _, message in self.found(None, {'out.txt': PRINT}, locked)],
                             ['cannot be read'])

    def test_a_generator_runs_from_the_root_and_setup_problems_stop_the_run(self):
        script = (sys.executable, 'gen.py')
        self.assertEqual(self.found({'gen.py': 'print(open("in.txt").read(), end="")', 'in.txt': 'x\n', 'out.txt': 'x\n'},
                                    {'out.txt': script}), [])
        with self.assertRaises(GuardError):
            self.found({'out.txt': ''}, {'out.txt': ('no-such-generator',)})
        repository = self.repository({'out.txt': '', 'gen': '#!/no/such/interpreter\n'})
        (repository.root / 'gen').chmod(0o755)
        if sys.platform != 'win32':
            with self.assertRaises(GuardError):
                self.found(None, {'out.txt': ('./gen',)}, repository)

    def test_settings_are_validated_and_normalized(self):
        self.assertEqual(parse(json.dumps({'generated': {'./docs//ref.md': ['x'], './/tmp/x': ['y']}}))[0].generated,
                         {'docs/ref.md': ('x',), 'tmp/x': ('y',)})
        for bad in ({'docs/ref.md': []}, {'.': ['x']}, {'/tmp/x': ['x']}, {'./D:/out': ['x']},
                    {'a/../../x': ['x']}, {'docs/ref.md': ['x'], './docs/ref.md': ['y']}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(json.dumps({'generated': bad}))


if __name__ == '__main__':
    unittest.main()
