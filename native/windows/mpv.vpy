import os
import sys
from pathlib import Path
import vapoursynth as vs

sys.path.insert(0, str(Path(os.environ["FRAMEGEN_WINDOWS_DIR"]).resolve()))
sys.path.insert(0, str(Path(os.environ["FRAMEGEN_WINDOWS_DIR"]).resolve().parents[1] / "output/windows/packages"))
from providers import interpolate

if globals().get("user_data"):
    factor, short = map(int, user_data.split("x"))
else:
    factor, short = int(os.environ["FRAMEGEN_FACTOR"]), 0
source = video_in
if short and min(source.width, source.height) > short:
    scale = short / min(source.width, source.height)
    align_w, align_h = 1 << source.format.subsampling_w, 1 << source.format.subsampling_h
    source = vs.core.resize.Bicubic(source, width=max(1, round(source.width*scale/align_w))*align_w,
                                   height=max(1, round(source.height*scale/align_h))*align_h)
output = interpolate(source, os.environ["FRAMEGEN_PROVIDER"], factor)
if source is not video_in:
    mids = [vs.core.std.SelectEvery(output, factor, i) for i in range(1, factor)]
    output = vs.core.std.Interleave([video_in] + [vs.core.resize.Bicubic(mid, width=video_in.width, height=video_in.height)
                                                   for mid in mids])
timeline = vs.core.std.Interleave([video_in] * factor)
vs.core.std.CopyFrameProps(output, timeline, props=["_DurationNum", "_DurationDen"]).set_output()
