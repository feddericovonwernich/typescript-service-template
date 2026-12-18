# ADR-003: Changes to the guards are not gated by required code-owner review

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The guards' own configuration is part of what they enforce. When CI compares a pull request with its base, `guard-config` refuses a loosened `template/guards/config.json`, and `architecture-boundaries` refuses any edit to `template/.dependency-cruiser.cjs`, unless the change adds a `Changed:` record to the rule's history entry (`guard-config` also accepts retiring the rule with a `Retired:` record). Whoever makes the change can write that record. Changes to the guards' own code under `template/guards/rules/` need no record at all. Issue #8 proposed adding CODEOWNERS and requiring code-owner review on `main`.

This repository has one collaborator, its owner. Coding agents create branches, push, open pull requests and merge under the owner's GitHub account. GitHub does not let a pull request's author approve it, and `main` enforces its rules for administrators too.

## Options
- **Require code-owner review with the owner as code owner.** Pull requests the owner's account authors, which is every pull request agents open, could never be approved, so they could never merge. Pull requests from other contributors would still be approvable.
- **Require it, with a bypass for the owner.** With classic branch protection the bypass means turning off "enforce for administrators", which also lets the owner skip the required checks. Agents act as the owner, so they would hold the bypass too.
- **Make a second identity the code owner:** another maintainer, or a bot whose credentials agents never hold. This enforces review. The identity needs write access and must stay out of agents' reach.
- **Give agents their own identity** (a bot account that authors pull requests), with the owner as code owner approving them. This also enforces review, and the owner's credentials must then be kept away from agents.
- **Add CODEOWNERS without requiring its review.** This documents ownership and enforces nothing.
- **Do not gate guard changes on review.**

## Decision
Do not gate guard changes on code-owner review while this repository has a single maintainer and agents act under that account, and close #8 as not workable.

Enforced protections that remain:
- The `Changed:` records required by `guard-config` and `architecture-boundaries` in CI (or, for `guard-config`, a `Retired:` record), which make every loosening of the configuration visible in the diff and in `template/guards/HISTORY.md`. `guard-history` refuses deleting an entry or editing or deleting a `Changed:` line; it does not protect `Retired:` lines from later edits.
- In this repository, the required `generator` job refuses any `template/.dependency-cruiser.cjs` that differs from service-workflows' `scripts/typescript-architecture.cjs`. The architecture rules can only be loosened by changing the central rules first, in another repository.
- The required `generator`, `guards` and central quality checks on every pull request.

Independent model review before each merge is a practice of the current workflow, not an enforced control: nothing stops a merge without it.

This decision covers this repository only. The template ships no CODEOWNERS; a generated service with more than one maintainer can add one and require its review for `guards/`, `.dependency-cruiser.cjs`, `.github/workflows/` and the CODEOWNERS file itself. Generated services have no `generator` job, so their architecture rules are protected only by the `Changed:` record and the central gate.

## Consequences
- A pull request can loosen `template/guards/config.json` as long as it records why, and can weaken a guard by changing its code without any record. Reviewers should treat any new `Changed:` or `Retired:` line, and any change under `template/guards/`, as needing explicit justification.
- Revisit when a second maintainer or a separately held identity exists (see the options above). Then require code-owner review for `template/guards/`, `template/.dependency-cruiser.cjs`, both `quality.yml` files and `.github/CODEOWNERS` itself, so that an earlier pull request cannot remove the requirement.
