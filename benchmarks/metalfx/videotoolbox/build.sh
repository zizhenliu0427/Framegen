#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
native=../../../native/metalfx
out=../../../output/metalfx-research
ffmpeg=$(brew --prefix ffmpeg)
jpeg=$(brew --prefix jpeg-turbo)
mkdir -p "$out"
flags=(-fobjc-arc -O2 -mmacosx-version-min=27.0 -framework Foundation -framework VideoToolbox -framework CoreMedia -framework CoreVideo)
xcrun clang "${flags[@]}" nv12-phases.m -o "$out/nv12-phases"
host=(-std=c++17 -I"$native/../videotoolbox" -I"$native" -I"$ffmpeg/include" -L"$ffmpeg/lib" -lswscale -lavutil -framework Metal -framework ImageIO -framework CoreGraphics "$native/../videotoolbox/VTFramePair.mm" "$native/host.mm")
xcrun clang++ "${flags[@]}" "${host[@]}" -o "$out/vt-imageio"
xcrun clang++ "${flags[@]}" "${host[@]}" -DFRAMEGEN_TURBOJPEG -I"$jpeg/include" -L"$jpeg/lib" -lturbojpeg -o "$out/vt-turbo"
