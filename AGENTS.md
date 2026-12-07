# Agent guide

This repository generates standalone TypeScript microservices. Use only the guidance relevant to the assigned task; do not add business-specific behavior to the template.

- `generate.mjs` generates a service from `template/`; `generate.test.mjs` covers generation and invalid inputs.
- `template/AGENTS.md` is copied into generated services and describes their architecture, operations and task-specific conventions.
- Generate a fresh service when changing template output; test its changed behavior with the pinned Node/pnpm versions and real infrastructure where relevant.
- PR quality, pre-commit, and mutation policy live in [service-workflows](https://github.com/feddericovonwernich/service-workflows). Mutation is manual and separate from the PR gate.
- Keep user-facing documentation in `README.md` and `template/docs/`; record only checks actually run and any verification limitations.
