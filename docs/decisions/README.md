# Decision records

Decisions about this repository that a reviewer could reasonably have made differently: settling a divergence between two implementations, placing a rule, bending the design to a constraint, accepting a tradeoff. One file each, numbered in order (`ADR-001-short-title.md`), written in the same change as the code it governs.

Records are append-only. To change a decision, write a new record that supersedes the old one, and mark the old one `Superseded by ADR-NNN`.

## Template

```markdown
# ADR-NNN: <the decision, stated as a fact>

- **Status:** Accepted | Superseded by ADR-MMM
- **Date:** YYYY-MM-DD

## Context
<What forced the choice, with links to the issue, incident or code.>

## Options
<Each option with its tradeoffs.>

## Decision
<What was chosen and why.>

## Consequences
<What changes, what it costs, what to watch. If it corrects an earlier record, say what was wrong.>
```

## Index

- [ADR-001](ADR-001-guards-ship-with-the-template.md): the guards kit lives in `template/guards/` and ships into every generated service
- [ADR-002](ADR-002-local-copy-of-architecture-rules.md): generated services enforce a byte copy of the central architecture rules locally
- [ADR-003](ADR-003-no-required-code-owner-review.md): changes to the guards are not gated by required code-owner review
- [ADR-004](ADR-004-alpine-security-floors.md): the runtime image pins Alpine packages with security floors, not exact revisions
- [ADR-005](ADR-005-gate-a-generated-service-on-pull-requests.md): pull requests run the central gate on a freshly generated service
- [ADR-006](ADR-006-verify-arm64-in-ci.md): ARM64 stays supported and is verified on every pull request
- [ADR-007](ADR-007-branch-dispatch-publishes-only-its-branch-tag.md): a branch dispatch publishes only its `branch-<slug>-<sha>` tag, never `sha-<sha>`
- [ADR-008](ADR-008-migrate-legacy-rust-state-to-the-owning-service.md): legacy Rust queue state moves to its single owner's queues; pending outbox rows become new-topology events once bound
- [ADR-009](ADR-009-mutation-runs-the-fast-tests-only.md): mutation testing runs only the container-free tests in `template/test/unit/`, against every production file
- [ADR-010](ADR-010-fakes-take-their-assumptions-from-checked-contracts.md): fakes take SQL and management API assumptions from `template/test/contracts/`, which container tests check against the real services
- [ADR-011](ADR-011-mutation-test-the-fake-contracts.md): Mutation-test the fake contracts against the container tests
- [ADR-012](ADR-012-unroutable-events-wait-in-the-outbox.md): an event no queue is bound to waits in the outbox and is retried; the service keeps running
- [ADR-013](ADR-013-feature-routes-register-in-one-list.md): feature HTTP routes register through `featureRoutes`, which `createApp` always reads; a test refuses routes that depend on wiring
- [ADR-014](ADR-014-tests-are-typed-and-linted.md): tests are TypeScript, type-checked through `tsconfig.test.json` (the `tests-typecheck` guard) and linted with the service's rules plus Vitest's
- [ADR-015](ADR-015-zero-cost-lint-rules.md): the stylistic preset and shared lint rules (exhaustive switches, type-only imports, no object-literal assertions, and others) apply to the service code and the tests
- [ADR-016](ADR-016-cleanup-lint-rules.md): `eqeqeq`, property-style method signatures and strict boolean expressions (only booleans and nullable objects as conditions) for all code; declared return types on `src/` exports
- [ADR-017](ADR-017-stricter-compiler-flags.md): `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax` and `isolatedModules` are on for the service code and the tests
- [ADR-018](ADR-018-lint-and-compiler-config-not-loosened.md): the `toolchain-config-not-loosened` guard compares the resolved ESLint and tsconfig configuration with the base; disable comments must suppress something and say why
