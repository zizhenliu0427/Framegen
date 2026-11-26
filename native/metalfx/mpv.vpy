from pathlib import Path
import os
import vapoursynth as vs

core = vs.core
library = os.environ.get('FRAMEGEN_METALFX_FILTER') or str(
    Path(__file__).resolve().parents[2] / 'output/metalfx/framegen-metalfx.dylib')
if not hasattr(core, 'framegenfx'):
    core.std.LoadPlugin(path=library)
source = video_in
if source.format is None or source.format.bits_per_sample != 8:
    raise ValueError('Framegen MetalFX currently accepts 8-bit SDR video')
if globals().get('user_data'):
    factor, work_height = map(int, user_data.split('x'))
else:
    factor = int(os.environ.get('FRAMEGEN_METALFX_FACTOR', '2'))
    work_height = int(os.environ.get('FRAMEGEN_METALFX_WORK_HEIGHT', '0'))
if factor not in (2, 4):
    raise ValueError('Framegen MetalFX factor must be 2 or 4')
if not 0 <= work_height <= max(source.width, source.height, 1080):
    raise ValueError('Invalid MetalFX work size')
scale = min(1, work_height / min(source.width, source.height)) if work_height else 1
width, height = max(1, round(source.width * scale)), max(1, round(source.height * scale))
conversion = {} if source.format.color_family == vs.RGB else {'matrix_in_s': '709' if source.height >= 720 else '170m'}
rgb = core.resize.Bicubic(source, width=width, height=height, format=vs.RGB24, **conversion)
if factor == 2:
    phases = [core.framegenfx.Midpoint(rgb)]
else:
    generated = core.framegenfx.Interpolate4x(rgb)
    phases = [core.std.SelectEvery(generated, 4, offset) for offset in (1, 2, 3)]

format_id = source.format.id if source.format.color_family == vs.YUV else vs.YUV444P8
render = dict(width=source.width, height=source.height, format=format_id, matrix_s='709', range_s='limited')
original = source if source.format.color_family == vs.YUV else core.resize.Bicubic(source, **render)
core.std.Interleave([original, *(core.resize.Bilinear(phase, **render) for phase in phases)]).set_output()
