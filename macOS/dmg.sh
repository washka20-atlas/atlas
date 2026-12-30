#!/bin/bash
set -euo pipefail
umask 022

out=$(cd "${1:?Укажите папку сборки}" && pwd -P)
app="$out/Атлас.app"
[[ -d "$app" && ! -L "$app" && -x "$app/Contents/MacOS/Atlas" && -x "$app/Contents/MacOS/atlas-core" ]] || {
    echo 'Сначала соберите приложение командой macOS/build.sh.' >&2
    exit 1
}
codesign --verify --deep --strict "$app"
stage=$(mktemp -d "$out/.atlas-dmg.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/image"
ditto --noextattr --norsrc "$app" "$stage/image/Атлас.app"
codesign --verify --deep --strict "$stage/image/Атлас.app"
ln -s /Applications "$stage/image/Applications"
hdiutil create -fs HFS+ -volname Атлас -format UDZO -srcfolder "$stage/image" "$stage/Atlas.dmg"
codesign --force --sign - --timestamp=none "$stage/Atlas.dmg"
hdiutil verify "$stage/Atlas.dmg"
codesign --verify "$stage/Atlas.dmg"
mv -f "$stage/Atlas.dmg" "$out/Atlas.dmg"
printf '%s\n' "$out/Atlas.dmg"
