import json
import os
import unittest

from checks.support import Repository, breaches, lines, symlink
from rules.kit import GuardError
from rules.size import RULES

RULE = RULES[0]


class FileSizeTest(unittest.TestCase):
    def repo(self, files, baseline=None, at='guards/size-baseline.json'):
        repository = Repository(dict(files, **{at: json.dumps(baseline or {})}))
        self.addCleanup(repository.close)
        return repository

    def messages(self, repository, **kwargs):
        kwargs.setdefault('size_limit', 10)
        return [message for _, _, message in breaches(RULE, repository.context(**kwargs))]

    def paths(self, repository, **kwargs):
        return [path for path, _, _ in breaches(RULE, repository.context(size_limit=10, **kwargs))]

    def test_any_language_over_the_limit_is_refused_and_at_the_limit_is_accepted(self):
        repository = self.repo({'app/main.go': lines(11), 'web/view.tsx': lines(11), 'lib/ok.rs': lines(10),
                                'notes.txt': lines(50)})
        self.assertEqual(self.paths(repository), ['app/main.go', 'web/view.tsx'])

    def test_extensions_written_without_a_dot_still_count(self):
        from rules.options import parse
        repository = self.repo({'large.ts': lines(11)})
        extensions = parse('{"size_extensions": ["ts"]}')[0].size_extensions
        self.assertEqual(self.paths(repository, size_extensions=extensions), ['large.ts'])

    def test_ignored_and_excluded_files_are_not_read(self):
        repository = self.repo({'.gitignore': 'out/\n', 'out/gen.py': lines(99), 'vendor/lib.js': lines(99),
                                'build/real.py': lines(11)})
        self.assertEqual(self.paths(repository, exclude=('vendor/',)), ['build/real.py'])

    def test_files_reached_through_symlinks_are_not_read(self):
        outside = Repository({'example.ts': lines(99)})
        self.addCleanup(outside.close)
        repository = self.repo({'src/ok.ts': lines(3)})
        symlink(repository.root / 'linked.ts', outside.root / 'example.ts', self)
        symlink(repository.root / 'linked-dir', outside.root, self)
        self.assertEqual(self.paths(repository), [])

    def test_the_baseline_holds_a_file_at_its_size_and_asks_to_lower_or_drop_entries(self):
        repository = self.repo({'src/big.py': lines(12), 'was.py': lines(3)}, {'src/big.py': 12})
        self.assertEqual(self.messages(repository), [])
        repository.write({'guards/size-baseline.json': json.dumps({'src/big.py': 14, 'was.py': 20})})
        self.assertEqual(sorted(self.messages(repository)), [
            'shrank to 12 lines: lower its entry in guards/size-baseline.json to 12',
            'was.py is no longer over 10 lines: remove its entry'])

    def test_against_the_base_the_baseline_cannot_gain_entries_or_grow(self):
        repository = self.repo({'big.py': lines(12)}, {'big.py': 12})
        base = repository.commit()
        repository.write({'big.py': lines(13), 'new.ts': lines(20),
                          'guards/size-baseline.json': json.dumps({'big.py': 13, 'new.ts': 20})})
        self.assertEqual(self.messages(repository), [])  # fresh, so a local run alone accepts it
        self.assertEqual(self.messages(repository, base=base), [
            'big.py rose from 12 to 13: the baseline only shrinks',
            'new.ts is new in the baseline: the baseline only shrinks; split the file '
            '(a renamed large file is split, not carried over)'])

    def test_a_moved_baseline_is_compared_with_its_old_path(self):
        # The shipped config.json does not set size_baseline: the base location is the default.
        repository = self.repo({'big.py': lines(12), 'guards/config.json': '{"test_command": []}'}, {'big.py': 12})
        base = repository.commit()
        repository.git('mv', 'guards/size-baseline.json', 'guards/sizes.json')
        repository.write({'big.py': lines(13), 'guards/sizes.json': json.dumps({'big.py': 13}),
                          'guards/config.json': '{"size_baseline": "guards/sizes.json"}'})
        self.assertEqual(self.messages(repository, base=base, size_baseline='guards/sizes.json'),
                         ['big.py rose from 12 to 13: the baseline only shrinks'])

    def test_the_base_is_read_from_a_root_below_the_git_top_level(self):
        repository = self.repo({'pkg/big.ts': lines(12)}, {'big.ts': 12}, at='pkg/guards/size-baseline.json')
        base = repository.commit()
        repository.write({'pkg/big.ts': lines(13), 'pkg/guards/size-baseline.json': json.dumps({'big.ts': 13})})
        self.assertEqual(self.messages(repository, base=base, root=repository.root / 'pkg'),
                         ['big.ts rose from 12 to 13: the baseline only shrinks'])

    def test_against_the_base_shrinking_is_accepted_and_deleting_the_baseline_is_not(self):
        repository = self.repo({'big.py': lines(12)}, {'big.py': 12})
        base = repository.commit()
        repository.write({'big.py': lines(11), 'guards/size-baseline.json': json.dumps({'big.py': 11})})
        self.assertEqual(self.messages(repository, base=base), [])
        (repository.root / 'guards/size-baseline.json').unlink()
        self.assertEqual(self.messages(repository, base=base),
                         ['the baseline was deleted: keep it, empty ({}) once no file is over the limit'])

    def test_a_first_baseline_is_accepted_against_a_base_without_one(self):
        repository = self.repo({'big.py': lines(12)})
        (repository.root / 'guards/size-baseline.json').unlink()
        base = repository.commit()
        repository.write({'guards/size-baseline.json': json.dumps({'big.py': 12})})
        self.assertEqual(self.messages(repository, base=base), [])

    def test_an_unreadable_base_stops_the_guards_instead_of_counting_as_absent(self):
        repository = self.repo({'big.py': lines(12)}, {'big.py': 12})
        base = repository.commit()
        blob = repository.git('rev-parse', f'{base}:guards/size-baseline.json').stdout.decode().strip()
        os.remove(repository.root / '.git/objects' / blob[:2] / blob[2:])
        repository.write({'new.ts': lines(20), 'guards/size-baseline.json': json.dumps({'big.py': 12, 'new.ts': 20})})
        with self.assertRaises(GuardError):
            self.messages(repository, base=base)


if __name__ == '__main__':
    unittest.main()
