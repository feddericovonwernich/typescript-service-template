import os
import unittest

from checks.support import Repository, breaches, symlink
from rules.skills import RULES

RULE = RULES[0]


def skill(name, description='Use when testing.'):
    return f'---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n'


class SkillsTest(unittest.TestCase):
    def repository(self, files):
        repository = Repository(files)
        self.addCleanup(repository.close)
        return repository

    def link(self, repository, harness, name, target=None):
        place = repository.root / harness
        place.mkdir(parents=True, exist_ok=True)
        symlink(place / name, target or os.path.relpath(repository.root / '.agent/skills' / name, place), self)

    def found(self, repository, harnesses=('.claude/skills',)):
        return [(path, message) for path, _, message in
                breaches(RULE, repository.context(skill_harnesses=tuple(harnesses)))]

    def test_complete_linked_skills_hold(self):
        repository = self.repository({'.agent/skills/review/SKILL.md': skill('review')})
        self.link(repository, '.claude/skills', 'review')
        self.link(repository, '.omp/skills', 'review')
        self.assertEqual(self.found(repository, ('.claude/skills', '.omp/skills')), [])

    def test_a_skill_needs_a_skill_md_with_its_name_and_a_description(self):
        repository = self.repository({'.agent/skills/a/notes.md': 'x', '.agent/skills/b/SKILL.md': '# b\n',
                                      '.agent/skills/c/SKILL.md': skill('other', description='')})
        self.assertEqual([message.split(':')[0] for _, message in self.found(repository, ())], [
            '.agent/skills/a has no SKILL.md', 'SKILL.md starts with front matter between --- lines, giving name',
            'front matter description', 'front matter name'])

    def test_each_harness_links_every_skill_and_nothing_else(self):
        repository = self.repository({'.agent/skills/review/SKILL.md': skill('review'),
                                      '.agent/skills/plan/SKILL.md': skill('plan'),
                                      '.claude/skills/copied/SKILL.md': skill('copied'), 'elsewhere/x/SKILL.md': 'x'})
        self.link(repository, '.claude/skills', 'review')
        self.link(repository, '.claude/skills', 'gone', '../../.agent/skills/gone')
        self.link(repository, '.claude/skills', 'outside', '../../elsewhere/x')
        self.link(repository, '.claude/skills', 'renamed', '../../.agent/skills/review')
        self.assertEqual([(path, message.split(':')[0]) for path, message in self.found(repository)], [
            ('.claude/skills/copied', '.claude/skills/copied is not a link'),
            ('.claude/skills/gone', '.claude/skills/gone is a stale, absolute or outside link'),
            ('.claude/skills/outside', '.claude/skills/outside is a stale, absolute or outside link'),
            ('.claude/skills/plan', 'plan is not linked for this harness (a link Git ignores does not count)'),
            ('.claude/skills/renamed', '.claude/skills/renamed is a stale, absolute or outside link')])

    def test_links_are_exact_relative_links_and_only_what_git_sees_counts(self):
        repository = self.repository({'.agent/skills/review/SKILL.md': skill('review'),
                                      '.agent/skills/plan/SKILL.md': skill('plan'), 'missing/x': 'x',
                                      '.gitignore': '.DS_Store\n.claude/skills/plan\n.agent/skills/local/\n',
                                      '.claude/skills/.DS_Store': 'x', '.agent/skills/local/notes.md': 'x'})
        self.link(repository, '.claude/skills', 'review', str(repository.root / '.agent/skills/review'))
        self.link(repository, '.claude/skills', 'plan')
        self.assertEqual([(path, message.split(':')[0]) for path, message in self.found(repository)], [
            ('.claude/skills/plan', 'plan is not linked for this harness (a link Git ignores does not count)'),
            ('.claude/skills/review', '.claude/skills/review is a stale, absolute or outside link')])
        detour = self.repository({'.agent/skills/review/SKILL.md': skill('review'), 'missing/x': 'x'})
        self.link(detour, '.claude/skills', 'review', '../../missing/../.agent/skills/review')
        self.assertEqual(len(self.found(detour)), 1)

    def test_a_harness_folder_may_be_one_link_to_the_skills_folder(self):
        repository = self.repository({'.agent/skills/review/SKILL.md': skill('review')})
        (repository.root / '.claude').mkdir()
        symlink(repository.root / '.claude/skills', '../.agent/skills', self)
        self.assertEqual(self.found(repository), [])
        (repository.root / '.omp').mkdir()
        symlink(repository.root / '.omp/skills', str(repository.root / '.agent/skills'), self)
        self.assertEqual([path for path, _ in self.found(repository, ('.omp/skills',))], ['.omp/skills'])

    def test_the_skills_folder_and_its_skills_are_real_folders(self):
        outside = self.repository({'elsewhere/demo/SKILL.md': '# no front matter\n', 'real/skills/ok/SKILL.md': skill('ok')})
        (outside.root / '.claude').mkdir()
        symlink(outside.root / '.claude/skills', '../.agent/skills', self)
        (outside.root / '.agent/skills').mkdir(parents=True)
        symlink(outside.root / '.agent/skills/demo', '../../elsewhere/demo', self)
        self.assertEqual([(path, message.split(':')[0]) for path, message in self.found(outside)],
                         [('.agent/skills/demo', '.agent/skills/demo is a link')])
        (outside.root / '.agent/skills/demo').unlink()
        tracked = self.repository({'.agent/skills/demo/SKILL.md': skill('demo'), 'elsewhere/demo/SKILL.md': skill('demo')})
        tracked.commit()
        (tracked.root / '.agent/skills/demo/SKILL.md').unlink()
        (tracked.root / '.agent/skills/demo').rmdir()
        symlink(tracked.root / '.agent/skills/demo', '../../elsewhere/demo', self)
        self.assertEqual([path for path, _ in self.found(tracked, ())], ['.agent/skills/demo'])
        (outside.root / '.agent/skills').rmdir()
        symlink(outside.root / '.agent/skills', '../real/skills', self)
        self.assertEqual([path for path, _ in self.found(outside)], ['.agent/skills'])

    def test_quoted_scalars_keep_their_escaped_quotes(self):
        from rules.skills import scalar
        self.assertEqual([scalar("'it''s cold'"), scalar('"say \\"demo\\" here"  # note'), scalar('plain  # note')],
                         ["it's cold", 'say "demo" here', 'plain'])

    def test_front_matter_is_read_as_a_yaml_subset(self):
        holds = ['name: demo  # the folder\ndescription: >\n  Use when\n  testing.',
                 "\ufeffname: 'demo'\ndescription: \"Use it.\"", 'name: demo\ndescription:\n  Use when testing.',
                 "name: demo\ndescription: 'Use it when it''s cold.'", 'name: demo\ndescription: "Use \\"demo\\" here"']
        refused = ['name: demo\ndescription: "unterminated', 'name: demo\ndescription: []', 'name: demo\ndescription: {}',
                   'name: demo\ndescription: "a" b', 'name: demo\ndescription:\n  - a list',
                   'name: demo\ndescription:\n  text: a mapping', 'name: demo\ndescription: # omitted', 'name: demo\ndescription: null', 'name: demo\ndescription: " "',
                   'name: demo\ndescription: |\n', 'name: demo\ndescription: >\nother: x']
        for body in holds + refused:
            with self.subTest(body=body):
                repository = self.repository({'.agent/skills/demo/SKILL.md': ('\ufeff' if body[0] == '\ufeff' else '')
                                              + '---\n' + body.lstrip('\ufeff') + '\n---\n# demo\n'})
                self.assertEqual(len(self.found(repository, ())), int(body in refused))

    def test_the_missing_link_message_gives_the_command(self):
        repository = self.repository({'.agent/skills/review/SKILL.md': skill('review')})
        self.assertEqual(self.found(repository)[0][1],
                         'review is not linked for this harness (a link Git ignores does not count): '
                         'mkdir -p .claude/skills && ln -s ../../.agent/skills/review .claude/skills/review')

    def test_no_skills_folder_and_no_harnesses_hold(self):
        self.assertEqual(self.found(self.repository({'README.md': 'x'}), ()), [])


if __name__ == '__main__':
    unittest.main()
