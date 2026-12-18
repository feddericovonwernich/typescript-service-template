# ADR-004: The runtime image pins Alpine packages with security floors, not exact revisions

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The runtime stage of `template/Dockerfile` upgrades packages that the pinned base image (`node:26.13.0-alpine3.23@sha256:44a3…`) ships with known vulnerabilities: busybox `1.37.0-r30` and OpenSSL `3.5.9`. It pinned exact revisions (`busybox=1.37.0-r31`, `libssl3=3.5.10-r0`). Alpine keeps only the latest revision of each package in a release branch, so when it published `busybox 1.37.0-r34` the `-r31` pin could no longer be installed. Every image build failed, and `main` could not publish (#12).

## Options
- **Exact revisions (before).** Reproducible package set, but the build breaks whenever Alpine publishes a patch, often the security fixes the pins exist for.
- **Security floors (`'busybox>=1.37.0-r31'`).** Takes the newest available revision at or above the fix. Builds keep working, but two builds of one commit can differ in patch revision.
- **Unpinned `apk upgrade --no-cache`.** Nothing to maintain, but it is less explicit and changes packages nobody chose to change.
- **An immutable APK repository snapshot or a retained package mirror.** Keeps exact pins reproducible, at the cost of running and updating the mirror.
- **Drop the upgrade and rely on the base image.** The pinned base digest still ships the vulnerable versions, so the HIGH/CRITICAL Trivy gate would fail.
- **Move to a newer base image digest.** The `node:26.13.0-alpine3.23` tag still points at the same digest, so there is nothing newer to move to yet.
- **Exact pins with automated bumps.** Keeps reproducibility, but still breaks between an Alpine release and the bump, and needs a scheduled job and a bot that can open pull requests.

## Decision
Use security floors for the packages the runtime stage upgrades. The rule `no-exact-apk-revision-pins` refuses exact revision pins in the Dockerfile from now on.

## Consequences
- Builds pick up newer Alpine patch revisions automatically. Published images remain identified by digest, and the publish workflow's Trivy gate and SBOM record exactly what each image contains.
- Patch uptake happens only when the `apk add` layer is rebuilt. The central publisher builds without a layer cache, but a local build may reuse an older layer.
- A floor must be raised by hand when a new fix matters. Trivy failing on a package is the signal.
- Verified locally on 2026-12-18. The image built with busybox `1.37.0-r34` and OpenSSL `3.5.10-r0`, passed the central `image-smoke` readiness check with real PostgreSQL and RabbitMQ, and had no HIGH/CRITICAL findings with the central tools image's Trivy.
