#!/bin/sh
set -eu

proof=${1:?Pass the built ChatProof executable}
root=$(mktemp -d /tmp/wc4-proof.XXXXXX)
trap 'rm -rf "$root"' EXIT
mkdir "$root/home" "$root/oo" "$root/normal"

reject() {
    status=0
    "$@" "$proof" --check-home || status=$?
    test "$status" -eq 2
}

reject env -u OO_HOME HOME="$root/home"
reject env -u HOME OO_HOME="$root/oo"
reject env HOME="$root/home" OO_HOME="$root/normal"
reject env HOME="$root/home" OO_HOME="$HOME/.owner-operator"
env HOME="$root/home" OO_HOME="$root/oo" "$proof" --check-home
mv "$root/oo" "$root/disposable"
ln -s "$root/normal" "$root/oo"
reject env HOME="$root/home" OO_HOME="$root/oo"
rm "$root/oo"
mv "$root/disposable" "$root/oo"
touch "$root/normal/settings.json"
ln -s "$root/normal" "$root/oo/pi"
reject env HOME="$root/home" OO_HOME="$root/oo"
rm "$root/oo/pi"
touch "$root/oo/daemon.json"
reject env HOME="$root/home" OO_HOME="$root/oo"
