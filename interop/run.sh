#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
  echo "usage: $0 <rust-service-dir> <typescript-service-dir>" >&2
  exit 2
fi
rust=$(cd "$1" && pwd)
ts=$(cd "$2" && pwd)
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f "$rust/Cargo.lock" ] && [ -f "$ts/dist/adapters/outbound/rabbitmq/messaging.js" ] && [ -d "$ts/node_modules" ] || {
  echo 'Generate both service fixtures, install TypeScript dependencies and build the TypeScript fixture first.' >&2
  exit 2
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
(cd "$rust" && tar --exclude='./target' --exclude='./.git' -cf - .) | (cd "$tmp" && tar -xf -)
cp "$here/rust_interop.rs" "$tmp/tests/interop_harness.rs"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$rust/target}"
node "$here/run.mjs" "$tmp" "$ts"
