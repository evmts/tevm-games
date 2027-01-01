#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if [ "$#" -eq 0 ]; then
  exec node "$here/check.mjs"
fi
exec node "$here/check.mjs" "$@"
