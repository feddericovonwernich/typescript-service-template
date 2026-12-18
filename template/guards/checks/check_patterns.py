import unittest

from checks.support import Repository, breaches
from rules.options import Pattern, parse
from rules.patterns import rules_for

SLEEP = Pattern('no-sleep-in-tests', 'tests', r'\btime\.sleep\(', ('tests/**/*.py',),
                'wait for the condition itself', ('tests/support/**',))


class PatternsTest(unittest.TestCase):
    def found(self, files, pattern=SLEEP, **config):
        repository = Repository(files)
        self.addCleanup(repository.close)
        context = repository.context(patterns=(pattern,), **config)
        return breaches(rules_for(context.config)[0], context)

    def test_the_pattern_is_refused_in_its_files_except_its_owners(self):
        files = {'tests/a/test_x.py': 'import time\n\ntime.sleep(1)\n', 'tests/support/wait.py': 'time.sleep(0.1)\n',
                 'src/app.py': 'time.sleep(1)\n', 'tests/test_y.py': 'asleep = time.sleep_ish(1)\n'}
        self.assertEqual(self.found(files), [
            ('tests/a/test_x.py', 3, 'wait for the condition itself. Allowed only in tests/support/**.')])

    def test_binary_and_ignored_files_are_skipped_and_exclude_does_not_apply(self):
        files = {'tests/blob.py': b'\0time.sleep(1)', '.gitignore': 'tests/gen/\n', 'tests/gen/x.py': 'time.sleep(1)',
                 'tests/vendor/y.py': 'time.sleep(1)'}
        self.assertEqual([path for path, _, _ in self.found(files, exclude=('tests/vendor/',))], ['tests/vendor/y.py'])
        skipping = Pattern(SLEEP.id, SLEEP.scope, SLEEP.pattern, SLEEP.files, SLEEP.message, SLEEP.owners, ('tests/vendor/**',))
        self.assertEqual(self.found(files, pattern=skipping), [])

    def test_lines_are_the_file_lines_and_globs_are_normalized(self):
        empty = Pattern('no-empty-lines', 'tests', r'^$', ('./tests\\**\\*.py',), 'm')
        empty = parse(__import__('json').dumps({'patterns': [dict(id=empty.id, scope=empty.scope, pattern=empty.pattern,
                                                                   files=list(empty.files), message='m')]}))[0].patterns[0]
        self.assertEqual(empty.files, ('tests/**/*.py',))
        self.assertEqual(self.found({'tests/a.py': 'ok\n', 'tests/b.py': 'ok\n\n'}, pattern=empty),
                         [('tests/b.py', 2, 'm')])
        sets = Pattern('p', 'tests', 'x', ('tests/[ab]*.py',), 'm')
        self.assertEqual([path for path, _, _ in self.found({'tests/a.py': 'x', 'tests/c.py': 'x'}, pattern=sets)],
                         ['tests/a.py'])

    def test_files_that_match_nothing_are_a_breach(self):
        typo = Pattern('p', 'tests', 'x', ('test/**/*.py',), 'm')
        self.assertEqual([(path, message.split(':')[0]) for path, _, message in self.found({'tests/a.py': 'x'}, pattern=typo)],
                         [('guards/config.json', 'pattern p')])
        masked = Pattern('p', 'tests', 'x', ('tests/owner.py', 'test/**/*.py'), 'm', ('tests/owner.py',))
        self.assertEqual([message for _, _, message in self.found({'tests/owner.py': 'x', 'tests/a.py': 'x'}, pattern=masked)],
                         ['pattern p: files glob test/**/*.py matches no file in the repository: fix the glob, or remove it'])

    def test_negated_sets_keep_their_members_and_bad_sets_are_refused(self):
        dash = Pattern('p', 'code', 'OLD', ('src/[!-a]*.ts',), 'm')
        self.assertEqual([path for path, _, _ in self.found({'src/Z.ts': 'OLD', 'src/a.ts': 'OLD', 'src/-x.ts': 'OLD'},
                                                            pattern=dash)], ['src/Z.ts'])
        for bad in ('src/[z-a]*.ts', 'src/[ab'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(__import__('json').dumps({'patterns': [{'id': 'p', 'scope': 'code', 'pattern': 'x', 'files': [bad],
                                                              'message': 'm'}]}))
        with self.assertRaises(ValueError):
            parse('{"layout": {".": ["[z-a]*"]}}')

    def test_settings_of_a_rule_that_is_not_registered_are_refused(self):
        import rules.patterns as patterns
        from rules.history import RULES as HISTORY
        for setting in ('{"layout": {"docs": []}}', '{"generated": {"a": ["x"]}}', '{"skill_harnesses": [".x/skills"]}'):
            with self.subTest(setting=setting), self.assertRaises(ValueError):
                patterns.registry(HISTORY, parse(setting)[0])
        self.assertEqual(patterns.registry(HISTORY, parse('{"layout": {}}')[0]), HISTORY)
        from rules.options import Config
        impostor = Config(layout={'docs': ()}, patterns=(Pattern('layout', 'repo', 'x', ('**',), 'm'),))
        with self.assertRaises(ValueError):  # a pattern never stands in for a kit rule
            patterns.registry(HISTORY, impostor)

    def test_each_pattern_is_a_registered_rule_with_its_scope(self):
        config = parse('{"patterns": [{"id": "no-sleep-in-tests", "scope": "tests", "pattern": "x", '
                       '"files": ["**"], "message": "m"}]}')[0]
        from rules.kit import Rule
        import rules.patterns as patterns
        registry = patterns.registry  # with fixture rules only, never the adopter's registry
        self.assertIn(('no-sleep-in-tests', 'tests'), [(rule.id, rule.scope) for rule in registry((), config)])
        custom = (Rule('no-sleep-in-tests', 'tests', 'sleeping', lambda context: ()),)
        with self.assertRaises(ValueError):
            patterns.registry(custom, config)
        both = parse('{"patterns": [{"id": "old-cli", "scope": "code", "pattern": "x", "files": ["**"], "message": "m"}], '
                     '"enforced_elsewhere": {"old-cli": ["ci:lint", "guards/config.json"]}}')[0]
        with self.assertRaises(ValueError):
            registry((), both)
        with self.assertRaises(ValueError):
            parse('{"patterns": [{"id": "layout", "scope": "repo", "pattern": "x", "files": ["**"], "message": "m"}]}')

    def test_patterns_are_validated_on_load(self):
        good = {'id': 'p', 'scope': 'code', 'pattern': 'x', 'files': ['**'], 'message': 'm'}
        for bad in (dict(good, id='Bad Id'), dict(good, scope='nowhere'), dict(good, pattern='('),
                    dict(good, files=[]), dict(good, message=' '), dict(good, extra=1), dict(good, owners='x'),
                    dict(good, owners=''), dict(good, skip='x'), dict(good, skip=['../x']), dict(good, files=['../x']), dict(good, files=['/abs/**']),
                    dict(good, files=['src/[ab.py']), dict(good, pattern='a{99999999999}')):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(__import__('json').dumps({'patterns': [bad]}))
        with self.assertRaises(ValueError):
            parse(__import__('json').dumps({'patterns': [good, good]}))


if __name__ == '__main__':
    unittest.main()
