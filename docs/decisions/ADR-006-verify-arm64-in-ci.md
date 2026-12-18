# ADR-006: ARM64 stays supported and is verified on every pull request

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
`template/Dockerfile` supports amd64 and arm64: it downloads pnpm for either architecture with its own checksum. The central publisher builds on `ubuntu-latest` with no platform list, so published images are amd64 only. The arm64 branch matters to anyone who builds the image on an ARM machine, such as a developer on Apple Silicon or a generated service deploying to ARM hosts. It had never run: only the arm64 pnpm archive's checksum was verified (#15).

## Options
- **Drop ARM64.** Remove the arm64 branch and state amd64 only. This is simplest, but generated services lose a platform their developers likely use.
- **Verify ARM64 once by hand.** This closes the issue, but anything that later breaks only on ARM64 (a package without an arm64 build, a new checksum) would go unnoticed.
- **Verify on every pull request on GitHub's ARM runner.** `ubuntu-24.04-arm` is free for public repositories. The job builds the image and runs the central `image-smoke` check: real PostgreSQL and RabbitMQ, migrations, readiness. It runs in parallel with the other jobs; its first run took 44 seconds, against about 5 minutes for the central gate.
- **Publish multi-architecture images.** That is a change to the central publisher, its Trivy gate and its SBOM, and it serves every language. It belongs in service-workflows if it is ever wanted.

## Decision
Keep ARM64 and add the `arm64-image` job to this repository's `quality.yml`, as a required check on `main`. Published images stay amd64.

## Consequences
- A change that breaks the ARM64 build or startup fails its pull request.
- The job depends on GitHub's ARM runners staying free for public repositories. If the repository goes private, or the runners stop being free, revisit this decision rather than letting the check queue forever.
- Generated services do not get this job. Their `quality.yml` is the template's copy, which runs the guards and the central gate.
