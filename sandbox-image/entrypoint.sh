#!/bin/sh
#
# Runtime entrypoint for the review container (runs as non-root `mstar`).
#
# The Cloudflare container CA is mounted at runtime. The image runs as the
# unprivileged `mstar` user, so it cannot modify the system trust store; when
# both the system bundle and the Cloudflare CA are readable this merges them
# into a world-readable bundle under /tmp and points git, OpenSSL and Node at
# it through env. When the Cloudflare CA is absent the system defaults stay in
# place and no bundle is written.
#
# Paths are overridable through same-name env vars so tests can use temp files.
set -eu

CF_CA="${CF_CA:-/etc/cloudflare/certs/cloudflare-containers-ca.crt}"
SYSTEM_CA="${SYSTEM_CA:-/etc/ssl/certs/ca-certificates.crt}"
OUT_BUNDLE="${OUT_BUNDLE:-/tmp/mstar-ca-bundle.crt}"

if [ -r "$CF_CA" ] && [ -r "$SYSTEM_CA" ]; then
  { cat "$SYSTEM_CA"; printf '\n'; cat "$CF_CA"; } > "$OUT_BUNDLE"
  chmod 644 "$OUT_BUNDLE"
  export GIT_SSL_CAINFO="$OUT_BUNDLE"
  export SSL_CERT_FILE="$OUT_BUNDLE"
  export NODE_EXTRA_CA_CERTS="$OUT_BUNDLE"
fi

if [ "$#" -gt 0 ]; then
  exec "$@"
else
  exec sleep infinity
fi
