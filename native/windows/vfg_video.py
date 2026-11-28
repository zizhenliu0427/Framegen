import base64
from fractions import Fraction
from functools import cache

import av
import numpy as np


TRANSFERS = {"pq":16, "hlg":18}


def samples(plane, dtype=np.uint8):
    dtype = np.dtype(dtype)
    return np.ndarray((plane.height, plane.width), dtype, buffer=plane, strides=(plane.line_size, dtype.itemsize))


@cache
def hdr_supported():
    if not {"libdav1d", "av1_nvenc"} <= av.codecs_available:
        return False
    try:
        VfgVideo((256, 144), False, "pq")
        return True
    except Exception:
        return False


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


class HdrInput:
    def __init__(self):
        self.decoder = None

    def decode(self, request):
        size, full_range = (request["width"], request["height"]), request.get("fullRange")
        transfer = TRANSFERS.get(request.get("transfer"))
        if transfer is None or type(full_range) is not bool:
            raise ValueError("Unsupported HDR input format")
        try:
            frames = [self.frame(request[key], size, transfer, full_range) if request.get(key) is not None else None
                      for key in ("previous", "current")]
        except Exception:
            self.decoder = None
            raise
        if frames[1] is None:
            raise ValueError("Missing HDR input")
        return frames, full_range

    def frame(self, data, size, transfer, full_range):
        if self.decoder is None:
            self.decoder = av.CodecContext.create("libdav1d", "r")
            self.decoder.options = {"max_frame_delay":"1"}
        frames = self.decoder.decode(av.Packet(base64.b64decode(data, validate=True)))
        if len(frames) != 1 or (frames[0].width, frames[0].height) != size or frames[0].format.name != "yuv420p10le":
            raise ValueError("Invalid HDR input frame")
        frame = frames[0]
        if frame.color_trc not in (2, transfer) or frame.color_range not in (0, 2 if full_range else 1):
            raise ValueError("HDR input does not match the declared format")
        return frame


def phase_encoder(size, full_range, transfer, pix_fmt, **options):
    hdr = transfer is not None
    encoder = av.CodecContext.create("av1_nvenc" if hdr else "h264_nvenc", "w", **options)
    encoder.width, encoder.height = size
    encoder.pix_fmt = pix_fmt
    encoder.time_base = Fraction(1, 120)
    encoder.framerate = Fraction(120)
    encoder.color_range = 2 if full_range else 1
    encoder.colorspace, encoder.color_trc, encoder.color_primaries = phase_color(transfer)
    encoder.options = {"preset":"p2", "tune":"ull", "rc":"constqp", "bf":"0", "zerolatency":"1", "forced-idr":"1",
                       "delay":"0", **({"qp":"40"} if hdr else {"qp":"16", "profile":"baseline"})}
    return encoder


def phase_color(transfer):
    return (9, TRANSFERS[transfer], 9) if transfer is not None else (1, 13, 1)


def phase_packet(packets, key):
    if len(packets) != 1 or (key and not packets[0].is_keyframe):
        raise ValueError("VFG encoder did not return the requested phase")
    return bytes(packets[0])


class VfgVideo:
    def __init__(self, size, full_range, transfer=None):
        self.size = size
        self.full_range = full_range
        self.transfer = transfer
        self.serial = 0
        hdr = transfer is not None
        self.format, self.dtype = ("p010le", np.uint16) if hdr else ("yuv420p", np.uint8)
        color = phase_color(transfer)
        self.props = {"_Matrix":color[0], "_Transfer":color[1], "_Primaries":color[2],
                      "_Range":int(full_range), "_ColorRange":0 if full_range else 1}
        self.encoder = phase_encoder(size, full_range, transfer, self.format)
        self.encoder.open()

    def supply(self, target, source):
        for index, plane in enumerate(source.planes):
            np.copyto(np.asarray(target[index]), samples(plane, self.dtype))
        target.props.update(self.props)

    def packet(self, source, key):
        picture = av.VideoFrame(*self.size, self.format)
        with source:
            if self.transfer is None:
                for index, plane in enumerate(picture.planes):
                    np.copyto(samples(plane), np.asarray(source[index]))
            else:
                np.left_shift(np.asarray(source[0]), 6, out=samples(picture.planes[0], np.uint16))
                chroma = picture.planes[1]
                interleaved = np.ndarray((chroma.height, chroma.width, 2), np.uint16, buffer=chroma, strides=(chroma.line_size, 4, 2))
                for index in (1, 2):
                    np.left_shift(np.asarray(source[index]), 6, out=interleaved[:, :, index - 1])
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
        return phase_packet(self.encoder.encode(picture), key)
