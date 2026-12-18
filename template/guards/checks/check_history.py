import unittest

from checks.support import Repository, breaches
from rules.history import RULES

RULE = RULES[0]


def entry(rule_id, scope='code', retired=None, **fields):
    values = dict(Scope=scope, Added='#3, 2026-01-02', Prevents='a pattern.', Incident='what happened.',
                  Comply='what to do.')
    values.update(fields)
    if retired:
        values['Retired'] = retired
    return f'### {rule_id}\n' + ''.join(f'- **{k}:** {v}\n' for k, v in values.items() if v is not None) + '\n'


def history(active=(), retired=()):
    return '# Guard history\n\n## Active\n\n' + ''.join(active) + '## Retired\n\n' + ''.join(retired)


class HistoryTest(unittest.TestCase):
    def found(self, text, rules=None, base_text=None, files=None, **config):
        repository = Repository(dict(files or {}, **{'guards/HISTORY.md': base_text if base_text is not None else text}))
        self.addCleanup(repository.close)
        base = None
        if base_text is not None:
            base = repository.commit()
            repository.write({'guards/HISTORY.md': text})
        context = repository.context(base, rules if rules is not None else {'a': 'code'}, **config)
        return sorted(message for _, _, message in breaches(RULE, context))

    def test_complete_entries_for_each_rule_are_accepted(self):
        text = history([entry('a', Incident='a Java List<String> field and an <a> tag leaked.')],
                       [entry('old', retired='local-cleanup, 2026-02-03, replaced by a.')])
        self.assertEqual(self.found(text), [])

    def test_change_references_without_hosting_are_accepted(self):
        for ref in ('!42', 'a1b2c3d', 'OPS-12', 'local-adopt-guards'):
            with self.subTest(ref=ref):
                self.assertEqual(self.found(history([entry('a', Added=f'{ref}, 2026-01-02')])), [])

    def test_placeholders_bad_scope_and_missing_fields_are_refused(self):
        text = history([entry('a', scope='lint', Added='#PR, YYYY-MM-DD', Incident='<what happened>', Comply=None)])
        self.assertEqual(self.found(text), sorted([
            'a: fill in **Added:**', 'a: fill in **Incident:**', 'a: fill in **Comply:**',
            'a: Scope is one of code, tests, docs, repo, runtime']))

    def test_the_recorded_scope_must_match_the_registered_rule(self):
        self.assertEqual(self.found(history([entry('a', scope='runtime')])),
                         ['a: the rule is registered with scope code, not runtime'])

    def test_rules_and_entries_must_match_and_appear_once(self):
        text = history([entry('a'), entry('stale')], [entry('a', retired='#9, 2026-02-03, gone.')])
        self.assertEqual(self.found(text, rules={'a': 'code', 'b': 'code'}), [
            'a has more than one entry: keep one, in Active or Retired',
            'b has no Active entry: add one (or move it back from Retired)',
            'stale is Active but nothing enforces it: register it, name it in config.enforced_elsewhere, '
            'or move it to Retired'])

    def test_examples_in_fenced_code_are_not_entries(self):
        text = history([entry('a'), '```markdown\n### example\n- **Scope:** code\n```\n\n'])
        self.assertEqual(self.found(text), [])

    def test_changed_lines_name_the_change_date_and_reason(self):
        good = entry('a', Changed='#7, 2026-02-01, generated code moved.')
        self.assertEqual(self.found(history([good])), [])
        self.assertEqual(self.found(history([entry('a', Changed='#7, 2026-02-01, kept List<String> keys.')])), [])
        message = 'a: each Changed line gives the change, the date and the reason, e.g. "#12, 2026-01-31, generated code moved"'
        for changed in ('<change>, <date>, <what and why>', 'local-change, 2026-12-18, <why>', '#7, 2026-02-01,', '#7'):
            with self.subTest(changed=changed):
                self.assertEqual(self.found(history([entry('a', Changed=changed)])), [message])

    def test_any_change_ref_pattern_applies_to_the_change_alone(self):
        for pattern in (r'local-([a-z]+)|#([0-9]+)', r'^(local-[a-z]+|#[0-9]+)$', r'(?i)LOCAL-[a-z]+|#[0-9]+'):
            for ref in ('local-x', '#7'):
                with self.subTest(pattern=pattern, ref=ref):
                    good = entry('a', Added=f'{ref}, 2026-01-02', Changed=f'{ref}, 2026-02-01, generated code moved.')
                    self.assertEqual(self.found(history([good]), change_ref=pattern), [])
                    bad = entry('a', Added=f'{ref}, 2026-01-02', Changed=f'{ref}, 2026-02-01, <why>')
                    self.assertEqual(len(self.found(history([bad]), change_ref=pattern)), 1)

    def test_dates_must_exist_and_reasons_must_say_something(self):
        for changed in ('#7, 2026-02-31, generated code.', '#7, 2026-12-01,,', '#7, 2026-12-01, ;:', '#7, 2026-12-01raised.',
                        '#7, 2026-12-18T11:30:00Z', '#7, 2026-12-18', '#7, 2026-12-18, 11:30',
                        '#7, 2026-12-18 11:30:00Z', '#7, 2026-12-18, 11:30 UTC', '#7, 2026-12-18, 09:00+01:00',
                        '#7, 2026-12-18 11:30 utc', '#7, 2026-12-18 11:30 PM', '#7, 2026-12-18 11:30AM',
                        '#7, 2026-12-18 11:30 p.m. CET', '#7, 2026-12-18 11:30 cet', '#7, 2026-12-18 11:30 Europe/Berlin'):
            with self.subTest(changed=changed):
                self.assertEqual(len(self.found(history([entry('a', Changed=changed)]))), 1)
        self.assertEqual(len(self.found(history([entry('a', Added='#3, 2026-13-02')]))), 1)
        for fine in ('#7, 2026-12-18, 11:30 UTC: raised for parsers.', '#7, 2026-12-18 11:30 pm, raised for parsers.',
                     '#7, 2026-12-18, Raised to 600 for PR 7.'):
            self.assertEqual(self.found(history([entry('a', Changed=fine)])), [])
        self.assertEqual(len(self.found(history([], [entry('a', retired='#9, 2026-02-03, --')]), rules={})), 1)

    def test_a_custom_change_reference_still_needs_the_date_and_reason(self):
        custom = r'local-[a-z]+|#[0-9]+'
        self.assertEqual(self.found(history([entry('a', Added='local-x, 2026-01-02', Changed='local-adjust, 2026-02-01, why.')]),
                                    change_ref=custom), [])
        for changed in ('local-adjust', '#7', 'local-adjust, 2026-02-01'):
            with self.subTest(changed=changed):
                self.assertEqual(len(self.found(history([entry('a', Added='local-x, 2026-01-02', Changed=changed)]),
                                                change_ref=custom)), 1)

    def test_a_repeated_changed_line_is_refused(self):
        line = '#7, 2026-02-01, generated code moved.'
        twice = entry('a', Changed=line).replace('\n\n', f'\n- **Changed:** {line}\n\n')
        self.assertEqual(self.found(history([twice])),
                         ['a: each Changed line records a different change; remove the repeated one'])

    def test_a_retired_entry_needs_its_reason(self):
        text = history([entry('a')], [entry('old', retired='#9, 2026-02-03')])
        self.assertEqual(self.found(text), ['old: Retired gives the reason after the change and date'])

    def test_rules_enforced_elsewhere_name_where_they_run_and_a_file_that_names_them(self):
        text = history([entry('a'), entry('no-debug', scope='tests')])
        files = {'eslint.config.js': '// no-debugger\n', 'conftest.py': '# rule: no-debug\n'}
        self.assertEqual(self.found(text, files=files, enforced_elsewhere={'no-debug': ('ci:lint', 'eslint.config.js')}),
                         ['no-debug is said to be configured in eslint.config.js, which does not name it: fix guards/config.json'])
        self.assertEqual(self.found(text, files=files, enforced_elsewhere={'no-debug': ('lint', 'conftest.py')}),
                         ["no-debug: enforced_elsewhere takes ('test_command' or 'ci:<job>', file): fix guards/config.json"])
        self.assertEqual(self.found(text, files=files, test_command=('pytest',),
                                    enforced_elsewhere={'no-debug': ('test_command', 'conftest.py')}), [])
        self.assertEqual(self.found(text, files=files, test_command=(),
                                    enforced_elsewhere={'no-debug': ('test_command', 'conftest.py')}),
                         ['no-debug is said to run in test_command, which runs nothing: set test_command or move the rule'])

    def test_against_the_base_entries_may_retire_but_never_disappear(self):
        before = history([entry('a'), entry('b')])
        retired = history([entry('a')], [entry('b', retired='#9, 2026-02-03, superseded.')])
        self.assertEqual(self.found(retired, base_text=before), [])
        self.assertEqual(self.found(history([entry('a')]), base_text=before),
                         ['b was deleted from the history: entries are never deleted; move it to Retired'])

    def test_a_moved_history_is_compared_with_its_old_path(self):
        before = history([entry('a'), entry('b')])
        repository = Repository({'guards/HISTORY.md': before, 'guards/config.json': '{"test_command": []}'})
        self.addCleanup(repository.close)
        base = repository.commit()
        (repository.root / 'docs').mkdir()
        repository.git('mv', 'guards/HISTORY.md', 'docs/GUARDS.md')
        repository.write({'docs/GUARDS.md': history([entry('a')]),
                          'guards/config.json': '{"test_command": [], "history": "docs/GUARDS.md"}'})
        context = repository.context(base, {'a': 'code'}, history='docs/GUARDS.md')
        self.assertEqual(sorted(m for _, _, m in breaches(RULE, context)),
                         ['b was deleted from the history: entries are never deleted; move it to Retired'])

    def test_changed_lines_at_the_base_are_never_edited_or_deleted(self):
        old = '#7, 2026-12-01, excluded generated fixtures.'
        before = history([entry('a', Changed=old)])
        message = (f'a: the Changed line "{old}" was edited or removed: '
                   'Changed lines are never edited or deleted; add a new one')
        added = entry('a', Changed=old).replace('\n\n', '\n- **Changed:** #8, 2026-12-18, parsers are generated.\n\n')
        self.assertEqual(self.found(history([added]), base_text=before), [])
        self.assertEqual(self.found(history([entry('a', Changed='#7, 2026-12-01,   excluded  generated fixtures.  ')]),
                                    base_text=before), [])
        for now in ('#70, 2026-12-01, excluded generated fixtures.', '#8, 2026-12-18, parsers are generated.', None):
            with self.subTest(now=now):
                self.assertEqual(self.found(history([entry('a', Changed=now)]), base_text=before), [message])
        retired = history([], [entry('a', Changed=old, retired='#9, 2026-12-20, superseded.')])
        self.assertEqual(self.found(retired, rules={}, base_text=before), [])

    def test_narrowing_change_ref_keeps_the_old_forms_in_the_union(self):
        text = history([entry('a', Added='local-start, 2026-01-02', Changed='local-old, 2026-12-01, fixtures.')])
        self.assertEqual(len(self.found(text, change_ref=r'#\d+')), 2)  # Added and Changed no longer match
        self.assertEqual(self.found(text, change_ref=r'#\d+|local-[A-Za-z0-9][\w.-]*'), [])

    def test_a_base_with_crlf_line_ends_is_still_compared(self):
        before = history([entry('a'), entry('b')]).replace('\n', '\r\n').encode()
        repository = Repository({'guards/HISTORY.md': before})
        self.addCleanup(repository.close)
        base = repository.commit()
        repository.write({'guards/HISTORY.md': history([entry('a')])})
        self.assertEqual([m for _, _, m in breaches(RULE, repository.context(base, {'a': 'code'}))],
                         ['b was deleted from the history: entries are never deleted; move it to Retired'])


if __name__ == '__main__':
    unittest.main()
