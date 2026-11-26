#!/bin/bash
set -eu
cd "$(dirname "$0")"
out=../../output/metalfx
mkdir -p "$out"
flags=(-std=c++17 -O2 -fobjc-arc -mmacosx-version-min=26.0 -framework Foundation -framework Metal -framework MetalFX)
xcrun clang++ "${flags[@]}" -framework ImageIO -framework CoreGraphics FramePair.mm host.mm -o "$out/framegen-metalfx"
if [[ ${1:-} == --with-vapoursynth ]]; then
    include=${VAPOURSYNTH_INCLUDE:-}
    if [[ -z $include ]] && command -v vapoursynth >/dev/null; then
        include=$(vapoursynth get-include || true)
    fi
    if [[ -z $include ]] && command -v pkg-config >/dev/null; then
        include=$(pkg-config --variable=includedir vapoursynth || true)
    fi
    [[ -f "$include/VapourSynth4.h" ]] || { echo 'Set VAPOURSYNTH_INCLUDE to the directory containing VapourSynth4.h' >&2; exit 1; }
    xcrun clang++ "${flags[@]}" -I"$include" -dynamiclib FramePair.mm vs.mm -o "$out/framegen-metalfx.dylib"
fi
