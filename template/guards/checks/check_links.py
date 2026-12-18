import unittest

from checks.support import Repository, breaches, symlink
from rules.links import RULES, slug

RULE = RULES[0]
TARGETS = {
    'docs/guide.md': ('# Guide\n\n## Set up the `CLI` *fast*\n\nText\n\nOther title\n-----------\n\n'
                      '## Set up the `CLI` *fast*\n\n## A\n\n## A-1\n\n## A\n\n## The `__init__` module\n\n'
                      '<a id="custom-anchor"></a>\n\nUse `<a id="not-an-anchor">` in code.\n'),
    'docs/space name.md': '# Space\n',
    'docs/p(a).md': '# Parens\n',
    'docs/guide(v2).md': '# Two\n',
    'src/main.go': 'package main\n',
    '.gitignore': 'local.md\n',
}


class LinksTest(unittest.TestCase):
    def repo(self, readme):
        repository = Repository(dict(TARGETS, **{'README.md': readme}))
        self.addCleanup(repository.close)
        return repository

    def found(self, readme, repository=None):
        repository = repository or self.repo(readme)
        return [(line, message) for _, line, message in breaches(RULE, repository.context())]

    def test_valid_links_are_accepted(self):
        readme = '\n'.join((
            '[a](docs/guide.md) [b](docs/space%20name.md) [c](<docs/space name.md>) [d](docs/p(a).md)',
            '[e](docs/guide.md?raw=1) [f](HTTPS://example.com/x) [g](mailto:x@y.z) [h](//cdn.example/x)',
            '[i](docs/guide.md#set-up-the-cli-fast) [j](docs/guide.md#set-up-the-cli-fast-1) [k](docs/guide.md#other-title)',
            '[l](docs/guide.md#custom-anchor) [m](src/main.go#L1) [n](/docs/guide.md "Title") ![o](docs/)',
            '[p](#top) and `[q](missing.md)` and ``[r](`missing.md`)``',
            r'[esc](docs/guide\(v2\).md) [plain](docs/guide(v2).md)',
            '[s](docs/guide.md#a) [t](docs/guide.md#a-1) [u](docs/guide.md#a-2) [v](docs/guide.md#the-__init__-module)',
            r'An escaped \[w](gone.md), a bare ](word) and a [x] [y][ref] reference use.',
            '', '# Top', '', '[def]: docs/guide.md#guide',
        ))
        self.assertEqual(self.found(readme), [])

    def test_code_and_comments_are_skipped(self):
        readme = '\n'.join((
            '````md', '```', '[x](missing-1.md)', '```', '````', '',
            '    [y](missing-2.md)', '',
            '~~~', '[z](missing-3.md)', '~~~', '',
            '> ```', '> [q](missing-4.md)', '> ```', '',
            'Inline `code that [spans](missing-5.md)', 'two lines` ends here.', '',
            '<!-- [old](missing-6.md) -->', '<!--', '[older](missing-7.md)', '-->', '',
            'Text <!-- [inline](missing-11.md)', 'still a comment --> ends.',
        ))
        self.assertEqual(self.found(readme), [])

    def test_a_stray_opener_hides_nothing_and_an_unclosed_comment_is_reported(self):
        missing = 'link to missing-9.md, which does not exist: fix or remove it'
        prose_opener = '\n'.join(('Type <!-- to start a comment in HTML.', '', '[gone](missing-9.md)'))
        self.assertEqual(self.found(prose_opener), [(3, missing)])
        in_list_code = '\n'.join(('- item', '', '      <!-- indented code in a list item', '', '[gone](missing-9.md)'))
        self.assertEqual(self.found(in_list_code), [(5, missing)])
        list_text = '\n'.join(('- item', '', '    continued [gone](missing-9.md)'))
        self.assertEqual(self.found(list_text), [(3, missing)])
        unclosed = '\n'.join(('Intro.', '', '<!-- draft', '', '[hidden](missing-9.md)'))
        self.assertEqual(self.found(unclosed),
                         [(3, 'HTML comment never closed: nothing after it is checked; close it with -->')])
        closed = '\n'.join(('<!-- draft', '', '[hidden](missing-9.md)', '-->', '[gone](missing-9.md)'))
        self.assertEqual(self.found(closed), [(5, missing)])

    def test_empty_comments_and_quoted_comment_blocks_close(self):
        missing = 'link to missing-12.md, which does not exist: fix or remove it'
        self.assertEqual(self.found('<!-->\n\n[gone](missing-12.md)'), [(3, missing)])
        self.assertEqual(self.found('<!--->\n\n[gone](missing-12.md)'), [(3, missing)])
        self.assertEqual(self.found('> <!-- quoted\n> [hidden](gone.md)\n\n[gone](missing-12.md)'), [(4, missing)])

    def test_list_items_are_measured_from_their_content(self):
        missing = 'link to {}, which does not exist: fix or remove it'
        cases = {
            '-   item\n\n      [gone](m-a.md)\n\n        [code](gone.md)': [(3, missing.format('m-a.md'))],
            '10.  item\n\n      [gone](m-b.md)\n\n          [code](gone.md)': [(3, missing.format('m-b.md'))],
            '- <!-- draft\n\n  [hidden](gone.md)\n  -->\n\n[gone](m-c.md)': [(6, missing.format('m-c.md'))],
            '1. item\n\n   ```\n   [code](gone.md)\n   ```\n\n   [gone](m-d.md)': [(7, missing.format('m-d.md'))],
            '- item\nlazy [gone](m-e.md)\n\n    [gone](m-f.md)': [(2, missing.format('m-e.md')), (4, missing.format('m-f.md'))],
            '- ```md\n  [example](gone.md)\n- [live](m-g.md)\n\n[end](m-h.md)': [(3, missing.format('m-g.md')),
                                                                       (5, missing.format('m-h.md'))],
            '- <!-- comment\n- [sib](m-i.md)\n\n<!-- separate -->\n[after](m-j.md)': [(2, missing.format('m-i.md')),
                                                                                 (5, missing.format('m-j.md'))],
            '- item\n---\n\n    [example](gone.md)': [],
            '- - -\n\n    [code](gone.md)\n\n[real](m-k.md)': [(5, missing.format('m-k.md'))],
            '2026. was a year [x](m-l.md)\n\n     [code](gone.md)': [(1, missing.format('m-l.md'))],
            '> ```\n> [code](gone.md)\n\n[out](m-m.md)': [(4, missing.format('m-m.md'))],
            '* a\n* * *\n    [code](gone.md)': [],
            '10. parent\n    - child\n\n    [live](m-n.md)': [(4, missing.format('m-n.md'))],
            '- a\n  - b\n    - c\n\n    [live](m-o.md)\n\n        [code](gone.md)': [(5, missing.format('m-o.md'))],
            '- ```md\n  > [example](gone.md)\n  ```\n\n  [live](m-p.md)': [(5, missing.format('m-p.md'))],
            '- <!-- x\n  > [example](gone.md)\n  -->\n\n  [live](m-q.md)\n- [sib](m-r.md)': [
                (5, missing.format('m-q.md')), (6, missing.format('m-r.md'))],
            '- first\n  > note\n\n    [live](m-s.md)': [(4, missing.format('m-s.md'))],
            '> - a\n>   - b\n>\n>   [in](m-t.md)\n\n    [code](gone.md)': [(4, missing.format('m-t.md'))],
            '10. first\n    ## `Title\n    [live](m-u.md) and `code`.': [(3, missing.format('m-u.md'))],
            '- a\n# H\n    [code](gone.md)': [],
            '10. parent\n    - child\n    ```md\n\n    [sample](gone.md)\n    ```\n\n    [live](m-v.md)': [
                (8, missing.format('m-v.md'))],
            '- first\n\n> note\n\n    [example](gone.md)': [],
            '- first\n\n  > note\n\n    [live](m-w.md)': [(5, missing.format('m-w.md'))],
        }
        for readme, expected in cases.items():
            with self.subTest(readme=readme):
                self.assertEqual(self.found(readme), expected)

    def test_backticks_in_comment_blocks_pair_with_nothing(self):
        missing = 'link to {}, which does not exist: fix or remove it'
        after = '\n'.join(('<!-- A single ` is a backtick. -->', '[missing](gone.md) and `code`.', '',
                            '[another](also-gone.md)'))
        self.assertEqual(self.found(after), [(2, missing.format('gone.md')), (4, missing.format('also-gone.md'))])
        inside = '\n'.join(('A stray ` in prose.', '<!-- a ` and', '[hidden](gone.md)', '-->', '[shown](also-gone.md)'))
        self.assertEqual(self.found(inside), [(5, missing.format('also-gone.md'))])

    def test_a_comment_opener_in_code_hides_nothing(self):
        readme = '\n'.join(('Opener `<!--`.', '', 'A span `foo', 'text <!-- bar` ends.', '', '    <!-- indented code', '',
                             '# A `stray heading', 'Then [gone](missing-8.md) and `a span`.', '', '## Later'))
        self.assertEqual(self.found(readme), [(9, 'link to missing-8.md, which does not exist: fix or remove it')])
        self.assertEqual(self.found('[ok](#later)\n\n' + readme),  # the heading after them still counts
                         [(11, 'link to missing-8.md, which does not exist: fix or remove it')])

    def test_broken_links_are_refused(self):
        readme = '\n'.join((
            '[a](gone.md "Title")',
            '[b](docs/guide.md#no-such-section)',
            '[c](#nowhere)',
            '[d]: docs/missing.md',
            '- item',
            '',
            '    - nested [e](also-gone.md)',
            '````',
            '```',
            '````',
            '[f](after-fence.md)',
            '[g](../outside.md)',
            '[h](docs/guide.md#not-an-anchor) [i](local.md)',
        ))
        repository = self.repo(readme)
        repository.write({'local.md': '# Local only\n'})
        self.assertEqual(self.found(readme, repository), [
            (1, 'link to gone.md, which does not exist: fix or remove it'),
            (2, 'link to section #no-such-section, which docs/guide.md does not have: fix the anchor'),
            (3, 'link to section #nowhere, which this file does not have: fix the anchor'),
            (4, 'link to docs/missing.md, which does not exist: fix or remove it'),
            (7, 'link to also-gone.md, which does not exist: fix or remove it'),
            (11, 'link to after-fence.md, which does not exist: fix or remove it'),
            (12, 'link to ../outside.md leaves the repository: link to a URL instead'),
            (13, 'link to local.md, which the repository does not hold (ignored, or outside it): fix or remove it'),
            (13, 'link to section #not-an-anchor, which docs/guide.md does not have: fix the anchor'),
        ])

    def test_a_comment_opener_in_code_and_a_stray_backtick_in_a_list_hide_nothing(self):
        readme = '\n'.join((
            'Comment with the opener `<!--`.', '[gone](missing-1.md) and [t](doc.md#target)',
            '- one ` stray', '- [gone](missing-2.md) and `code`',
        ))
        repository = self.repo(readme)
        repository.write({'doc.md': 'Use `<!--` to open.\n\n## Target\n'})
        self.assertEqual(self.found(readme, repository), [
            (2, 'link to missing-1.md, which does not exist: fix or remove it'),
            (4, 'link to missing-2.md, which does not exist: fix or remove it')])

    def test_links_into_excluded_folders_are_accepted(self):
        repository = self.repo('[lib](vendor/lib/LICENSE)\n')
        repository.write({'vendor/lib/LICENSE': 'MIT\n'})
        self.assertEqual([m for _, _, m in breaches(RULE, repository.context(exclude=('vendor/',)))], [])

    def test_a_symlink_leading_outside_is_not_followed(self):
        outside = Repository({'ext.md': '# Secret\n'})
        self.addCleanup(outside.close)
        repository = self.repo('[x](ext.md#secret)\n[y](inside.md#guide)\n')
        symlink(repository.root / 'ext.md', outside.root / 'ext.md', self)
        symlink(repository.root / 'inside.md', 'docs/guide.md', self)
        self.assertEqual(self.found('', repository), [
            (1, 'link to ext.md, which the repository does not hold (ignored, or outside it): fix or remove it')])

    def test_slugs_follow_github(self):
        self.assertEqual(slug('Set up the `CLI` *fast*'), 'set-up-the-cli-fast')
        self.assertEqual(slug('The `__init__` module'), 'the-__init__-module')
        self.assertEqual(slug('Use [the guide](x.md), _quickly_!'), 'use-the-guide-quickly')


if __name__ == '__main__':
    unittest.main()
