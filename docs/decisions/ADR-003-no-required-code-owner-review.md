# ADR-003: Changes to the guards are not gated by required code-owner review

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The guards' own configuration is part of what they enforce. `guard-config` and `architecture-boundaries` refuse a loosened `template/guards/config.json` or an edited `template/.dependency-cruiser.cjs` unless the change adds a `Changed:` record, but whoever makes the change can write that record. Issue #8 proposed adding CODEOWNERS and requiring code-owner review on `main`.

This repository has one collaborator, its owner. Coding agents create branches, push, open pull requests and merge under the owner's GitHub account. GitHub does not let an account approve its own pull request, and `main` enforces its rules for administrators too.

## Options
- **Require code-owner review with the owner as code owner.** Every pull request touching the guards could never be approved, so it could never merge.
- **Require it, with a bypass for the owner.** Agents act as the owner, so they would hold the same bypass. That adds friction but enforces nothing.
- **Make a second identity the code owner** (another person, or a bot whose credentials agents never hold). This is the only option that enforces review. It needs that identity to exist and to be kept out of agents' reach.
- **Add CODEOWNERS without requiring its review.** This documents ownership and enforces nothing.
- **Do not gate guard changes on review.**

## Decision
Do not gate guard changes on code-owner review while the repository has a single maintainer, and close #8 as not workable. The remaining protections are the `Changed:` records that `guard-config` and `architecture-boundaries` require, which make every loosening visible in the diff and permanent in `template/guards/HISTORY.md`; the required `generator`, `guards` and central quality checks; and independent model review before each merge.

## Consequences
- A change can loosen a guard as long as it records why. Reviewers should treat any new `Changed:` line, or any change under `template/guards/` or to `.dependency-cruiser.cjs`, as needing explicit justification.
- Revisit when a second maintainer or a separately held review identity exists. Requiring its approval for `template/guards/`, `template/.dependency-cruiser.cjs` and both `quality.yml` files is then the expected next step.
