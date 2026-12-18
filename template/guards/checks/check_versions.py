import json
import unittest

from checks.support import Repository, breaches
from rules.versions import RULES

RULE = RULES[0]
PACKAGE = {'packageManager': 'pnpm@12.27.0', 'engines': {'node': '>=26.13.0 <27', 'pnpm': '12.27.0'}}
DOCKERFILE = ('FROM node:26.13.0-alpine3.23@sha256:abc AS base\n'
              'RUN wget https://github.com/pnpm/pnpm/releases/download/v12.27.0/pnpm.tar.gz \\\n'
              ' && test "$(pnpm --version)" = "12.27.0"\n'
              'FROM base AS build\n'
              'FROM node:26.13.0-alpine3.23@sha256:abc\n')
README = 'Use Node.js 26.13.0 and pnpm 12.27.0.\n'


class RuntimeVersionsTest(unittest.TestCase):
    def repo(self, **overrides):
        files = {'.nvmrc': '26.13.0\n', 'package.json': json.dumps(PACKAGE), 'Dockerfile': DOCKERFILE,
                 'README.md': README}
        files.update(overrides)
        repository = Repository(files)
        self.addCleanup(repository.close)
        return breaches(RULE, repository.context())

    def test_agreeing_versions_are_accepted(self):
        self.assertEqual(self.repo(), [])

    def test_a_stale_docker_image_or_readme_is_refused_at_its_line(self):
        found = self.repo(Dockerfile=DOCKERFILE.replace('FROM node:26.13.0-alpine3.23@sha256:abc\n',
                                                        'FROM node:26.12.0-alpine3.23@sha256:abc\n'),
                          **{'README.md': 'Use Node.js 26.13.0 and pnpm 12.26.0.\n'})
        self.assertEqual([(path, line) for path, line, _ in found], [('Dockerfile', 5), ('README.md', 1)])

    def test_engines_must_follow_the_owners(self):
        package = dict(PACKAGE, engines={'node': '>=24', 'pnpm': '12.27.0'})
        found = self.repo(**{'package.json': json.dumps(package)})
        self.assertEqual(len(found), 1)
        self.assertIn('engines.node', found[0][2])

    def test_a_pnpm_download_of_another_version_is_refused(self):
        found = self.repo(Dockerfile=DOCKERFILE.replace('download/v12.27.0', 'download/v12.28.0'))
        self.assertEqual([(path, line) for path, line, _ in found], [('Dockerfile', 2)])

    def test_flagged_registry_and_moving_node_images_are_checked(self):
        for line in ('FROM --platform=$BUILDPLATFORM node:26.12.0-alpine AS x', 'FROM docker.io/library/node:26.12.0',
                     'FROM node:latest', 'FROM node'):
            found = self.repo(Dockerfile=DOCKERFILE + line + '\n')
            self.assertEqual([(path, number) for path, number, _ in found], [('Dockerfile', 6)], line)

    def test_pinned_variant_tags_are_accepted_and_build_arguments_named(self):
        self.assertEqual(self.repo(Dockerfile=DOCKERFILE.replace('26.13.0-alpine3.23', '26.13.0-bookworm-slim')), [])
        found = self.repo(Dockerfile=DOCKERFILE + 'FROM node:${NODE}-alpine\n')
        self.assertIn('build arguments', found[0][2])

    def test_the_pnpm_download_and_check_are_each_required(self):
        found = self.repo(Dockerfile=DOCKERFILE.replace('https://github.com/pnpm/pnpm/releases/download/v12.27.0/pnpm.tar.gz', 'x'))
        self.assertEqual(len(found), 1)
        self.assertIn('download', found[0][2])

    def test_a_commented_out_pnpm_check_does_not_count(self):
        found = self.repo(Dockerfile=DOCKERFILE.replace(' && test "$(pnpm', '\n# && test "$(pnpm'))
        self.assertTrue(any('--version check' in message for _, _, message in found))

    def test_files_that_stop_naming_the_versions_are_refused(self):
        self.assertTrue(self.repo(**{'README.md': 'Use the pinned versions.\n'}))
        self.assertTrue(self.repo(Dockerfile='FROM debian\n'))

    def test_engines_compare_whole_versions(self):
        package = dict(PACKAGE, engines={'node': '>=26.13.01', 'pnpm': '12.27.0'})
        self.assertIn('engines.node', self.repo(**{'package.json': json.dumps(package)})[0][2])

    def test_missing_owners_are_refused(self):
        self.assertIn('.nvmrc', self.repo(**{'.nvmrc': ''})[0][2])
        self.assertIn('packageManager', self.repo(**{'package.json': '{}'})[0][2])


if __name__ == '__main__':
    unittest.main()
