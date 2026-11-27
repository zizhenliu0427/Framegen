from pathlib import Path
from fractions import Fraction
import os
import vapoursynth as vs

core = vs.core
library = os.environ.get('FRAMEGEN_METALFX_FILTER') or str(
    Path(__file__).resolve().parents[2] / 'output/metalfx/framegen-metalfx.dylib')
namespace = 'framegenvt' if os.environ.get('FRAMEGEN_MAC_BACKEND') == 'videotoolbox' else 'framegenfx'
if not hasattr(core, namespace):
    core.std.LoadPlugin(path=library)
backend = getattr(core, namespace)
source = video_in
hdr = None
if globals().get('user_data'):
    setting, *color = user_data.split('/')
    factor, work_height = map(int, setting.split('x'))
    if color:
        hdr, levels, chromaloc = color
else:
    factor = int(os.environ.get('FRAMEGEN_METALFX_FACTOR', '2'))
    work_height = int(os.environ.get('FRAMEGEN_METALFX_WORK_HEIGHT', '0'))
if hdr:
    if (namespace != 'framegenvt' or hdr not in ('pq', 'hlg') or levels not in ('limited', 'full')
            or not source.format or source.format.color_family != vs.YUV or source.format.bits_per_sample < 10):
        raise ValueError('VideoToolbox HDR needs 10-bit or higher BT.2020 PQ or HLG YUV input')
elif not source.format or source.format.bits_per_sample != 8:
    raise ValueError('Select VideoToolbox for 10-bit BT.2020 PQ or HLG video')
if factor not in (2, 4):
    raise ValueError('Framegen MetalFX factor must be 2 or 4')
if not 0 <= work_height <= max(source.width, source.height, 1080):
    raise ValueError('Invalid MetalFX work size')
scale = min(1, work_height / min(source.width, source.height)) if work_height else 1
if namespace == 'framegenvt':
    scale = min(scale, 1920 / max(source.width, source.height), 1080 / min(source.width, source.height))
width, height = max(1, round(source.width * scale)), max(1, round(source.height * scale))
if hdr:
    transfer = 16 if hdr == 'pq' else 18
    rgb = core.resize.Bicubic(source, width=width, height=height, format=vs.RGBH,
                             matrix_in=9, primaries_in=9, transfer_in=transfer, range_in_s=levels,
                             primaries=9, transfer=8, nominal_luminance=100)
    render = dict(width=source.width, height=source.height, format=source.format.id, matrix=9,
                  primaries=9, transfer=transfer, range_s=levels, chromaloc=int(chromaloc), nominal_luminance=100)
    original = source
else:
    conversion = {} if source.format.color_family == vs.RGB else {'matrix_in_s': '709' if source.height >= 720 else '170m'}
    rgb = core.resize.Bicubic(source, width=width, height=height, format=vs.RGB24, **conversion)
    format_id = source.format.id if source.format.color_family == vs.YUV else vs.YUV444P8
    render = dict(width=source.width, height=source.height, format=format_id, matrix_s='709', range_s='limited')
    original = source if source.format.color_family == vs.YUV else core.resize.Bicubic(source, **render)
if factor == 2:
    phases = [backend.Midpoint(rgb)]
else:
    generated = backend.Interpolate4x(rgb)
    phases = [core.std.SelectEvery(generated, 4, offset) for offset in (1, 2, 3)]

interpolated = core.std.Interleave([original, *(core.resize.Bilinear(phase, **render) for phase in phases)])
if hdr:
    frame_rate = globals().get('container_fps') or 30
    rate = Fraction(frame_rate if frame_rate > 0 else 30).limit_denominator(1000000)
    timed = core.std.AssumeFPS(original, fpsnum=rate.numerator, fpsden=rate.denominator)
    held = core.std.Interleave([timed] * factor)
    timing = core.std.Interleave([original] * factor, modify_duration=False)

    def output_for_duration(n, f):
        if f.props.get('_DurationNum', 0) > 0 and f.props.get('_DurationDen', 0) > 0:
            return interpolated
        return held

    core.std.FrameEval(interpolated, eval=output_for_duration, prop_src=timing,
                       clip_src=[interpolated, held]).set_output()
else:
    interpolated.set_output()
