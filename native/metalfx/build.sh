#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
out=../../output/metalfx
mkdir -p "$out"
flags=(-std=c++17 -O2 -fobjc-arc -mmacosx-version-min=26.0 -framework Foundation -framework Metal -framework MetalFX)
xcrun clang++ "${flags[@]}" -framework ImageIO -framework CoreGraphics FramePair.mm host.mm -o "$out/framegen-metalfx"
vs=0
vt=0
for option in "$@"; do
    case "$option" in
        --with-vapoursynth) vs=1 ;;
        --with-videotoolbox) vt=1 ;;
        *) echo "Unknown option: $option" >&2; exit 2 ;;
    esac
done
if (( vs )); then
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

if (( vt )); then
    ffmpeg=$(brew --prefix ffmpeg)
    jpeg=$(brew --prefix jpeg-turbo)
    zimg=$(brew --prefix zimg)
    vt_flags=(-std=c++17 -O2 -fobjc-arc -mmacosx-version-min=26.0 -I. -I../videotoolbox
        -DFramePair=FGVideoToolboxFramePair -DFRAMEGEN_VIDEOTOOLBOX
        -I"$ffmpeg/include" -L"$ffmpeg/lib" -lswscale -lavutil
        -framework Foundation -framework CoreMedia -framework CoreVideo -framework Metal -framework VideoToolbox)
    xcrun clang++ "${vt_flags[@]}" -DFRAMEGEN_TURBOJPEG -I"$jpeg/include" -L"$jpeg/lib" -lturbojpeg \
        -I"$zimg/include" -L"$zimg/lib" -lzimg -lavcodec -lz \
        ../videotoolbox/VTFramePair.mm ../videotoolbox/HDRBridge.mm host.mm -o "$out/framegen-videotoolbox"
    if (( vs )); then
        xcrun clang++ "${vt_flags[@]}" -I"$include" -dynamiclib ../videotoolbox/VTFramePair.mm vs.mm \
            -o "$out/framegen-videotoolbox.dylib"
    fi
fi
