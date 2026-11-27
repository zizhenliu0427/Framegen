import subprocess
from pathlib import Path
from threading import Lock

import cv2
import numpy as np
import vapoursynth as vs


BIN = Path(__file__).resolve().parents[2] / "output/windows"


class Session:
    def __init__(self, width, height, fps):
        self.args = [str(BIN / "framegen-fsr31.exe"), str(BIN / "amd_fidelityfx_dx12.dll"),
                     str(width), str(height), str(fps), "--per-frame-reset"]
        self.lock = Lock()
        self.process = None
        self.index = -1
        self.depth = np.full((height, width), 0.9, dtype=np.float32)
        self.zero = np.zeros((height, width, 2), dtype=np.float32)
        self.estimator = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_FAST)

    def close(self):
        if self.process:
            self.process.stdin.close()
            self.process.stdout.close()
            self.process.wait()
            self.process = None

    def __del__(self):
        self.close()

    def feed(self, frame, motion, reset=False):
        child = self.process
        child.stdin.write(bytes([reset]))
        for array in (frame, motion, self.depth):
            child.stdin.write(array.data)
        child.stdin.flush()
        data = child.stdout.read(frame.nbytes)
        if len(data) != frame.nbytes:
            raise RuntimeError("FSR 3.1 worker stopped before returning a complete frame")
        return np.frombuffer(data, dtype=np.uint8).reshape(frame.shape)

    def render(self, first, current, gray=None, motion=None):
        if self.process is None:
            self.process = subprocess.Popen(self.args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            creationflags=subprocess.CREATE_NO_WINDOW)
        if first is not None:
            self.feed(first, self.zero, reset=True)
            self.previous_gray = cv2.cvtColor(first, cv2.COLOR_RGBA2GRAY)
        if gray is None:
            gray = cv2.cvtColor(current, cv2.COLOR_RGBA2GRAY)
        if motion is None:
            motion = self.estimator.calc(gray, self.previous_gray, None)
        generated = self.feed(current, motion)
        self.previous_gray = gray
        return generated

    def midpoint(self, n, frames):
        def rgba(frame):
            rgb = np.stack([np.asarray(frame[plane]) for plane in range(3)], axis=2)
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2RGBA)

        with self.lock:
            first = rgba(frames[0]) if n != self.index else None
            generated = self.render(first, rgba(frames[1]))
            self.index = n+1
            result = frames[0].copy()
            for plane in range(3):
                np.copyto(np.asarray(result[plane]), generated[:, :, plane])
            return result


class Guidance:
    def __init__(self):
        self.estimator = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_FAST)
        self.last = None

    def prepare(self, previous, current, from_id, to_id):
        gray = cv2.cvtColor(current, cv2.COLOR_RGBA2GRAY)
        if previous is not None:
            base = cv2.cvtColor(previous, cv2.COLOR_RGBA2GRAY)
        else:
            base = self.last[1] if self.last and self.last[0] == from_id else None
        self.last = to_id, gray
        return current, gray, None if base is None else self.estimator.calc(gray, base, None)


def interpolate_fsr31(clip):
    core = vs.core
    if not (BIN / "framegen-fsr31.exe").is_file() or not (BIN / "amd_fidelityfx_dx12.dll").is_file():
        raise RuntimeError("Build and install the Framegen FSR 3.1 worker first")
    if min(clip.width, clip.height) < 16:
        raise ValueError("FSR input is too small for motion estimation")
    if clip.format.bits_per_sample > 8 and clip.format.color_family != vs.RGB:
        raise ValueError("Framegen FSR 3.1 currently accepts SDR 8-bit video")
    matrix = "709" if clip.height >= 720 else "170m"
    source = core.resize.Bicubic(clip, format=vs.RGB24, **({"matrix_in_s":matrix} if clip.format.color_family == vs.YUV else {}))
    following = source[1:] + source[-1] if source.num_frames > 1 else source
    session = Session(source.width, source.height, source.fps_num / source.fps_den if source.fps_num else 30)
    def midpoint(n, f):
        if n == source.num_frames-1:
            return f[0]
        return session.midpoint(n, f)
    mids = core.std.ModifyFrame(source, clips=[source, following], selector=midpoint)
    if clip.format.color_family == vs.YUV:
        mids = core.resize.Bicubic(mids, format=clip.format.id, matrix_s=matrix)
    elif clip.format.id != vs.RGB24:
        mids = core.resize.Point(mids, format=clip.format.id)
    return core.std.Interleave([clip, mids])
