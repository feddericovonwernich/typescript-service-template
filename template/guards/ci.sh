#!/bin/sh
# CI entry point for the guards: compare with the pull request's base so ratchets and history only
# move forward. Run from the service root after installing dependencies. The service tests run in
# the central quality gate, so this runs the guards and their own checks (--checks).
set -eu
if [ "${EVENT:-}" = pull_request ]; then
  if [ -z "${BASE:-}" ]; then echo "::error::the pull request has no base revision"; exit 2; fi
  exec python3 guards/run.py --checks --base "$BASE"
elif [ -n "${BASE:-}" ] && git cat-file -e "$BASE^{commit}" 2>/dev/null; then
  exec python3 guards/run.py --checks --base "$BASE"
else
  echo "::warning::no base revision to compare with; ratchets checked for freshness only"
  exec python3 guards/run.py --checks
fi
