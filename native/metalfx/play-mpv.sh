#!/bin/bash
set -eu
backend=metalfx
while [[ $# -gt 0 ]]; do
    case "$1" in
        --videotoolbox) backend=videotoolbox ;;
        --metalfx) backend=metalfx ;;
        --auto) export FRAMEGEN_METALFX_FACTOR=auto ;;
        --2x|--4x) export FRAMEGEN_METALFX_FACTOR=${1:2:1} ;;
        --720p) export FRAMEGEN_METALFX_WORK_HEIGHT=720 ;;
        --1080p) export FRAMEGEN_METALFX_WORK_HEIGHT=1080 ;;
        --native) export FRAMEGEN_METALFX_WORK_HEIGHT=0 ;;
        *) break ;;
    esac
    shift
done
root=$(cd "$(dirname "$0")/../.." && pwd)
export FRAMEGEN_MAC_BACKEND="$backend"
out="${FRAMEGEN_MAC_FILTER_DIR:-$root/output/metalfx}"
export FRAMEGEN_METALFX_FILTER="$out/framegen-$backend.dylib"
[[ -f $FRAMEGEN_METALFX_FILTER ]] || { echo "Missing filter: $FRAMEGEN_METALFX_FILTER" >&2; exit 1; }
if [[ -z ${VSSCRIPT_PATH:-} ]] && command -v vapoursynth >/dev/null; then
    export VSSCRIPT_PATH=$(vapoursynth get-vsscript)
fi
if [[ ${FRAMEGEN_METALFX_FACTOR:-auto} == auto || $backend == videotoolbox ]]; then
    export FRAMEGEN_MPV_SCRIPT="$root/native/metalfx/mpv.vpy"
    export FRAMEGEN_MPV_WORK_HEIGHT="${FRAMEGEN_METALFX_WORK_HEIGHT:-1080}"
    if [[ $backend == videotoolbox && $FRAMEGEN_MPV_WORK_HEIGHT == 0 ]]; then
        export FRAMEGEN_MPV_WORK_HEIGHT=1080
    fi
    export FRAMEGEN_MPV_MAX_FACTOR=4
    exec mpv --script="$root/native/mpv-auto.lua" "$@"
fi
exec mpv --vf-add="vapoursynth=[$root/native/metalfx/mpv.vpy]:8:4" "$@"
