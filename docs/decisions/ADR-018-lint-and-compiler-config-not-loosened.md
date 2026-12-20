# ADR-018: The lint and compiler configuration only loosens on record

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#49](https://github.com/feddericovonwernich/typescript-service-template/issues/49)

## Context

ADR-014 to ADR-017 made ESLint and `tsc` much stricter. `guard-config` refuses loosening `guards/config.json` without a recorded reason, but nothing protected `eslint.config.mjs`, `tsconfig.json` or `tsconfig.test.json`. An agent could make a failure go away with an `eslint-disable` comment, by switching a rule or flag off, or by ignoring a file, and nothing would object.

## Options

1. **Compare the configuration files as text.** This is simple, but it cannot tell a tightening from a loosening, and it misses a preset or glob change whose effect is elsewhere.
2. **Compare what the configuration resolves to.** ESLint's `calculateConfigForFile` and `isPathIgnored` give the effective rules for every lintable file. TypeScript's own parser gives each tsconfig's effective options, `extends` included. Both the base and the current tree are resolved this way.
3. **Protect the files with CODEOWNERS.** This needs a human reviewer on every change and gives no reason on record.

## Decision

**Option 2, as the guard rule `toolchain-config-not-loosened`.** With a base, which is how CI runs it, the rule copies the base's three files to a temporary folder linked to the installed packages and resolves them. It resolves the current files the same way.

**What counts as loosening:**
- a file ESLint no longer lints;
- a rule turned off, downgraded or dropped for a file;
- a rule's options changed. Options are compared as data, so any change counts, since the rule cannot know which way an option points;
- weaker reporting of unused disable directives, or inline configuration newly allowed;
- a strictness flag turned off. Flags in the `strict` family follow `strict` unless set;
- a tsconfig that covers less: an `include` or `files` entry dropped, an `exclude` entry added, or the file gone.

Each loosening needs a new `Changed:` line in the rule's history entry, as `guard-config` does. Tightening needs nothing.

**Disable comments are linted, not guarded:**
- `linterOptions.reportUnusedDisableDirectives: "error"` makes a disable comment that suppresses nothing an error.
- `@eslint-community/eslint-plugin-eslint-comments` (MIT, pinned at 4.8.1, supports ESLint 10) adds its recommended rules: name the disabled rules, close every block disable, no duplicates, no unused enables. It also adds `require-description`: every directive says why after `--`.

## Consequences

- Loosening ESLint or the compiler is visible in review and recorded, with the same mechanism the guards already use for their own configuration.
- The rule needs the installed packages. CI's `guards` job installs them before it runs. Without them the rule refuses rather than passes.
- **Not caught:** loosening outside these three files, such as a script that skips ESLint, and a preset changing in a package update. The history entry says so.
