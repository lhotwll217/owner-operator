#!/usr/bin/env bash
# Install Owner Operator as a pinned runtime and point the always-on services and the global `oo`
# at it. Run from a checkout to install or upgrade:
#   scripts/install-runtime.sh [<git-ref>]   # default HEAD; uncommitted changes are not installed
# Each commit installs once into $OO_HOME/runtime/<commit>. The daemon LaunchAgent and `oo` run that
# copy, so editing or switching branches in a checkout never changes or restarts the live daemon.
# Run from an installed runtime (no Git), it reinstalls the services for that runtime.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd -P)"
OO_HOME="${OO_HOME:-$HOME/.owner-operator}"

# One install at a time per user, whatever OO_HOME, because every install rewrites the same
# LaunchAgents and global oo. The lock lives on this shell's fd 9, which its commands inherit, so it
# holds until this run and anything it started have exited, even if the run is killed.
exec 9>"/tmp/owner-operator-install-$(id -u).lock"
perl -MFcntl=:flock -e 'open(my $lock, ">&=9") or die "install-runtime: $!\n"; flock($lock, LOCK_EX) or die "install-runtime: $!\n"'

if [ "$(git -C "$SRC" rev-parse --show-toplevel 2>/dev/null)" = "$SRC" ]; then
  COMMIT="$(git -C "$SRC" rev-parse --verify "${1:-HEAD}^{commit}")"
  RUNTIME="$OO_HOME/runtime/$COMMIT"
  if [ ! -d "$RUNTIME" ]; then
    mkdir -p "$OO_HOME/runtime"
    STAGE="$OO_HOME/runtime/.partial-$COMMIT"
    rm -rf "$STAGE" && mkdir "$STAGE"
    git -C "$SRC" archive "$COMMIT" | tar -x -C "$STAGE"
    (cd "$STAGE" && npm ci --no-audit --no-fund)
    mv "$STAGE" "$RUNTIME"
  fi
else
  [ "$#" -eq 0 ] || { echo "install-runtime: <git-ref> needs a Git checkout; $SRC is an installed runtime" >&2; exit 2; }
  RUNTIME="$SRC"
fi

if [ -f "$OO_HOME/required-codex-selections.json" ]; then
  (cd "$RUNTIME" && OO_HOME="$OO_HOME" node --import tsx scripts/check-codex-selections.ts "$OO_HOME/required-codex-selections.json")
fi

# Build before switching anything, then link the global oo before the LaunchAgents, so a failed
# build or link leaves the previous install in place.
(cd "$RUNTIME/apps/widget" && swift build -c release >/dev/null)
npm install -g --ignore-scripts --no-audit --no-fund "$RUNTIME"
OO_HOME="$OO_HOME" "$RUNTIME/apps/widget/dev/install.sh"
OO_HOME="$OO_HOME" node --import "$RUNTIME/node_modules/tsx/dist/loader.mjs" "$RUNTIME/scripts/take-over-daemon.ts"
echo "Owner Operator now runs from $RUNTIME"
