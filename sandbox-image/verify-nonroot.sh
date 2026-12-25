#!/bin/sh
#
# Build-time assertion: the image's runtime identity is the non-root `mstar`
# user (uid 10001) and it can reach the paths the review flow needs.
#
# Runs as `USER mstar` during the build, so a missing user, a wrong uid, an
# unwritable /workspace or /home/mstar, an unreadable runtime tree or a broken
# `mstar` shim fails the build instead of surfacing as a runtime failure.
#
# Offline, no node: uses only the POSIX shell and coreutils from the base.
set -eu

uid="$(id -u)"
if [ "$uid" != "10001" ]; then
  echo "FAIL nonroot-uid: expected uid 10001, got $uid" >&2
  exit 1
fi
user="$(id -un)"
if [ "$user" != "mstar" ]; then
  echo "FAIL nonroot-user: expected user mstar, got $user" >&2
  exit 1
fi

for dir in /workspace /home/mstar; do
  if [ ! -w "$dir" ]; then
    echo "FAIL nonroot-writable: $dir is not writable by $user" >&2
    exit 1
  fi
done

for dir in /opt/runner /opt/mstar-harness; do
  if [ ! -r "$dir" ]; then
    echo "FAIL nonroot-readable: $dir is not readable by $user" >&2
    exit 1
  fi
done

if ! command -v mstar >/dev/null 2>&1; then
  echo "FAIL nonroot-cli: mstar is not on PATH" >&2
  exit 1
fi
if ! mstar --version >/dev/null 2>&1; then
  echo "FAIL nonroot-cli: mstar --version failed" >&2
  exit 1
fi

echo "NONROOT_VERIFY=pass"
