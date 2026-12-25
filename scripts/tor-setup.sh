#!/usr/bin/env bash
# Prepares Tor Browser for Fukidashi:
#   1. puts the built extension where Tor Browser can read it
#   2. (optional, --allow-app) lets Tor Browser reach the Fukidashi desktop app
#      on 127.0.0.1:7575 by adding it to network.proxy.no_proxies_on
#
#   scripts/tor-setup.sh [--allow-app] [--profile <Tor Browser profile dir>] [--dest <folder>]
#
# Without options it targets the Flatpak "Tor Browser Launcher". Close Tor
# Browser first; it reads user.js when it starts. Undo with --undo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FLATPAK="$HOME/.var/app/org.torproject.torbrowser-launcher/data"
PROFILE=""; DEST=""; ALLOW=0; UNDO=0
while [ $# -gt 0 ]; do
  case "$1" in
    --allow-app) ALLOW=1 ;;
    --undo) UNDO=1 ;;
    --profile) PROFILE="$2"; shift ;;
    --dest) DEST="$2"; shift ;;
    *) echo "Unknown option $1" >&2; exit 1 ;;
  esac
  shift
done
if [ -z "$PROFILE" ]; then
  for p in "$FLATPAK/torbrowser/tbb/x86_64/tor-browser/Browser/TorBrowser/Data/Browser/profile.default" \
           "$HOME/.local/share/torbrowser/tbb/x86_64/tor-browser/Browser/TorBrowser/Data/Browser/profile.default" \
           "$HOME/tor-browser/Browser/TorBrowser/Data/Browser/profile.default"; do
    [ -d "$p" ] && PROFILE="$p" && break
  done
fi
[ -d "$PROFILE" ] || { echo "Tor Browser profile not found; pass --profile <dir>" >&2; exit 1; }
if [ -z "$DEST" ]; then
  case "$PROFILE" in "$FLATPAK"/*) DEST="$FLATPAK/fukidashi-extension" ;; *) DEST="$ROOT/dist" ;; esac
fi
USERJS="$PROFILE/user.js"
LINE='user_pref("network.proxy.no_proxies_on", "127.0.0.1:7575"); // Fukidashi desktop app'

if [ "$UNDO" = 1 ]; then
  if [ -f "$USERJS" ]; then grep -vF "$LINE" "$USERJS" > "$USERJS.tmp" || true; mv "$USERJS.tmp" "$USERJS"; fi
  echo "Removed the proxy exception from $USERJS."
  echo "Also reset network.proxy.no_proxies_on in about:config (a value set once stays in prefs.js)."
  exit 0
fi

[ -f "$ROOT/dist/manifest.json" ] || { echo "Build the extension first: npm run build" >&2; exit 1; }
if [ "$DEST" != "$ROOT/dist" ]; then
  mkdir -p "$DEST"
  # hard links where possible, so the copy costs no extra disk space
  rsync -a --delete --link-dest="$ROOT/dist" "$ROOT/dist/" "$DEST/"
  echo "Extension copied to: $DEST"
fi
if [ "$ALLOW" = 1 ]; then
  touch "$USERJS"
  grep -qF "$LINE" "$USERJS" || echo "$LINE" >> "$USERJS"
  echo "Tor Browser may now reach the desktop app on 127.0.0.1:7575 (set in $USERJS)."
fi
cat <<MSG

In Tor Browser (security level: Standard), each time you start it:
  1. open  about:debugging#/runtime/this-firefox
  2. "Load Temporary Add-on..."  ->  $DEST/manifest.json
  3. first time only: about:addons -> Fukidashi -> "Run in Private Windows": Allow
MSG
