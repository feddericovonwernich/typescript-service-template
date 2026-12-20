import json
import re
import unittest
from pathlib import Path

CONFIG = Path(__file__).resolve().parent.parent / 'config.json'


def pattern(rule_id):
    for entry in json.loads(CONFIG.read_text(encoding='utf-8'))['patterns']:
        if entry['id'] == rule_id:
            return re.compile(entry['pattern'])
    raise AssertionError(f'{rule_id} is not declared in guards/config.json')


class ApkRevisionPinsTest(unittest.TestCase):
    """The configured no-exact-apk-revision-pins pattern, tested as declared."""

    def setUp(self):
        self.rule = pattern('no-exact-apk-revision-pins')

    def test_exact_revision_pins_are_refused_in_every_quoting(self):
        for line in ('    busybox=1.37.0-r31 \\',
                     '    busybox="1.37.0-r31" \\',
                     "    busybox='1.37.0-r31' \\",
                     "    'busybox=1.37.0-r31' \\",
                     '    libssl3==3.5.10-r0'):
            with self.subTest(line=line):
                self.assertIsNotNone(self.rule.search(line))

    def test_floors_and_unrelated_assignments_are_accepted(self):
        for line in ("    'busybox>=1.37.0-r31' 'libssl3>=3.5.10-r0' \\",
                     "    'busybox>1.37.0-r31' 'busybox~1.37.0'",
                     '      amd64) pnpm_arch=x64; pnpm_sha256=6e4c6b73b212e31e934eca04574bf59d693f8bd3482c3b74307a46f6f1e53a79 ;; \\',
                     ' && test "$(pnpm --version)" = "12.27.0"',
                     'FROM node:26.13.0-alpine3.23@sha256:44a3247313f9bc069a4ec25d01b66254ed7dc4d0408727d8720dc827f0753423 AS base',
                     '    busybox!=1.37.0-r31'):
            with self.subTest(line=line):
                self.assertIsNone(self.rule.search(line))


class RoutesOnlyInFeatureListTest(unittest.TestCase):
    """The configured routes-only-in-feature-list pattern, tested as declared."""

    def setUp(self):
        self.rule = pattern('routes-only-in-feature-list')

    def test_routes_added_to_the_app_are_refused(self):
        for line in ('    void app.register(adminRoutes);',
                     '    app.post<{ Body: { item: string } }>("/extra", handler);',
                     '    app?.register(adminRoutes);',
                     '    app!.get("/admin", handler);',
                     '    app.route({ method: "GET", url: "/admin", handler });',
                     '    this.app.delete("/orders/:id", handler);'):
            with self.subTest(line=line):
                self.assertIsNotNone(self.rule.search(line))

    def test_other_calls_are_accepted(self):
        for line in ('    app = createApp(readiness, useCases);',
                     '    await app.listen({ host: config.host, port: config.port });',
                     '    if (openedApp) tasks.push(() => openedApp.close());',
                     '    const token = tokensByApp.get(id);',
                     '    const value = webapp.get("key");',
                     '    const registered = app.registered;'):
            with self.subTest(line=line):
                self.assertIsNone(self.rule.search(line))


if __name__ == '__main__':
    unittest.main()
