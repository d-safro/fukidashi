#!/usr/bin/env bash
# Renders the synthetic test pages with headless Firefox.
set -euo pipefail
cd "$(dirname "$0")"
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
for lang in ja ko zh es en; do
  timeout 90 firefox --headless --no-remote --profile "$PROFILE" --window-size=1100,1560 \
    --screenshot "$PWD/page-$lang.png" "file://$PWD/make-page.html?lang=$lang" >/dev/null 2>&1
  echo "page-$lang.png"
done
