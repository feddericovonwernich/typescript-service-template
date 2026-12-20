# Guard history

Every guard rule in this repository: what it prevents, why it exists, and how to comply. When a guard refuses your change, read its entry under [Active](#active). `python3 guards/run.py` runs the rules (`--guards` runs only them); CI runs them on every pull request, compared with the PR's base. Rules run by another tool (a test-runner hook, a separate CI job) are recorded here too, and named in `enforced_elsewhere` in `guards/config.json`.

## Reading an entry

Every entry has these five fields:

- **Scope:** what the rule reads: `code`, `tests`, `docs`, `repo` (repository structure and configuration) or `runtime`. It must match the scope the rule is registered with.
- **Added:** the change that introduced the rule, and the date. A change is named by its PR (`#12`), merge request (`!12`), commit, or tracker id (`OPS-12`). `local-<name>` names a change made before it had a PR, or without hosting: `local-repo-hardening` is the change that adopted the guards.
- **Prevents:** the mistake the rule refuses.
- **Incident:** what happened that made the rule worth having, or "preventive" and why.
- **Comply:** what to do when it refuses your change.

Some entries add lines such as **Not caught** (related mistakes the rule cannot see; review for those), and a **Changed** line for each time the rule's configuration was loosened or changed.

## Changing this history

The `guard-history` and `guard-config` rules enforce these.

- **Every rule has one complete entry,** with the five fields filled in and its registered scope. An Active entry without a rule is refused too.
- **Entries are never deleted.** To drop a rule, move its entry to Retired with a `Retired:` field giving the change, the date and the reason, in its own reviewed change.
- **`Changed:` lines are never edited or deleted;** add a new one. With `--base`, as CI runs it, a deleted entry or an edited `Changed:` line is refused, so it can pass locally and fail in CI.
- **Loosening a rule's configuration** (a higher limit, a new exclusion, a moved file, a changed `test_command`) needs a new `- **Changed:** <change>, <date>, <why>` line on that entry in the same change, or retiring the rule. `guard-config` refuses it otherwise. A moved baseline or history is still compared with its old path, so a move never resets a ratchet.
- **Each pattern** in `patterns` in `guards/config.json` is a rule of its own, with its own entry and the scope the pattern declares. Removing a pattern moves its entry to Retired in the same change.
- **`guard-history` is always kept.** A kit rule you do not use is retired with its reason, not given an invented incident: remove it from `guards/rules/__init__.py`, delete its module and its check in `guards/checks/`, and move its entry to Retired, in one change. To use it later, restore them and move the entry back.

## Active

### file-size
- **Scope:** code
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** source files that grow past the point an agent can read and change them whole.
- **Incident:** preventive: shipped with the template so generated services cannot grow files past what an agent reads whole. At adoption the largest product file was a 402-line test (baselined) and the next 226 lines, so 400 holds today's code without loosening for it.
- **Comply:** split the file into modules that each own one concept, named for what they hold (not part1 or utils). Files already over the limit are listed in `guards/size-baseline.json`, which may only shrink; CI compares it with the PR base.

### relative-links-resolve
- **Scope:** docs
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** documentation that sends agents to files or sections that moved or never existed.
- **Incident:** status documents were the most-changed files in the template repository (10 of its first 16 commits), and guidance referred to folders (`docs/decisions/`) that did not exist; links in the shipped docs must keep pointing at real files.
- **Comply:** fix the link or its anchor, or remove the link if the target is gone. Links to other sites use a full URL; links never point at ignored or outside files.

### layout
- **Scope:** repo
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** files dropped wherever was convenient, until nobody (agent or person) can tell where a thing belongs.
- **Incident:** the architecture rules (`architecture-boundaries`) match paths: `src/domain/`, `src/application/`, `src/adapters/inbound|outbound/`. Code placed anywhere else in `src/` escapes them silently, so the layout fixes where each layer lives.
- **Comply:** put the file where `layout` in `guards/config.json` allows it. A new kind of thing gets its place in the layout, with a Changed line here, in the same change.
- **Changed:** local-mutation-unit-tests, 2026-12-19, `test/` now allows a `unit/` folder (holding only test files) for the fast tests that mutation testing runs, so container tests never run once per mutant (#14, ADR-009).
- **Changed:** local-fake-contract-parity, 2026-12-19, `test/` now allows a `contracts/` folder (holding only modules) for what the fakes assume about PostgreSQL and RabbitMQ, which container tests check against the real services (`fake-contracts-verified`, ADR-010).
- **Changed:** local-contract-mutation, 2026-12-19, the root now allows `stryker.contracts.config.mjs`, the mutation-testing configuration for `test/contracts/` that the `contract-mutation` job runs against the container tests (#33, ADR-011).
- **Changed:** #51, 2026-12-20, the root now allows `tsconfig.test.json`, which type-checks the tests with the service code; `tsconfig.json` stays the build configuration the central gate uses (#45, ADR-014).

### agent-skills-discoverable
- **Scope:** repo
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** skills that one harness sees and another does not, skills without a name or description, and stale links.
- **Incident:** preventive: the template ships the deterministic-guards skill for every generated service, linked into `.claude/skills`; a copy or an absolute link would break in generated checkouts.
- **Comply:** put each skill in its own folder in the skills folder (default `.agent/skills/`), with a SKILL.md (a real file, not a link) whose front matter gives `name:` (the folder name) and `description:` (plain, quoted or block `|`/`>` text).
- **Linking:** link each skill into every harness folder in `skill_harnesses` with a relative link, e.g. `ln -s ../../.agent/skills/<name> .claude/skills/<name>`, or make the harness folder one relative link to the skills folder.

### generated-files-current
- **Scope:** code
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** generated files edited by hand, or left behind when their source changed.
- **Incident:** preventive: no generated file is committed at adoption; shipped so a generated service that commits one (an OpenAPI snapshot, a client) registers it in `generated` instead of letting it go stale.
- **Comply:** change the source, rerun the command `generated` in `guards/config.json` gives for the file, redirecting what it prints into the file, and commit both. Never edit a generated file by hand.

### guard-history
- **Scope:** repo
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** rules nobody can explain, and history that silently loses entries.
- **Incident:** preventive: adopted with the kit so every rule carries its reason.
- **Comply:** give each rule an entry with every field filled in and its registered scope; to drop a rule, move its entry to Retired with the change, date and reason.

### guard-config
- **Scope:** repo
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** emptying a ratchet or a rule through its configuration instead of fixing the code.
- **Incident:** preventive: adopted with the kit so the size baseline, layout and test command cannot be loosened silently.
- **Comply:** keep `guards/config.json` at least as strict as the base, and record any change to `test_command`. When loosening is right, add `- **Changed:** <change>, <date>, <what and why>` to the affected rule's entry in the same change.

### architecture-boundaries
- **Scope:** code
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** domain or application code depending on adapters, entry points or infrastructure libraries (fastify, pg, amqplib, OpenTelemetry and their relatives), directly, through type-only imports, or through a chain of local modules; inbound adapters calling outbound adapters; circular dependencies; source files the analysis skipped; and silent edits to the rules in `.dependency-cruiser.cjs`.
- **Incident:** the hexagonal/DDD rules ran only inside the central quality gate in service-workflows, so an agent working locally could not see a layering breach until CI or the network-dependent pre-commit hook. Adopted locally so the guard command refuses it offline.
- **Review:** independent review then showed the central defaults miss type-only imports and infrastructure reached through local modules such as `src/telemetry.ts`. So the local rule also analyzes type-only imports and follows local chains. The central gate stays the authority in CI (see the template repository's decision record on this copy).
- **Comply:** depend inward only: domain code on nothing outside `src/domain/`, application code on the domain and its own ports, adapters on application ports. Put infrastructure behind a port in `src/application/` and implement it in `src/adapters/`.
- **Rules file:** `.dependency-cruiser.cjs` is a byte copy of the central rules. Change the central rules first, then copy them here with a `Changed:` line in this entry; never loosen the copy alone.
- **Changed:** local-sync-central-architecture, 2026-12-18, copied the central rules after service-workflows#26 (they now set `tsPreCompilationDeps`, a tightening), and decided cycles on runtime edges as the central gate now does: the analyzer reports only some cycles, so a runtime cycle hidden behind shorter cycles with type-only edges was accepted.

### runtime-versions-agree
- **Scope:** repo
- **Added:** local-repo-hardening, 2026-12-18
- **Prevents:** the Node.js or pnpm version in `engines`, the Dockerfile or README.md differing from the pinned one.
- **Incident:** the template wrote its Node.js and pnpm versions in seven places (`.nvmrc`, `engines`, `packageManager`, two Dockerfile base images, the Dockerfile's pnpm download and check, README.md) with nothing checking that they agreed.
- **Comply:** change `.nvmrc` (Node.js) or `packageManager` in `package.json` (pnpm), then every other place this rule names, in the same change.

### no-exact-apk-revision-pins
- **Scope:** code
- **Added:** local-alpine-floor-pins, 2026-12-18
- **Prevents:** exact Alpine package revision pins (`busybox=1.37.0-r31`) in the Dockerfile.
- **Incident:** the runtime stage pinned `busybox=1.37.0-r31` and related packages. When Alpine 3.23 shipped `-r34` and dropped `-r31`, `apk` failed with "unable to select packages", and every image build and publication from `main` failed (typescript-service-template#12).
- **Comply:** state a security floor (`'busybox>=1.37.0-r31'`, quoted for the shell) so newer patch revisions are accepted; the image's base digest and the HIGH/CRITICAL Trivy gate keep it reproducible enough and safe. Raise the floor when a fix matters.
- **Not caught:** a pin without a revision (`busybox=1.37.0`), a ceiling (`busybox<=1.37.0-r31`) and a pin through a variable; avoid them too.

### no-containers-in-unit-tests
- **Scope:** tests
- **Added:** local-mutation-unit-tests, 2026-12-19
- **Prevents:** a test in `test/unit/` that starts PostgreSQL or RabbitMQ through Testcontainers.
- **Incident:** the first full mutation run on this template ran every mutant against the container tests: 36 minutes on 23 parallel test runners, and the CI run was cancelled after nearly three hours (#14). It also left 116 Testcontainers brokers running after Stryker killed its timed-out runners.
- **Why it matters:** mutation now runs only `test/unit/`, so one container test there would bring that cost back for every mutant.
- **Comply:** use fakes in `test/unit/`, as its existing tests do; put a test that needs a real database or broker directly in `test/`, where the quality gate runs it.
- **Not caught:** a container started without the `testcontainers` package, such as through `docker` directly; don't do that either.

### routes-only-in-feature-list
- **Scope:** code
- **Added:** #44, 2026-12-20
- **Prevents:** registering an HTTP route on the app in the composition root (`src/startup.ts`, `src/main.ts`), as in `app.register(...)`, `app?.post(...)` or `app.post<…>(...)`. A comment naming such a call is refused too, since the match is lexical.
- **Incident:** preventive. Review of #44 found that a route added to the app `startup.ts` builds is registered only when the service is wired, so it is missing from the OpenAPI description the quality gate generates from `createApp(readiness)`, and its breaking changes go unchecked (#42, ADR-013).
- **Comply:** add the route's factory to `featureRoutes` in `src/adapters/inbound/http/routes.ts` and its use case to `UseCases` and `unwired` there; pass the wired use case to `createApp` from `startup.ts`.
- **Not caught:** the app under another name (`const server = app`), bracket access (`app["get"]`), and routes added in another module that the composition root calls. `test/unit/routes-always-registered.test.ts` catches routes that depend on wiring only inside `createApp`.

### tests-typecheck
- **Scope:** tests
- **Added:** #51, 2026-12-20
- **Prevents:** tests, or the service code they import, that do not type-check under `tsconfig.test.json`.
- **Incident:** the tests were JavaScript, and `tsconfig.json` covers only `src/` because the central quality gate builds `dist/` from it, so no type checker read a test. Agents write most of the tests, and mutation testing trusts them (#45, ADR-014).
- **Comply:** fix the type error the compiler names; `pnpm run typecheck` shows the same errors. Type fakes with the library's and the service's own types; a cast is for handing a partial fake to an API that takes the full type, written once where the fake is made.
- **Not caught:** type errors in files outside `src/` and `test/`, such as the root `*.mjs` configuration files.

### toolchain-config-not-loosened
- **Scope:** repo
- **Added:** #55, 2026-12-20
- **Prevents:** making a lint or type error go away by loosening the configuration instead of fixing the code:
  - a rule turned off, downgraded, dropped or given other options;
  - a file ESLint no longer lints, a new global ignore, or a new nested ESLint configuration;
  - changed parser, project, settings or processor, or a removed plugin;
  - weaker reporting of unused disable directives or inline configs;
  - a compiler strictness flag turned off, or any other compiler option changed (`noCheck`, `paths`, `types`, `outDir`...);
  - a `tsconfig` that covers less;
  - a base configuration that cannot be resolved.

  The base tree is extracted and resolved with ESLint's and TypeScript's own resolution, so presets, `extends`, local imports and nested configs count.
- **Incident:** preventive (#49): `guard-config` protected only `guards/config.json`, and an agent could silence ESLint or `tsc` with a one-line config change that nothing questioned.
- **Comply:** fix the code the rule or flag reports. When loosening (or a compiler option change, or a configuration refactor the base cannot resolve) is right, add `- **Changed:** <change>, <date>, <what and why>` to this entry in the same change. A disable comment is linted instead: it must name its rules, say why after `--`, and suppress something, and rules are never configured in comments.
- **Not caught:**
  - a `files` block narrowed so that it misses only files that do not exist yet;
  - loosening outside ESLint and these two tsconfig files, such as a script that skips ESLint;
  - a package update that changes a preset or plugin, since the base is resolved with the current packages;
  - what a plugin or processor does, as opposed to its name.

  Review those.

### fake-contracts-verified
- **Scope:** tests
- **Added:** local-fake-contract-parity, 2026-12-19
- **Prevents:** a fake (a test in `test/unit/` or a helper elsewhere in `test/`) that assumes SQL or a RabbitMQ management API path or response that no container test checks against the real service.
- **Incident:** the fast tests behind mutation testing (ADR-009) replace PostgreSQL and the RabbitMQ management API with fakes that wrote the exact SQL, management paths and response shapes inline. Nothing compared those with the real services: a wrong assumption would pass every fast test, and the central gate's coverage threshold no longer needed the container tests at all (service-workflows#31).
- **Comply:** take the SQL, management API paths and healthy responses a fake uses from a module in `test/contracts/`. Import every name a fake takes from it in a container test directly in `test/`, and check it against the real service (`postgres-messaging` prepares each statement; `rabbitmq-management` asks a real broker). Install dependencies first, or the rule refuses.
- **Negative cases:** build them by overriding a contract's healthy answer. A deliberately malformed answer without SQL or a path may stay inline.
- **Imports:** the rule reads tests with the service's own TypeScript parser (`guards/rules/js_facts.mjs`). Only runtime imports count: declarations, `import()`, `require()` and re-exports, with paths resolved; not comments, strings or type-only imports.
- **Literals:** every string, template and regular-expression literal in a fake, except test titles, is searched for SQL (any case) and `api/` paths, as are the strings of JSON files in `test/`. A regular expression is read as roughly the text it matches. A `require`, `test` or `it` the file declares itself is not taken for the real one.
- **Assertions:** whether a container test really checks each contract value is not this rule's job. The `contract-mutation` CI job requires a container test to fail for each mutant Stryker generates in `test/contracts/` (ADR-011).
- **Not caught:** a home-made `createRequire`, a string passed first to a call chained off `test`, `it` or `describe` (read as a title), a healthy answer built inline without a path or SQL, SQL assembled from pieces, and other assumptions a fake makes, such as amqplib channel behaviour. Review those.

## Retired
