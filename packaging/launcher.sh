#!/bin/sh
# Fukidashi launcher: runs the bundled Node.js with the bundled app.
# Without arguments it starts the app and opens it in the browser.
SELF=$(readlink -f "$0")
DIR=$(dirname "$SELF")
[ $# -eq 0 ] && set -- serve
exec "$DIR/bin/node" "$DIR/app/cli.mjs" "$@"
