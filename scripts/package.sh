#!/usr/bin/env bash
# Builds the desktop app as: .rpm, .deb, Arch .pkg.tar.zst, AppImage,
# a single-file executable (.run) and a plain .tar.gz. Linux x86_64.
#
# Every package bundles its own Node.js runtime, so nothing has to be
# installed first. The AI models are NOT inside: the app downloads them once
# on first start (fukidashi fetch-models).
#
# Needs: release/tools/node-v*-linux-x64.tar.xz   (nodejs.org)
#        release/tools/appimagetool-x86_64.AppImage (github.com/AppImage/appimagetool)
#        rpmbuild, ar, tar, xz, zstd
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="$(node -p "require('./package.json').version")"
REL="$ROOT/release"
TOOLS="$REL/tools"
STAGE="$REL/stage"      # the installed file tree (opt/, usr/)
APP="$STAGE/opt/fukidashi"
OUT="$REL/out"
NODE_TAR="$(ls "$TOOLS"/node-v*-linux-x64.tar.xz | head -1)"
DESC="Local manga translator: translate folders of manga pages on your own computer"

echo "== staging Fukidashi $VERSION"
rm -rf "$STAGE" "$OUT" "$REL/AppDir" "$REL/rpm"
mkdir -p "$APP/bin" "$OUT" "$STAGE/usr/bin" "$STAGE/usr/share/applications" "$STAGE/usr/share/icons/hicolor/scalable/apps"
tar -xJf "$NODE_TAR" -C "$REL" --wildcards '*/bin/node' '*/LICENSE'
NODE_DIR="$(ls -d "$REL"/node-v*-linux-x64 | head -1)"
mv "$NODE_DIR/bin/node" "$APP/bin/node"
mv "$NODE_DIR/LICENSE" "$APP/bin/LICENSE-nodejs.txt"
rm -rf "$NODE_DIR"
cp -r app "$APP/app"
mkdir -p "$APP/src" "$APP/docs"
cp -r src/core "$APP/src/core"
cp docs/MODELS.md "$APP/docs/"
cp package.json package-lock.json README.md LICENSE "$APP/"
install -m 755 packaging/launcher.sh "$APP/fukidashi"
install -m 755 packaging/install.sh "$APP/install.sh"
mkdir -p "$APP/share" && cp packaging/fukidashi.desktop "$APP/share/" && cp src/icons/icon.svg "$APP/share/fukidashi.svg"
touch "$APP/.packaged"   # tells the app to keep models in the user's data folder
# runtime dependencies only, without install scripts (no GPU binaries are fetched)
(cd "$APP" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
rm -f "$APP/package-lock.json"
# drop what a Linux x86_64 app never loads
rm -rf "$APP"/node_modules/onnxruntime-node/bin/napi-v6/{darwin,win32} "$APP"/node_modules/onnxruntime-node/bin/napi-v6/linux/arm64
find "$APP/node_modules" \( -name '*.map' -o -name '*.d.ts' -o -name '*.md' -o -name 'CHANGELOG*' \) -type f -delete
find "$APP/node_modules/onnxruntime-web" -name '*.wasm' -delete 2>/dev/null || true
ln -s /opt/fukidashi/fukidashi "$STAGE/usr/bin/fukidashi"
cp packaging/fukidashi.desktop "$STAGE/usr/share/applications/fukidashi.desktop"
cp src/icons/icon.svg "$STAGE/usr/share/icons/hicolor/scalable/apps/fukidashi.svg"
desktop-file-validate "$STAGE/usr/share/applications/fukidashi.desktop" 2>/dev/null || true
SIZE_KB="$(du -sk "$STAGE" | cut -f1)"
echo "   staged $((SIZE_KB / 1024)) MB"

TAR_ROOT=(--owner=0 --group=0 --numeric-owner --sort=name)

echo "== tar.gz"
tar -C "$STAGE/opt" "${TAR_ROOT[@]}" -czf "$OUT/fukidashi-$VERSION-linux-x64.tar.gz" fukidashi

echo "== single-file executable (.run)"
sed "s/@VERSION@/$VERSION/g" packaging/run-stub.sh > "$OUT/fukidashi-$VERSION-linux-x64.run"
cat "$OUT/fukidashi-$VERSION-linux-x64.tar.gz" >> "$OUT/fukidashi-$VERSION-linux-x64.run"
chmod +x "$OUT/fukidashi-$VERSION-linux-x64.run"

echo "== deb"
DEB="$REL/deb"
rm -rf "$DEB" && mkdir -p "$DEB"
cat > "$DEB/control" <<CTL
Package: fukidashi
Version: $VERSION
Section: graphics
Priority: optional
Architecture: amd64
Depends: libc6 (>= 2.28), libstdc++6, libgcc-s1
Recommends: xdg-utils
Installed-Size: $SIZE_KB
Maintainer: Fukidashi authors <noreply@localhost.invalid>
Homepage: https://github.com/d-safro/fukidashi
Description: Local manga translator
 Translates folders of manga, manhwa and comic pages between Japanese,
 Korean, Chinese, English and Spanish, entirely on your own computer.
 Bundles its own Node.js runtime. The AI models (about 1.1 GB) are
 downloaded once on first start.
CTL
(cd "$DEB" && tar "${TAR_ROOT[@]}" -cJf control.tar.xz ./control)
tar -C "$STAGE" "${TAR_ROOT[@]}" -cJf "$DEB/data.tar.xz" ./opt ./usr
echo "2.0" > "$DEB/debian-binary"
rm -f "$OUT/fukidashi_${VERSION}_amd64.deb"
(cd "$DEB" && ar rc "$OUT/fukidashi_${VERSION}_amd64.deb" debian-binary control.tar.xz data.tar.xz)

echo "== rpm"
RPM="$REL/rpm"
mkdir -p "$RPM/SPECS"
cat > "$RPM/SPECS/fukidashi.spec" <<SPEC
Name:           fukidashi
Version:        $VERSION
Release:        1
Summary:        Local manga translator
License:        MIT
URL:            https://github.com/d-safro/fukidashi
BuildArch:      x86_64
AutoReqProv:    no
Requires:       glibc >= 2.28, libstdc++, libgcc
%global debug_package %{nil}
%global __os_install_post %{nil}
%define _build_id_links none
%description
Translates folders of manga, manhwa and comic pages between Japanese, Korean,
Chinese, English and Spanish, entirely on your own computer. Bundles its own
Node.js runtime. The AI models (about 1.1 GB) are downloaded once on first start.
%install
mkdir -p %{buildroot}
cp -a "$STAGE"/. %{buildroot}/
%files
%defattr(-,root,root,-)
/opt/fukidashi
/usr/bin/fukidashi
/usr/share/applications/fukidashi.desktop
/usr/share/icons/hicolor/scalable/apps/fukidashi.svg
SPEC
rpmbuild -bb --quiet --define "_topdir $RPM" --define "_rpmdir $OUT" --define "_rpmfilename fukidashi-$VERSION-1.x86_64.rpm" "$RPM/SPECS/fukidashi.spec"

echo "== Arch package"
ARCHD="$REL/arch"
rm -rf "$ARCHD" && mkdir -p "$ARCHD"
cat > "$ARCHD/.PKGINFO" <<INFO
pkgname = fukidashi
pkgbase = fukidashi
pkgver = $VERSION-1
pkgdesc = $DESC
url = https://github.com/d-safro/fukidashi
builddate = $(date +%s)
packager = Fukidashi authors
size = $((SIZE_KB * 1024))
arch = x86_64
license = MIT
depend = glibc
depend = gcc-libs
optdepend = xdg-utils: open the app in the browser
INFO
cp "$ARCHD/.PKGINFO" "$STAGE/.PKGINFO"
tar -C "$STAGE" "${TAR_ROOT[@]}" -cf - .PKGINFO opt usr | zstd -q -T0 -10 -o "$OUT/fukidashi-$VERSION-1-x86_64.pkg.tar.zst" -f
rm -f "$STAGE/.PKGINFO"
sed -e "s/@VERSION@/$VERSION/g" -e "s/@SHA256@/$(sha256sum "$OUT/fukidashi-$VERSION-linux-x64.tar.gz" | cut -d' ' -f1)/" packaging/PKGBUILD.in > "$OUT/PKGBUILD"

echo "== AppImage"
APPDIR="$REL/AppDir"
mkdir -p "$APPDIR"
cp -a "$STAGE/opt" "$STAGE/usr" "$APPDIR/"
rm -f "$APPDIR/usr/bin/fukidashi"
cp packaging/fukidashi.desktop "$APPDIR/fukidashi.desktop"
cp src/icons/icon.svg "$APPDIR/fukidashi.svg"
ln -sf fukidashi.svg "$APPDIR/.DirIcon"
cat > "$APPDIR/AppRun" <<'RUN'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/opt/fukidashi/fukidashi" "$@"
RUN
chmod +x "$APPDIR/AppRun"
ARCH=x86_64 "$TOOLS/appimagetool-x86_64.AppImage" --appimage-extract-and-run --no-appstream "$APPDIR" "$OUT/Fukidashi-$VERSION-x86_64.AppImage" >/dev/null 2>"$REL/appimagetool.log" || { cat "$REL/appimagetool.log"; exit 1; }

(cd "$OUT" && sha256sum * > SHA256SUMS)
echo "== done"
ls -la "$OUT" | awk 'NR>1 && $9 !~ /^\.+$/ {printf "   %7.1f MB  %s\n", $5/1048576, $9}'
