---
name: deterministic-guards
description: Work with this repository's deterministic guards. Use on every change here, and always when a guard refuses your change, when you fix a defect or review a change, or when you see a mistake a program could have refused.
---

# Deterministic guards

This repository refuses known mistakes mechanically. `python3 guards/run.py` runs every guard, the guards' own checks and the service tests (`pnpm test`, which needs Docker); `python3 guards/run.py --guards` runs only the guards while you iterate. Install dependencies first (`pnpm install --frozen-lockfile --ignore-scripts`): the architecture guard runs the pinned dependency-cruiser. The `guards` job in `.github/workflows/quality.yml` runs `guards/ci.sh` on every pull request, comparing with the PR base, and on every push to `main`, comparing with the previous head when it is available (on a first push it checks freshness only and warns); the service tests run in the central quality gate.

Every rule, why it exists and how to comply is in [guards/HISTORY.md](../../../guards/HISTORY.md). Rules about this repository's code may live in its own tools (dependency-cruiser with `.dependency-cruiser.cjs`, wrapped by `guards/rules/architecture.py`; ESLint in `eslint.config.mjs`, run by the central gate: typescript-eslint's strict and stylistic type-checked presets, the shared rules listed there with what each catches, and Vitest's rules for tests; the `toolchain-config-not-loosened` guard compares it and the tsconfig files with the base); the history records the guards among them.

## When a guard refuses your change

1. Read the rule's entry in `guards/HISTORY.md`: what it prevents and how to comply.
2. Fix the change so it complies. A generated file is fixed by rerunning its generator, never by hand. Do not delete, loosen, skip or bypass a rule, raise its baseline, widen its configuration (`guards/config.json`), or move code somewhere the rule does not look.
3. If the rule is wrong, say so and stop. Changing a rule is its own reviewed change, with its history entry updated, never a side effect of the change it blocked.

Before you hand off, run the full command, not only the fast one.

## When you fix slop, add a guard

Slop is a pattern that is wrong for this codebase and easy for an agent to repeat. A fix is not finished while the same mistake can come back unnoticed. Ask: **could a program have refused this?** Read `guards/HISTORY.md` first, to extend an existing rule instead of adding a near duplicate.

A guard must be all of:

1. **Decidable.** Computed from source, file layout or behavior counted while tests run, with no heuristics, network or clock, and no threshold tuned so today's code happens to pass.
2. **Exact.** No false positives on this repository. Legitimate exceptions are named in the rule with their reason, or declared at the site in a form a reviewer can check. Never silence a whole file or folder.
3. **Actionable.** Its message says what to do instead.

Anything that needs judgment (whether a design is right, who may decide, whether evidence means what it claims) is not a guard. Say in your report why it could not be guarded.

## Add the guard

1. **Choose where it runs.**
   - A rule about one language's code (imports, calls, syntax) goes in that language's linter or analyzer when it can express the rule exactly. Here: dependency direction goes in `.dependency-cruiser.cjs` only together with the central rules it copies (see the `architecture-boundaries` entry); syntax rules go in `eslint.config.mjs`. Wrap the tool with `command_rule` in `guards/rules/` so its findings come back through the guard command, or, if it runs as its own required CI job, name it in `enforced_elsewhere`.
   - A rule about the repository first tries the kit's configurable rules in `guards/config.json`: `layout` for where things go, `generated` for a file a command produces, `skill_harnesses` for skill links, or a new entry in `patterns` for text allowed only in the files that own it (each pattern is a rule with its own id and history entry). Otherwise it goes in `guards/rules/` as a `Rule(id, scope, forbids, check)` whose check yields `(path, line, message)`, registered in `guards/rules/__init__.py`.
   - A rule about what tests do while they run (start processes, call the network, sleep) goes in the test framework's per-test hooks, with a counter that fails the test and an explicit way to declare a budget, named in `enforced_elsewhere` as `('test_command', <hook file>)`.
2. **Prove it** through the path that enforces it: a check in `guards/checks/` for kit rules, or a fixture the linter or hook must refuse. Show one breach it catches and one near miss it accepts.
3. **Run it on the repository.** Fix every existing breach in the same change, or declare each legitimate exception with its reason. If there are too many to fix now, use a ratchet: a committed baseline of today's breaches, keyed by what each one is (a path, an import pair), that only shrinks and that CI compares with the PR base. Never merge a rule the repository breaks.
4. **Record it** in `guards/HISTORY.md` under Active: scope, the change and date (`#12, 2026-01-31`, or `local-<name>, 2026-01-31` before a PR exists), what it prevents, the incident that motivated it (or "preventive" and why), and how to comply, plus, when there are any, the related mistakes it does not catch (`Not caught:`).
5. Run the full command.

## Never weaken a guard silently

History entries are never deleted. To drop a rule, move its entry to Retired with the change, the date and the reason, in its own reviewed change. To loosen a rule's configuration, add a `Changed:` line to its entry saying why. Every declared exception carries a reason a reviewer can check.

When you report your work, list any guard you added, extended or retired, and any slop you found but could not guard, with why.
