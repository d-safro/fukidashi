#!/bin/sh
# Installs Fukidashi for the current user, without root:
#   ./install.sh              install (or update) into ~/.local
#   ./install.sh --uninstall  remove it again (downloaded models are kept
#                             unless you add --purge)
# Run it from the unpacked fukidashi folder.
set -e
HERE=$(dirname "$(readlink -f "$0")")
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
APPDIR="$DATA/fukidashi/app"
BIN="$HOME/.local/bin"
DESKTOP="$DATA/applications/fukidashi.desktop"
ICON="$DATA/icons/hicolor/scalable/apps/fukidashi.svg"

if [ "$1" = "--uninstall" ]; then
  rm -rf "$APPDIR"
  rm -f "$BIN/fukidashi" "$DESKTOP" "$ICON"
  [ "$2" = "--purge" ] && rm -rf "$DATA/fukidashi" "${XDG_CONFIG_HOME:-$HOME/.config}/fukidashi"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
  echo "Fukidashi was removed."
  exit 0
fi

[ -x "$HERE/bin/node" ] && [ -f "$HERE/app/cli.mjs" ] || { echo "Run this from the unpacked fukidashi folder." >&2; exit 1; }
mkdir -p "$DATA/fukidashi" "$BIN" "$(dirname "$DESKTOP")" "$(dirname "$ICON")"
if [ "$HERE" != "$APPDIR" ]; then
  rm -rf "$APPDIR.new"
  cp -a "$HERE" "$APPDIR.new"
  rm -rf "$APPDIR"
  mv "$APPDIR.new" "$APPDIR"
fi
ln -sf "$APPDIR/fukidashi" "$BIN/fukidashi"
sed "s|^Exec=.*|Exec=$APPDIR/fukidashi serve|" "$APPDIR/share/fukidashi.desktop" > "$DESKTOP"
cp "$APPDIR/share/fukidashi.svg" "$ICON"
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
echo "Fukidashi is installed."
echo "  Start it from your application menu, or run: fukidashi"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "  ($BIN is not in your PATH; use $BIN/fukidashi)";; esac
