#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
native/metalfx/build.sh --with-vapoursynth --with-videotoolbox
out=output/metalfx
bundle="$out/Framegen.app/Contents"
resources="$bundle/Resources"
mkdir -p "$bundle"/{MacOS,Helpers,Frameworks} "$resources/native/metalfx"
cp native/metalfx/desktop/Info.plist "$bundle/"
cp "$out"/{framegen-metalfx,framegen-videotoolbox} "$bundle/Helpers/"
cp "$out"/{framegen-metalfx,framegen-videotoolbox}.dylib "$bundle/Frameworks/"
cp native/mpv-auto.lua "$resources/native/"
cp native/metalfx/{mpv.vpy,play-mpv.sh,register-edge.py} "$resources/native/metalfx/"
iconset="$out/Framegen.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" docs/logo512.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
    sips -z "$((size*2))" "$((size*2))" docs/logo512.png --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/Framegen.icns"
xcrun swiftc -O -parse-as-library -target "$(uname -m)-apple-macosx26.0" native/metalfx/desktop/*.swift -o "$bundle/MacOS/Framegen"
codesign --force --sign - "$bundle"/Helpers/framegen-* "$bundle"/Frameworks/*.dylib
codesign --force --sign - "$out/Framegen.app"
codesign --verify --deep --strict "$out/Framegen.app"
echo "$out/Framegen.app"
