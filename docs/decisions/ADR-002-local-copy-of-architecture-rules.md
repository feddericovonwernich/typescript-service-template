# ADR-002: Generated services enforce a byte copy of the central architecture rules locally

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The hexagonal/DDD rules (dependency-cruiser) live in service-workflows `scripts/typescript-architecture.cjs` and run only inside the central quality gate, so a layering breach is invisible until CI or the network-dependent pre-commit hook. The owner asked for the rules inside the guards.

## Options
- **Record them as enforced elsewhere.** One owner, but the guard command would not run them.
- **Wrap a local copy.** The guard command enforces them offline; two copies can drift, and a service could loosen its own.
- **Make the service's file the only owner.** Changes central policy in another repository and lets each service own its rules.

## Decision
Wrap a local copy. `template/.dependency-cruiser.cjs` is a byte copy of the central file, run by the `architecture-boundaries` guard (`guards/rules/architecture.py`), with the same extra checks as the central gate (no infrastructure package reached from domain or application code, no source file left unanalyzed), and two that are stricter than the central gate today: type-only imports are analyzed (`--ts-pre-compilation-deps`), and infrastructure reached through a chain of local modules is refused. The central gate should adopt both; until it does, CI there does not catch these cases.

## Consequences
- The central gate stays the authority in CI: a generated service that loosens its copy still fails the central check.
- This repository's `generator` job fails when the copy differs from service-workflows `main`, so a central change needs a matching template change.
- With `--base`, the guard refuses any change to the copy without a new `Changed:` line in its history entry.

## Update, 2026-12-18
The central gate adopted both stricter checks (service-workflows#26): its rules now set `tsPreCompilationDeps`, and it follows local chains to infrastructure. Both the gate and the local guard now decide cycles on runtime edges only. The local copy no longer differs from the central gate in what it refuses.
