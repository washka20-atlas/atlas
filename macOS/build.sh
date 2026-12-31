#!/bin/bash
set -euo pipefail
umask 022

src=$(cd "$(dirname "$0")" && pwd -P)
root=$(dirname "$src")
mkdir -p "${1:?Укажите папку сборки}"
out=$(cd "$1" && pwd -P)
case "$out/" in
    /Applications/*|"$HOME/Applications/"*) echo 'Используйте отдельную папку сборки.' >&2; exit 1 ;;
esac
app="$out/Атлас.app"
if [[ -L "$app" || ( -e "$app" && ! -f "$app/Contents/MacOS/atlas-core" ) ]]; then
    echo 'Укажите пустую папку. По этому пути уже находится другая сборка.' >&2
    exit 1
fi
python=${ATLAS_PYTHON:-python3}
stage=$(mktemp -d "$out/.atlas-build.XXXXXXXX")
cleanup() {
    if [[ -d "$stage/previous.app" && ! -e "$app" ]]; then mv "$stage/previous.app" "$app"; fi
    rm -rf "$stage"
}
trap cleanup EXIT

export MACOSX_DEPLOYMENT_TARGET=14.0
export PYINSTALLER_CONFIG_DIR="$stage/cache"
export PYTHONDONTWRITEBYTECODE=1
export GOCACHE="${GOCACHE:-$stage/go-cache}"
export CLANG_MODULE_CACHE_PATH="$stage/module-cache"
export ATLAS_COMPONENT_BUILD=1
if [[ "${ATLAS_PLUGIN_DEV:-0}" == 1 || ( "${ATLAS_TESTING:-0}" == 1 && "${ATLAS_BUNDLED_FIXTURE:-0}" == 1 ) ]]; then
    export ATLAS_COMPONENT_BUILD=0
fi
cd "$root"
"$python" -m PyInstaller --clean --log-level WARN --noconfirm \
    --distpath "$stage" --workpath "$stage/work" "$src/Atlas.spec"
bundle="$stage/Атлас.app"
bin="$bundle/Contents/MacOS"
resources="$bundle/Contents/Resources"
if [[ "$ATLAS_COMPONENT_BUILD" == 1 ]]; then
    mkdir -p "$bin" "$resources" "$bundle/Contents/Frameworks" "$stage/desktop" "$stage/team"
    mv "$stage/atlas-host" "$stage/desktop/MacOS"
    assets="$stage/desktop/Resources/ROOT"
    net="$stage/team"
    host="$stage/desktop/MacOS/atlas-host"
    cp "$src/Atlas.icns" "$resources/"
    cp "$root"/ui/atlas-{light,dark}.png "$resources/"
else
    assets="$resources/ROOT"
    host="$bin/atlas-host"
    net="$bin"
fi
mkdir -p "$assets/ui"
cp "$root"/{index.html,library.html,library.js,library.css} "$assets/"
for resource in "$root"/ui/*.{js,css,png,ttf,LICENSE}; do
    [[ -f "$resource" && ! -L "$resource" ]] || { echo "Недоступен ресурс $resource" >&2; exit 1; }
    cp "$resource" "$assets/ui/"
done
git archive --format=tar HEAD examples workspace | tar -xf - -C "$assets"
cp "$root/examples/live.html" "$assets/examples/live.html"
cp "$src/Info.plist" "$bundle/Contents/Info.plist"
plutil -replace SUFeedURL -string "https://github.com/washka20-atlas/atlas/releases/latest/download/atlas-$(uname -m).xml" "$bundle/Contents/Info.plist"
"$src/sparkle.sh" "$stage/sparkle"
ditto --noextattr --norsrc "$stage/sparkle/Sparkle.framework" "$bundle/Contents/Frameworks/Sparkle.framework"
cp "$src/ReleaseNotes.json" "$resources/"
cp "$stage/sparkle/LICENSE" "$resources/Sparkle.LICENSE"
mkdir -p "$resources"/{en,ru}.lproj
cat > "$resources/en.lproj/InfoPlist.strings" <<'EN'
"CFBundleName" = "Atlas";
"CFBundleDisplayName" = "Atlas";
"NSLocalNetworkUsageDescription" = "Connect directly to another Mac in the selected shared project.";
EN
cat > "$resources/ru.lproj/InfoPlist.strings" <<'RU'
"CFBundleName" = "Атлас";
"CFBundleDisplayName" = "Атлас";
"NSLocalNetworkUsageDescription" = "Прямой обмен с другим Mac в выбранном общем проекте.";
RU
CGO_ENABLED=0 go build -C server -mod=readonly -trimpath -buildvcs=false -o "$net/atlas-sync" ./cmd/atlas-sync
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$stage/rust-target}"
# Rust panic locations can embed the build account and absolute dependency paths.
if [[ -n "${RUSTFLAGS:-}" && -z "${CARGO_ENCODED_RUSTFLAGS:-}" ]]; then
    CARGO_ENCODED_RUSTFLAGS="${RUSTFLAGS// /$'\x1f'}"
fi
export CARGO_ENCODED_RUSTFLAGS="${CARGO_ENCODED_RUSTFLAGS:+$CARGO_ENCODED_RUSTFLAGS$'\x1f'}--remap-path-prefix=$HOME=/build/home"$'\x1f'"--remap-path-prefix=$root=/build/atlas"
cargo build --locked --release --manifest-path internet/Cargo.toml
install -m 755 "$CARGO_TARGET_DIR/release/atlas-internet" "$net/atlas-internet"
core_options=(--locked --release --manifest-path core/Cargo.toml)
plugins_dir="${ATLAS_PLUGINS_DIR-$src/BundledPlugins}"
if [[ -z "${ATLAS_PLUGINS_DIR+x}" && "${ATLAS_PLUGIN_DEV:-0}" == 1 ]]; then
    plugins_dir="$root/../atlas-plugins/dist"
fi
# Pin the bytes actually included in this bundle, never an inherited digest.
cp "$src/BundledPlugins/"*.LICENSE "$resources/"
for name in artifacts canvas library discussions tasks assistants backups notifications tools lessons diagnostics team; do
    key=$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')
    package_var="ATLAS_${key}_PACKAGE"
    hash_var="ATLAS_${key}_HASH"
    unset "$hash_var"
    [[ "$ATLAS_COMPONENT_BUILD" == 0 ]] || continue
    file="atlas.$name.atlasplugin"
    if [[ -z "${ATLAS_PLUGINS_DIR+x}" && "${ATLAS_PLUGIN_DEV:-0}" != 1 && -f "$src/WorkspaceSDK/$file" ]]; then
        package="${!package_var-$src/WorkspaceSDK/$file}"
    else
        package="${!package_var-${plugins_dir:+$plugins_dir/$file}}"
    fi
    [[ -n "$package" ]] || continue
    if [[ ! -f "$package" || -L "$package" ]]; then
        echo "Недоступен пакет $file" >&2
        exit 1
    fi
    install -m 644 "$package" "$resources/$file"
    hash=$(shasum -a 256 "$resources/$file" | cut -d' ' -f1)
    export "$hash_var=$hash"
done
unset ATLAS_COMPONENTS_DIGEST
# The optional desktop component carries the SDK runtime and the four section manifests.
sdk_dest="$resources"
if [[ "$ATLAS_COMPONENT_BUILD" == 1 ]]; then sdk_dest="$stage/desktop/Resources"; fi
install -m 644 "$src/WorkspaceSDK/AtlasPluginHost.js" "$sdk_dest/"
for name in projects inbox screens boards; do
    key=$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')
    file="atlas.$name.atlasplugin"
    install -m 644 "$src/WorkspaceSDK/$file" "$sdk_dest/"
    hash=$(shasum -a 256 "$sdk_dest/$file" | cut -d' ' -f1)
    export "ATLAS_${key}_HASH=$hash"
done
for executable in "$host" "$net/atlas-sync" "$net/atlas-internet"; do
    xcrun lipo "$executable" -verify_arch "$(uname -m)"
    codesign --force --sign - --timestamp=none "$executable"
done
if [[ "$ATLAS_COMPONENT_BUILD" == 1 ]]; then
    while IFS='=' read -r name value; do
        [[ "$name" == ATLAS_PLUGIN_PUBLIC_KEY || "$name" == ATLAS_CATALOG_PUBLIC_KEY ]]
        [[ "$value" =~ ^[0-9a-f]{64}$ ]]
        export "$name=$value"
    done < "$src/publisher-keys.txt"
    mkdir "$stage/downloads"
    "$python" -B "$src/components.py" "$stage/desktop" "$stage/team" "$stage/downloads" "$(uname -m)"
    cp "$stage/downloads/Components.json" "$resources/"
    ATLAS_COMPONENTS_DIGEST=$(shasum -a 256 "$resources/Components.json" | cut -d' ' -f1)
    export ATLAS_COMPONENTS_DIGEST
fi
if [[ "${ATLAS_PLUGIN_DEV:-0}" == 1 ]]; then
    core_options+=(--features plugin-dev)
    touch "$resources/AtlasPluginDevelopment"
fi
cargo build "${core_options[@]}"
install -m 755 "$CARGO_TARGET_DIR/release/atlas-core" "$bin/atlas-core"
xcrun --sdk macosx swiftc -swift-version 5 -O -module-cache-path "$stage/module-cache" \
    -target "$(uname -m)-apple-macos14.0" -framework AppKit -framework WebKit -framework UserNotifications \
    -F "$bundle/Contents/Frameworks" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
    "$src/main.swift" "$src/Updates.swift" "$src/Recovery.swift" "$src/Components.swift" "$src/Plugins.swift" "$src/PluginManager.swift" \
    "$src/Artifacts.swift" "$src/PluginUpdates.swift" "$src/PluginBridge.swift" "$src/WorkspacePlugins.swift" -o "$bin/Atlas"

plutil -lint "$bundle/Contents/Info.plist" "$resources"/{en,ru}.lproj/InfoPlist.strings
roots=("$bundle/Contents")
if [[ "$ATLAS_COMPONENT_BUILD" == 1 ]]; then roots+=("$stage/desktop" "$stage/team"); fi
find "${roots[@]}" -type f \( -name '*.dylib' -o -name '*.so' -o -name Python \
    -o -name Atlas -o -name atlas-core -o -name atlas-host -o -name atlas-sync -o -name atlas-internet \) -print0 |
    xargs -0 xcrun otool -arch "$(uname -m)" -l |
    awk '
        /^\// {path=$0}
        $1=="cmd" {legacy=($2=="LC_VERSION_MIN_MACOSX")}
        $1=="minos" || (legacy && $1=="version") {
            split($2, v, "[.]"); n++
            if (v[1]>14 || (v[1]==14 && (v[2]>0 || v[3]>0))) {
                print path, "требует macOS", $2 > "/dev/stderr"; bad=1
            }
        }
        END {if (bad || n<4) exit 1; print "Совместимых заголовков Mach-O:", n}
    '
xcrun lipo "$bin/atlas-core" -verify_arch "$(uname -m)"
codesign --force --sign - --timestamp=none "$bin/atlas-core"
codesign --force --sign - --timestamp=none "$bundle"
codesign --verify --deep --strict "$bundle"
if [[ -d "$app" ]]; then mv "$app" "$stage/previous.app"; fi
if [[ "$ATLAS_COMPONENT_BUILD" == 1 ]]; then
    mv "$stage/downloads/"*.tar.gz "$out/"
fi
mv "$bundle" "$app"
printf '%s\n' "$app"
