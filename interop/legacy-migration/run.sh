#!/bin/sh
set -eu
if [ "$#" -ne 3 ]; then
  echo "usage: $0 <legacy-rust-service-dir> <rust-service-dir> <typescript-service-dir>" >&2
  exit 2
fi
legacy=$(cd "$1" && pwd)
rust=$(cd "$2" && pwd)
ts=$(cd "$3" && pwd)
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f "$legacy/Cargo.lock" ] && [ -f "$rust/Cargo.lock" ] && [ -f "$ts/dist/adapters/outbound/rabbitmq/messaging.js" ] && [ -d "$ts/node_modules" ] || {
  echo 'Generate a legacy (rust-service-template 6d0a315) and a current Rust service, install and build the TypeScript service first.' >&2
  exit 2
}
grep -q 'service.messages.dead' "$legacy/src/adapters/outbound/rabbitmq/mod.rs" || {
  echo "$legacy is not a legacy Rust service (no fixed service.messages queues)" >&2
  exit 2
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
for pair in "legacy:$legacy:legacy_rust.rs" "current:$rust:rust.rs"; do
  name=${pair%%:*}; rest=${pair#*:}; dir=${rest%%:*}; harness=${rest#*:}
  mkdir "$tmp/$name"
  (cd "$dir" && tar --exclude='./target' --exclude='./.git' -cf - .) | (cd "$tmp/$name" && tar -xf -)
  cp "$here/$harness" "$tmp/$name/tests/migration_harness.rs"
done
export MIGRATION_LEGACY_TARGET="${MIGRATION_LEGACY_TARGET:-$legacy/target}"
export MIGRATION_TARGET="${MIGRATION_TARGET:-$rust/target}"
node "$here/run.mjs" "$tmp/legacy" "$tmp/current" "$ts"
