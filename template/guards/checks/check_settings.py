import json
import unittest

from checks.check_history import entry, history
from checks.support import Repository, breaches
from rules.options import parse
from rules.settings import RULES

RULE = RULES[0]
BASE = {'test_command': [], 'size_limit': 500, 'size_extensions': ['.py', '.ts'], 'change_ref': r'#\d+'}
NOW = dict(test_command=(), size_extensions=frozenset(('.py', '.ts')), change_ref=r'#\d+')
NEEDS = ': loosening a guard needs a new "- **Changed:** <change>, <date>, <why>" line in the {} history entry, or the entry moved to Retired with its record'


class GuardConfigTest(unittest.TestCase):
    def found(self, now, history_now, history_before=None, base=BASE, rules=(('file-size', 'code'),)):
        files = {'guards/HISTORY.md': history_before or history([entry('file-size')])}
        if base is not None:
            files['guards/config.json'] = base if isinstance(base, str) else json.dumps(base)
        repository = Repository(files)
        self.addCleanup(repository.close)
        revision = repository.commit()
        repository.write({'guards/HISTORY.md': history_now})
        return sorted(m for _, _, m in breaches(RULE, repository.context(revision, rules=dict(rules), **dict(NOW, **now))))

    def test_loosening_without_a_recorded_change_is_refused(self):
        self.assertEqual(self.found(dict(size_limit=5000, exclude=('src/',), size_extensions=frozenset(('.py',))),
                                    history([entry('file-size')])), [
            'exclude gained src/' + NEEDS.format('file-size'),
            'size_extensions dropped .ts' + NEEDS.format('file-size'),
            'size_limit rose from 500 to 5000' + NEEDS.format('file-size')])

    def test_a_new_valid_record_allows_it_and_tightening_needs_none(self):
        recorded = history([entry('file-size', Changed='#7, 2026-02-01, generated code moved to src/gen.')])
        self.assertEqual(self.found(dict(exclude=('src/gen/',)), recorded), [])
        self.assertEqual(self.found(dict(size_limit=300), history([entry('file-size')])), [])

    def test_blank_placeholder_or_repeated_records_do_not_count(self):
        for changed in ('', '<change>, <date>, <what and why>', '#PR, YYYY-MM-DD, why'):
            with self.subTest(changed=changed):
                found = self.found(dict(size_limit=5000), history([entry('file-size', Changed=changed)]))
                self.assertEqual(len(found), 1)
        before = history([entry('file-size', Changed='#7, 2026-02-01, an earlier reason.')])
        self.assertEqual(len(self.found(dict(size_limit=5000), before, history_before=before)), 1)

    def test_reformatting_an_old_record_is_not_a_new_one(self):
        before = history([entry('file-size', Changed='#7, 2026-12-01, excluded generated fixtures.')])
        for now in ('#7, 2026-12-01,  excluded generated fixtures.', '#7, 2026-12-01; excluded generated fixtures.'):
            with self.subTest(now=now):
                self.assertEqual(len(self.found(dict(size_limit=5000), history([entry('file-size', Changed=now)]),
                                                history_before=before)), 1)
        both = history([entry('file-size', Changed='#7, 2026-12-01, excluded generated fixtures.')
                        .replace('\n\n', '\n- **Changed:** #8, 2026-12-02, limit raised for parsers.\n\n')])
        self.assertEqual(self.found(dict(size_limit=5000), both, history_before=before), [])

    def test_only_a_record_the_base_did_not_have_counts(self):
        old = '#7, 2026-12-01, excluded generated fixtures.'
        before = history([entry('file-size', Changed=old)])

        def with_lines(*values):
            text = entry('file-size', Changed=values[0])
            for value in values[1:]:
                text = text.replace('\n\n', f'\n- **Changed:** {value}\n\n')
            return history([text])

        self.assertEqual(len(self.found(dict(size_limit=5000), with_lines(old), history_before=before)), 1)
        overwritten = with_lines('#8, 2026-12-18, raised limit to support tests.')
        self.assertEqual(len(self.found(dict(size_limit=5000), overwritten, history_before=before)), 1)
        # A reused id with a new date and reason is a new decision; guard-history keeps old lines unedited.
        self.assertEqual(self.found(dict(size_limit=5000), with_lines(old, '#7, 2026-12-18, parsers are generated.'),
                                    history_before=before), [])

    def test_changing_change_ref_neither_creates_nor_removes_records(self):
        old = 'local-old, 2026-12-01, excluded generated fixtures.'
        before = history([entry('file-size', Changed=old)])
        narrow, wide = r'#\d+', r'#\d+|local-[a-z]+'
        # The old record was outside the base's pattern; widening it now does not make it new.
        self.assertEqual(len(self.found(dict(size_limit=5000, change_ref=wide), before, history_before=before,
                                        base=dict(BASE, change_ref=narrow))), 2)  # the limit and change_ref
        # Narrowing it does not hide the old record from the count, so one added decision is enough.
        added = history([entry('file-size', Changed=old).replace(
            '\n\n', '\n- **Changed:** #11, 2026-12-18, parsers are generated.\n\n')])
        found = self.found(dict(size_limit=5000, change_ref=narrow), added, history_before=before,
                           base=dict(BASE, change_ref=wide))
        self.assertNotIn('size_limit rose from 500 to 5000' + NEEDS.format('file-size'), found)

    def test_layout_skills_generated_and_pattern_loosenings_need_records(self):
        pattern = {'id': 'no-sleep', 'scope': 'tests', 'pattern': 'sleep', 'files': ['tests/**'], 'message': 'wait'}
        base = dict(BASE, layout={'.': ['src/'], 'docs': ['*.md']}, skill_harnesses=['.claude/skills', '.omp/skills'],
                    generated={'api.json': ['make', 'api'], 'b.json': ['make', 'b']}, patterns=[pattern])
        now = parse(json.dumps(dict(base, layout={'.': ['src/', 'scripts/']}, skill_harnesses=['.claude/skills'],
                                    skills_folder='skills', generated={'api.json': ['cat', 'api.json']},
                                    patterns=[dict(pattern, owners=['tests/**'])])))[0]
        found = self.found(dict(layout=now.layout, skill_harnesses=now.skill_harnesses, skills_folder=now.skills_folder,
                                generated=now.generated, patterns=now.patterns), history([entry('file-size')]), base=base)
        self.assertEqual([message.split(': loosening')[0] for message in found], [
            'generated dropped b.json', 'layout no longer restricts docs/', 'layout now allows scripts/ in ./',
            'pattern no-sleep changed its scope, pattern, files, owners or skip', 'skill_harnesses dropped .omp/skills',
            'skills_folder changed', 'the command that generates api.json changed'])
        removed = parse(json.dumps(dict(base, patterns=[])))[0]
        found = self.found(dict(layout=removed.layout, skill_harnesses=removed.skill_harnesses,
                                generated=removed.generated), history([entry('file-size')]), base=base)
        self.assertEqual(found, ['pattern no-sleep was removed' + NEEDS.format('no-sleep')])

    def test_a_new_exclusion_needs_a_record_from_every_registered_rule_it_hides(self):
        both = (('file-size', 'code'), ('relative-links-resolve', 'docs'), ('layout', 'repo'))
        self.assertEqual(self.found(dict(exclude=('junk/',)), history([entry('file-size')]), rules=both), [
            'exclude gained junk/' + NEEDS.format('file-size'),
            'exclude gained junk/' + NEEDS.format('relative-links-resolve')])
        size_only = history([entry('file-size', Changed='#7, 2026-02-01, vendored code.'), entry('relative-links-resolve')])
        self.assertEqual(self.found(dict(exclude=('junk/',)), size_only, rules=both),
                         ['exclude gained junk/' + NEEDS.format('relative-links-resolve')])
        self.assertEqual(self.found(dict(exclude=('junk/',)), size_only, rules=(('layout', 'repo'),)), [])

    def test_a_prefix_an_earlier_kit_never_matched_is_new_when_written_canonically(self):
        for old in (['./src/'], ['/src'], ['../src'], ['.']):
            with self.subTest(old=old):
                self.assertEqual(self.found(dict(exclude=('src',)), history([entry('file-size')]),
                                            base=dict(BASE, exclude=old)),
                                 ['exclude gained src' + NEEDS.format('file-size')])
        for old in (['vendor', 'vendor/'], ['vendor', '../outside', '/vendor', '.']):
            with self.subTest(old=old):  # cleaning up settings an earlier kit accepted needs no record
                self.assertEqual(self.found(dict(exclude=('vendor',)), history([entry('file-size')]),
                                            base=dict(BASE, exclude=old)), [])
                self.assertEqual(self.found(dict(exclude=()), history([entry('file-size')]),
                                            base=dict(BASE, exclude=old)), [])

    def test_retiring_a_rule_in_the_change_records_its_loosening(self):
        pattern = {'id': 'no-sleep', 'scope': 'tests', 'pattern': 'sleep', 'files': ['tests/**'], 'message': 'wait'}
        base = dict(BASE, patterns=[pattern], layout={'.': ['src/']})
        before = history([entry('file-size'), entry('no-sleep', scope='tests'), entry('layout', scope='repo')])
        retired = history([entry('file-size')], [entry('no-sleep', scope='tests', retired='#9, 2026-02-03, fake clock now.'),
                                                 entry('layout', scope='repo', retired='#9, 2026-02-03, no fixed layout.')])
        self.assertEqual(self.found(dict(patterns=(), layout={}), retired, before, base=base), [])
        unreasoned = history([entry('file-size')], [entry('no-sleep', scope='tests', retired='#9, 2026-02-03'),
                                                    entry('layout', scope='repo', retired='#9, 2026-02-03, no fixed layout.')])
        self.assertEqual([m.split(':')[0] for m in self.found(dict(patterns=(), layout={}), unreasoned, before, base=base)],
                         ['pattern no-sleep was removed'])
        scope = parse(json.dumps({'patterns': [dict(pattern, scope='code')]}))[0].patterns
        self.assertEqual([m.split(':')[0] for m in self.found(dict(patterns=scope, layout={'': ('src/',)}), before,
                                                              before, base=base)],
                         ['pattern no-sleep changed its scope, pattern, files, owners or skip'])
        skip = parse(json.dumps({'patterns': [dict(pattern, skip=['tests/vendor/**'])]}))[0].patterns
        self.assertEqual([m.split(':')[0] for m in self.found(dict(patterns=skip, layout={'': ('src/',)}), before,
                                                              before, base=base)],
                         ['pattern no-sleep changed its scope, pattern, files, owners or skip'])

    def test_tightening_layout_skills_generated_and_patterns_needs_no_record(self):
        base = dict(BASE, layout={'.': ['src/', 'scripts/']})
        pattern = parse(json.dumps({'patterns': [{'id': 'no-sleep', 'scope': 'tests', 'pattern': 'sleep',
                                                  'files': ['tests/**'], 'message': 'wait, reworded'}]}))[0].patterns
        self.assertEqual(self.found(dict(layout={'': ('src/',), 'docs': ('*.md',)}, skill_harnesses=('.claude/skills',),
                                         generated={'api.json': ('make', 'api')}, patterns=pattern),
                                    history([entry('file-size')]), base=base), [])

    def test_test_command_and_enforcement_location_changes_need_records(self):
        self.assertEqual(self.found(dict(test_command=('true',)), history([entry('file-size')])),
                         ['test_command changed (runtime rules and the product tests run through it)'
                          + NEEDS.format('guard-config')])
        base = dict(BASE, enforced_elsewhere={'no-debug': ['test_command', 'hook.ts']})
        self.assertEqual(self.found(dict(enforced_elsewhere={'no-debug': ('ci:lint', 'hook.ts')}),
                                    history([entry('file-size')]), base=base),
                         ['no-debug moved from test_command to ci:lint' + NEEDS.format('no-debug')])

    def test_unset_and_empty_test_commands_differ(self):
        self.assertEqual(self.found(dict(test_command=()), history([entry('file-size')]), base=dict(BASE, test_command=None)),
                         ['test_command changed (runtime rules and the product tests run through it)'
                          + NEEDS.format('guard-config')])

    def test_settings_the_base_did_not_set_are_compared_with_the_defaults(self):
        self.assertEqual(self.found(dict(size_limit=600, size_extensions=parse('{}')[0].size_extensions, change_ref=parse('{}')[0].change_ref),
                                    history([entry('file-size')]), base={'test_command': []}),
                         ['size_limit rose from 500 to 600' + NEEDS.format('file-size')])

    def test_base_settings_that_are_not_data_or_are_malformed_are_reported_not_run(self):
        for base in ('import os  # code, not data', json.dumps(dict(BASE, enforced_elsewhere={'no-debug': []}))):
            with self.subTest(base=base):
                found = self.found({}, history([entry('file-size')]), base=base)
                self.assertEqual(len(found), 1)
                self.assertTrue(found[0].startswith('cannot read the base settings: guards/config.json at '))

    def test_nothing_is_compared_when_the_base_has_no_settings(self):
        self.assertEqual(self.found(dict(size_limit=5000), history([entry('file-size')]), base=None), [])


class SettingsFileTest(unittest.TestCase):
    def test_comments_defaults_and_validation(self):
        config, keys = parse('{"_about": "x", "test_command": ["npm", "test"], "size_extensions": [".TS"]}')
        self.assertEqual((config.test_command, config.size_extensions, config.size_limit, keys),
                         (('npm', 'test'), frozenset({'.ts'}), 500, frozenset({'test_command', 'size_extensions'})))
        self.assertEqual(parse('{"size_extensions": ["ts", ".Go"]}')[0].size_extensions, frozenset({'.ts', '.go'}))
        self.assertEqual(parse('{"exclude": ["vendor/", "gen/api"]}')[0].exclude, ('vendor', 'gen/api'))
        self.assertEqual(parse('{"exclude": ["./vendor/", "/abs", ".", "src", "src/"]}', base=True)[0].exclude,
                         ('./vendor', '/abs', '.', 'src'))
        with self.assertRaises(ValueError):
            parse('{"test_command": ["cat", "\\u0000"]}')
        for bad in ('[]', '{"size_limit": "500"}', '{"exclude": "vendor/"}', '{"exclude": ["../x"]}',
                    '{"exclude": ["vendor", "vendor/"]}', '{"exclude": ["./vendor/"]}', '{"exclude": ["gen\\\\api"]}', '{"colour": 1}', '{"test_command": [""]}',
                    '{"change_ref": "local-["}', '{"size_extensions": ["src/*.ts"]}',
                    '{"enforced_elsewhere": {"no-debug": []}}', '{"enforced_elsewhere": {"no-debug": ["hook", "a.ts"]}}',
                    '{"enforced_elsewhere": {"no-debug": ["test_command", "a.ts", "b.ts"]}}'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parse(bad)


if __name__ == '__main__':
    unittest.main()
