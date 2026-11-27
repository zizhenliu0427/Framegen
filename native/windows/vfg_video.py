import base64
from fractions import Fraction

import av
import numpy as np


def samples(plane):
    return np.ndarray((plane.height, plane.width), np.uint8, buffer=plane, strides=(plane.line_size, 1))


class VfgInput:
    def __init__(self):
        self.decoder = None

    def decode(self, request, rgba=False):
        size, full_range = (request["width"], request["height"]), request.get("fullRange")
        try:
            frames = [self.frame(request[key], size) if request.get(key) is not None else None
                      for key in ("previous", "current")]
        except Exception:
            self.decoder = None
            raise
        if frames[1] is None:
            raise ValueError("Missing VFG AVC input")
        # Chromium's Windows hardware H.264 encoder writes full-range samples without VUI colour
        # signalling, so the browser declares the range its encoder reported.
        if full_range is None:
            full_range = frames[1].color_range == 2
        source_range = "JPEG" if full_range else "MPEG"
        frames = [frame and frame.reformat(format="rgba" if rgba else "yuv420p", dst_colorspace="ITU709",
                                           src_colorspace="ITU601" if frame.colorspace in (5, 6) else "ITU709",
                                           src_color_range=source_range, dst_color_range="JPEG" if rgba else source_range)
                  for frame in frames]
        if rgba:
            frames = [frame and np.ascontiguousarray(frame.to_ndarray()) for frame in frames]
        return frames, full_range

    def frame(self, data, size):
        if self.decoder is None:
            self.decoder = av.CodecContext.create("h264", "r")
            self.decoder.thread_count = 1
            self.decoder.options = {"max_pixels":str(1920 * 1088)}
        frames = self.decoder.decode(av.Packet(base64.b64decode(data, validate=True)))
        if len(frames) != 1 or (frames[0].width, frames[0].height) != size:
            raise ValueError("Invalid VFG AVC input dimensions")
        return frames[0]


class VfgVideo:
    def __init__(self, size, full_range):
        self.size = size
        self.full_range = full_range
        self.serial = 0
        self.encoder = av.CodecContext.create("h264_nvenc", "w")
        self.encoder.width, self.encoder.height = self.size
        self.encoder.pix_fmt = "yuv420p"
        self.encoder.time_base = Fraction(1, 120)
        self.encoder.framerate = Fraction(120)
        self.encoder.color_range = 2 if self.full_range else 1
        self.encoder.colorspace = 1
        self.encoder.color_trc = 13
        self.encoder.color_primaries = 1
        self.encoder.options = {"preset":"p2", "tune":"ull", "rc":"constqp", "qp":"16",
                                "profile":"baseline", "bf":"0", "zerolatency":"1", "forced-idr":"1", "delay":"0"}
        self.encoder.open()

    def supply(self, target, source):
        for index, plane in enumerate(source.planes):
            np.copyto(np.asarray(target[index]), samples(plane))
        target.props.update({"_Matrix":1, "_Range":int(self.full_range), "_ColorRange":0 if self.full_range else 1,
                             "_Transfer":13, "_Primaries":1})

    def packet(self, source, key):
        picture = av.VideoFrame(*self.size, "yuv420p")
        with source:
            for index, plane in enumerate(picture.planes):
                np.copyto(samples(plane), np.asarray(source[index]))
        return self.encode(picture, key)

    def image(self, rgba, key):
        picture = av.VideoFrame.from_ndarray(rgba, format="rgba").reformat(
            format="yuv420p", dst_colorspace="ITU709", dst_color_range="JPEG" if self.full_range else "MPEG")
        return self.encode(picture, key)

    def encode(self, picture, key):
        picture.pts = self.serial
        self.serial += 1
        if key:
            picture.pict_type = av.video.frame.PictureType.I
        packets = self.encoder.encode(picture)
        if len(packets) != 1 or (key and not packets[0].is_keyframe):
            raise ValueError("VFG encoder did not return the requested phase")
        return bytes(packets[0])
