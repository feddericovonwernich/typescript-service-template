# ADR-007: A branch dispatch publishes only its branch tag

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
`publish image` publishes from pushes to `main` and from manual dispatches on any branch. The central `scripts/image-tags` gave a push to `main` the tags `main` and `sha-<full-sha>`, and gave a dispatch `branch-<slug>-<full-sha>` and also `sha-<full-sha>`. The publisher overwrites existing tags, and image rebuilds are not byte-reproducible. A dispatch on a branch at `main`'s commit, or on `main` itself, therefore moved `sha-<sha>` from the reviewed `main` image to an unreviewed rebuild. This came up while verifying #13: the first dispatch, on a branch at `ab45514`, would have repointed `sha-ab45514…`. It was cancelled before publishing.

## Options
- **Drop `sha-<sha>` from dispatches.** `sha-<sha>` is then written only by `main` pushes, and the branch tag already names the commit.
- **Refuse to repoint an existing `sha-<sha>`.** This keeps the tag on dispatches, but it also fails a rerun of a `main` push, which rebuilds the same reviewed commit and gets a new digest.
- **Leave it and document it.** The `sha-` tag would then not reliably mean "built from `main`".

## Decision
A dispatch publishes only `branch-<slug>-<full-sha>` (service-workflows#29). Pushes to `main` keep `main` and `sha-<full-sha>`.

## Consequences
- `sha-<sha>` names an image built by a push to `main`. A rerun of that push rebuilds the same commit and moves the tag; that is accepted.
- Anything that pulled a dispatch build as `sha-<sha>` must use its `branch-…` tag or its digest. No dispatch build of this template had been published before the change: both earlier #13 dispatches (at `ab45514`, and at `72ee225` under the old tag script) were cancelled before their publish job.
- Verified on 2026-12-18 by run 50417080268, a dispatch on `verify/branch-dispatch` at `72ee225` after service-workflows#29: it published `sha256:d2dadff…` tagged only `branch-verify-branch-dispatch-72ee225…` (and its run-scoped `candidate-…` tag), and `main` stayed on `sha256:063d054…`.
- `tests/image-tags.sh` in service-workflows fails if a dispatch prints a `sha-` tag again.
