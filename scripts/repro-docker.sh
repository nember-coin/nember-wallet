#!/usr/bin/env bash
# Reproducible build check: builds the committed code (git HEAD, not the
# working folder) in a clean Linux container with a pinned Node image and the
# locked packages, runs the tests, and compares every file's SHA256 with the
# builds in dist/ and dist-web/ made on this machine (or with SHA256SUMS files
# given as arguments, e.g. from a release).
#
# Needs bash, git and docker (Linux, macOS, or WSL on Windows).
# Usage: scripts/repro-docker.sh [file-sums web-sums]
# Copyright (c) 2026 Nember developers. MIT license.
set -euo pipefail

IMAGE='node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f'
cd "$(git rev-parse --show-toplevel)"
COMMIT=$(git rev-parse HEAD)
OUT=dist-repro
rm -rf "$OUT"
mkdir -p "$OUT"
git archive --format=tar HEAD > "$OUT/source.tar"

echo "Building $COMMIT in $IMAGE"
docker run --rm -v "$PWD/$OUT:/out" "$IMAGE" sh -euc '
  mkdir /work && cd /work && tar -xf /out/source.tar
  npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier >/dev/null
  NO_COLOR=1 npx vitest run >/out/tests.log 2>&1 || { tail -30 /out/tests.log; exit 1; }
  node scripts/build.mjs >/dev/null
  node scripts/build-web.mjs >/dev/null
  cp dist/SHA256SUMS /out/file-SHA256SUMS
  cp dist-web/SHA256SUMS /out/web-SHA256SUMS
  node --version >/out/node-version
'
rm -f "$OUT/source.tar"
grep -E 'Tests +[0-9]+ passed' "$OUT/tests.log" || true

FILE_SUMS=${1:-dist/SHA256SUMS}
WEB_SUMS=${2:-dist-web/SHA256SUMS}
status=0
for pair in "$FILE_SUMS:$OUT/file-SHA256SUMS" "$WEB_SUMS:$OUT/web-SHA256SUMS"; do
  mine=${pair%%:*}
  theirs=${pair#*:}
  if [ ! -f "$mine" ]; then
    echo "MISSING   $mine (build here first: npm run build && npm run build:web)"
    status=1
  elif cmp -s <(tr -d '\r' <"$mine") "$theirs"; then
    echo "SAME      $mine"
  else
    echo "DIFFERENT $mine"
    diff <(tr -d '\r' <"$mine") "$theirs" || true
    status=1
  fi
done
echo "Container: $(cat "$OUT/node-version"), commit $COMMIT"
exit $status
