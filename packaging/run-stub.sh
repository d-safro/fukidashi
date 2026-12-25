#!/bin/sh
# Fukidashi @VERSION@ – single-file executable for Linux x86_64.
# The first run unpacks the app into your data folder; after that it starts
# straight away. Usage: same as the "fukidashi" command (no arguments = open the app).
set -e
VERSION="@VERSION@"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/fukidashi/app-$VERSION"
if [ ! -x "$DEST/fukidashi" ]; then
  echo "Unpacking Fukidashi $VERSION into $DEST ..." >&2
  rm -rf "$DEST.partial"
  mkdir -p "$DEST.partial"
  START=$(grep -a -n -m1 '^__FUKIDASHI_PAYLOAD__$' "$0" | cut -d: -f1)
  tail -n +"$((START + 1))" "$0" | tar -xz -C "$DEST.partial" --strip-components=1
  rm -rf "$DEST"
  mv "$DEST.partial" "$DEST"
fi
exec "$DEST/fukidashi" "$@"
__FUKIDASHI_PAYLOAD__
