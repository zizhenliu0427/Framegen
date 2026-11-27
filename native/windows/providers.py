import os
from pathlib import Path

import vapoursynth as vs


PROVIDERS = {
    "winDLSS": ("vdlssg", "DLSS-G", (2, 4)),
    "winVFG": ("vvfg", "NVIDIA VFG", (2, 4)),
    "winFSR": (None, "FSR 3.1", (2,)),
}
EXPERIMENTAL_FACTORS = {"winVFG": (8,)}


def load_provider(method, folder):
    if method == "winFSR":
        from fsr31 import BIN, interpolate_fsr31
        if not all((BIN / name).is_file() for name in ("framegen-fsr31.exe", "amd_fidelityfx_dx12.dll")):
            raise RuntimeError("Build and install the Framegen FSR 3.1 worker first")
        return interpolate_fsr31
    namespace, _, _ = PROVIDERS[method]
    core = vs.core
    if not hasattr(core, namespace):
        core.std.LoadPlugin(path=str((Path(folder) / (namespace + ".dll")).resolve(strict=True)))
    return getattr(core, namespace).FrameGen


def supported_factors(method, folder):
    provider = load_provider(method, folder)
    factors = PROVIDERS[method][2]
    for factor in EXPERIMENTAL_FACTORS.get(method, ()):
        try:
            provider(vs.core.std.BlankClip(format=vs.YUV420P8, width=64, height=64, length=2), multi=factor)
        except vs.Error:
            continue
        factors += (factor,)
    return factors


def interpolate(clip, method, factor, folder=None):
    if method not in PROVIDERS or factor not in PROVIDERS[method][2] + EXPERIMENTAL_FACTORS.get(method, ()):
        raise ValueError(f"Unsupported interpolation setting: {method} {factor}x")
    if clip.format is None:
        raise ValueError("A constant source format is required")
    provider = load_provider(method, folder or os.environ.get("FRAMEGEN_VS_PLUGINS"))
    if method == "winFSR":
        return provider(clip)
    original_format = clip.format.id
    if clip.format.color_family == vs.RGB and original_format != vs.RGBS:
        clip = vs.core.resize.Point(clip, format=vs.RGBS)
    generated = provider(clip, multi=factor)
    return generated if generated.format.id == original_format else vs.core.resize.Point(generated, format=original_format)
