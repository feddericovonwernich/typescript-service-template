# ADR-018: The lint and compiler configuration only loosens on record

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#49](https://github.com/fvw-development-center/typescript-service-template/issues/49)

## Context

ADR-014 to ADR-017 made ESLint and `tsc` much stricter. `guard-config` refuses loosening `guards/config.json` without a recorded reason, but nothing protected `eslint.config.mjs`, `tsconfig.json` or `tsconfig.test.json`. An agent could make a failure go away with an `eslint-disable` comment, by switching a rule or flag off, or by ignoring a file, and nothing would object.

## Options

1. **Compare the configuration files as text.** This is simple, but it cannot tell a tightening from a loosening, and it misses a preset or glob change whose effect is elsewhere.
2. **Compare what the configuration resolves to.** ESLint's `calculateConfigForFile` and `isPathIgnored` give the effective rules for every lintable file. TypeScript's own parser gives each tsconfig's effective options, `extends` included. Both the base and the current tree are resolved this way.
3. **Protect the files with CODEOWNERS.** This needs a human reviewer on every change and gives no reason on record.

## Decision

**Option 2, as the guard rule `toolchain-config-not-loosened`.** With a base, which is how CI runs it, the rule extracts the base revision's whole tree to a temporary folder, linked to the installed packages. It resolves that tree and the current one the same way:
- ESLint's own lookup for every lintable file, nested config files included;
- TypeScript's parser for both tsconfig files, `extends` included.

Local `extends` targets and modules the ESLint configuration imports therefore resolve on both sides.

**What needs a record:**
- **files no longer linted:** a file ESLint no longer lints, a new global ignore pattern (even one no file matches yet), or a new ESLint configuration file besides the root one;
- **rules:** a rule turned off, downgraded or dropped, or its options changed. Options are compared as data, so any change counts;
- **other ESLint settings:** changed language options (parser, `project`), `settings` or processor, or a plugin removed;
- **comment reporting:** weaker reporting of unused disable directives or unused inline configs, or inline configuration newly allowed;
- **compiler options:** a strictness flag turned off, and **any other compiler option changed**, such as `noCheck`, `paths`, `types` or `outDir`. Compiler options rarely change in a service, and the rule cannot know which way an unknown option points;
- **coverage:** a tsconfig whose resolved `include` or `files` lose an entry, or whose `exclude` gains one. Rewriting an entry counts as dropping it;
- **a base that cannot be resolved,** for example after a plugin is removed. Recording it lets the service move on.

Each needs a new `Changed:` line in the rule's history entry, as `guard-config` does. A tightening needs nothing: a new rule, a stricter flag, a new plugin or a wider include.

**Disable comments are linted, not guarded:**
- `linterOptions` sets `reportUnusedDisableDirectives` and `reportUnusedInlineConfigs` to `"error"`.
- `@eslint-community/eslint-plugin-eslint-comments` (MIT, pinned at 4.8.1, supports ESLint 10) adds:
  - its recommended rules: name the disabled rules, close every block disable, no duplicates, no unused enables;
  - `require-description`: every directive says why after `--`;
  - `no-use`, allowing only the disable and enable directives: rules are configured in `eslint.config.mjs`, where the guard sees them, never in a `/* eslint rule: off */` comment.

## Consequences

- Loosening ESLint or the compiler is visible in review and recorded, with the same mechanism the guards already use for their own configuration.
- The rule needs the installed packages. CI's `guards` job installs them before it runs. Without them the rule refuses rather than passes.
- **Not caught, and listed in the history entry:**
  - a `files` block narrowed so that it misses only files that do not exist yet;
  - loosening outside ESLint and the two tsconfig files;
  - a preset or plugin changing in a package update, because the base is resolved with the current packages;
  - what a plugin or processor does, as opposed to its name.
