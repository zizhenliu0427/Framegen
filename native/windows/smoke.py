import base64
import io
import json
import struct
import subprocess
import sys
import threading
from fractions import Fraction
from pathlib import Path


output = Path(__file__).resolve().parents[2] / "output/windows"
sys.path.insert(0, str(output / "packages"))
from PIL import Image, ImageChops, ImageStat
import numpy as np


def post(process, message):
    data = json.dumps(message).encode()
    process.stdin.write(struct.pack("<I", len(data)) + data)
    process.stdin.flush()


def request(process, message):
    post(process, message)
    return receive(process, message.get("factor", 1))


def receive(process, factor):
    parts = [[] for _ in range(factor-1)]
    while True:
        header = process.stdout.read(4)
        if len(header) != 4:
            raise RuntimeError("Native host exited before replying")
        length, = struct.unpack("<I", header)
        assert 0 < length <= 1024 * 1024
        reply = json.loads(process.stdout.read(length))
        if "error" in reply:
            raise RuntimeError(reply["error"])
        if "chunk" in reply:
            parts[reply["phase"]].append(reply["chunk"])
            continue
        if "parts" in reply:
            assert reply["parts"] == len(parts)
            frames = ["".join(p) if p else None for p in parts]
            return {"jpeg":frames[0]} if len(frames) == 1 else {"phases":frames}
        return reply


class Avc:
    def __init__(self, size):
        import av
        self.av = av
        self.encoder = av.CodecContext.create("h264_nvenc", "w")
        self.encoder.width, self.encoder.height = size
        self.encoder.pix_fmt = "yuv420p"
        self.encoder.time_base = Fraction(1, 60)
        self.encoder.options = {"preset":"p2", "tune":"ull", "rc":"constqp", "qp":"18", "profile":"baseline",
                                "bf":"0", "zerolatency":"1", "forced-idr":"1", "delay":"0"}
        self.encoder.open()
        self.serial = 0

    def encode(self, image):
        frame = self.av.VideoFrame.from_image(image).reformat(format="yuv420p", dst_colorspace="ITU709", dst_color_range="JPEG")
        frame.pts, self.serial = self.serial, self.serial + 1
        frame.pict_type = self.av.video.frame.PictureType.I
        packets = self.encoder.encode(frame)
        assert len(packets) == 1
        return base64.b64encode(bytes(packets[0])).decode()

    def decode(self, phases):
        decoder = self.av.CodecContext.create("h264", "r")
        decoder.flags = self.av.codec.context.Flags.low_delay
        images = []
        for packet in phases:
            if packet is None:
                images.append(None)
                continue
            frames = decoder.decode(self.av.Packet(base64.b64decode(packet)))
            assert len(frames) == 1
            frame = frames[0]
            images.append(frame.reformat(format="rgb24", src_colorspace="ITU709", dst_color_range="JPEG",
                                         src_color_range="JPEG" if frame.color_range == 2 else "MPEG").to_image())
        return images


class Av1Hdr:
    def __init__(self, size, transfer="pq", full_range=False):
        import av
        self.av, self.size = av, size
        self.color_range = 2 if full_range else 1
        self.transfer = {"pq":16, "hlg":18}[transfer]
        self.black, self.span = (0, 1023) if full_range else (64, 876)
        self.encoder = av.CodecContext.create("av1_nvenc", "w")
        self.encoder.width, self.encoder.height = size
        self.encoder.pix_fmt = "p010le"
        self.encoder.time_base = Fraction(1, 60)
        self.encoder.color_range, self.encoder.colorspace, self.encoder.color_trc, self.encoder.color_primaries = self.color_range, 9, self.transfer, 9
        self.encoder.options = {"preset":"p2", "tune":"ull", "rc":"constqp", "qp":"20", "bf":"0", "zerolatency":"1",
                                "forced-idr":"1", "delay":"0"}
        self.encoder.open()
        self.serial = 0

    def encode(self, image):
        frame = self.av.VideoFrame(*self.size, "yuv420p10le")
        luma = (self.black + np.asarray(image.convert("L"), np.uint32) * self.span // 255).astype(np.uint16)
        for index, plane in enumerate(frame.planes):
            view = np.ndarray((plane.height, plane.width), np.uint16, buffer=plane, strides=(plane.line_size, 2))
            view[:] = luma if index == 0 else 512
        frame = frame.reformat(format="p010le")
        frame.pts, self.serial = self.serial, self.serial + 1
        frame.pict_type = self.av.video.frame.PictureType.I
        packets = self.encoder.encode(frame)
        assert len(packets) == 1
        return base64.b64encode(bytes(packets[0])).decode()

    def decode(self, phases):
        decoder = self.av.CodecContext.create("libdav1d", "r")
        decoder.options = {"max_frame_delay":"1"}
        images = []
        for packet in phases:
            if packet is None:
                images.append(None)
                continue
            frames = decoder.decode(self.av.Packet(base64.b64decode(packet)))
            assert len(frames) == 1
            frame = frames[0]
            assert (frame.format.name, frame.color_range, frame.colorspace, frame.color_trc, frame.color_primaries) == ("yuv420p10le", self.color_range, 9, self.transfer, 9)
            plane = frame.planes[0]
            luma = np.ndarray((plane.height, plane.width), np.uint16, buffer=plane, strides=(plane.line_size, 2))
            images.append(Image.fromarray(((luma.astype(np.int32) - self.black) * 255 // self.span).clip(0, 255).astype(np.uint8)).convert("RGB"))
        return images


def main():
    size = (640, 360)
    pixels = np.random.default_rng(42).normal(128, 24, (36, 64)).clip(0, 255).astype(np.uint8)
    texture = Image.fromarray(pixels).resize(size, Image.Resampling.BICUBIC).convert("RGB")
    def image(index):
        return ImageChops.offset(texture, 12 * index, 4 * index)
    stages = (("winVFG", 4, "jpeg"), ("winVFG", 4, "vfg-avc"), ("winVFG", 8, "vfg-avc"), ("winDLSS", 4, "jpeg"), ("winDLSS", 4, "vfg-avc"),
              ("winFSR", 2, "jpeg"), ("winFSR", 2, "vfg-avc"), ("winVFG", 4, "av1-hdr"), ("winVFG", 8, "av1-hdr"),
              ("winVFG", 8, "av1-hdr", "hlg"), ("winDLSS", 4, "av1-hdr"))
    for method, factor, encoding, *variant in (stage for stage in stages if not sys.argv[1:] or stage[2] in sys.argv[1:]):
        transfer = variant[0] if variant else "pq"
        full_range = transfer == "hlg"
        with subprocess.Popen([output / "framegen-windows.exe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                probe = request(process, {"op": "probe", "provider": method})
                assert factor in probe["factors"]
                if encoding == "vfg-avc":
                    assert probe.get("vfgAvc")
                    avc = Avc(size)
                if encoding == "av1-hdr":
                    assert probe.get("hdrAv1")
                    avc = Av1Hdr(size, transfer, full_range)
                video = encoding in ("vfg-avc", "av1-hdr")
                samples, spreads, messages = [], [], []
                def encode(index):
                    if video:
                        return avc.encode(image(index))
                    blob = io.BytesIO()
                    image(index).save(blob, "JPEG", quality=92)
                    return base64.b64encode(blob.getvalue()).decode()
                for first in (0, 1, 2, 7):
                    message = {"op": "mid", "encoding": encoding, "width": size[0], "height": size[1],
                               "seconds": 1/30, "factor": factor, "from": str(first), "to": str(first+1),
                               "current": encode(first+1)}
                    if encoding == "vfg-avc":
                        message.update(jpegParts=True, fullRange=True)
                    if encoding == "av1-hdr":
                        message.update(jpegParts=True, fullRange=full_range, transfer=transfer)
                    if first in (0, 7):
                        message["previous"] = encode(first)
                    messages.append(message)
                if video:
                    threading.Thread(target=lambda: [post(process, message) for message in messages]).start()
                for first, message in zip((0, 1, 2, 7), messages):
                    reply = receive(process, factor) if video else request(process, message)
                    phases = [reply["jpeg"]] if factor == 2 else reply["phases"]
                    assert len(phases) == factor-1
                    if video:
                        frames = avc.decode(phases)
                    else:
                        frames = [Image.open(io.BytesIO(base64.b64decode(p))).convert("RGB") if p else None for p in phases]
                    closest = []
                    for frame in frames:
                        if frame is None:
                            closest.append(-1)
                            continue
                        assert frame.size == size
                        scores = []
                        for index in range(factor+1):
                            target = ImageChops.offset(image(first), 12*index//factor, 4*index//factor)
                            diff = ImageChops.difference(frame, target).crop((24, 24, 616, 336))
                            scores.append(sum(ImageStat.Stat(diff).mean)/3)
                        closest.append(scores.index(min(scores)))
                        spreads.append(ImageStat.Stat(frame.crop((24, 24, 616, 336))).stddev[1] / ImageStat.Stat(image(first).crop((24, 24, 616, 336))).stddev[1])
                    samples.append(closest)
                spread = round(sum(spreads) / len(spreads), 3)
                print(method, encoding, *variant, "closest source-timeline slots", samples, "contrast ratio", spread, flush=True)
                assert samples == [list(range(1, factor))] * len(samples), "Incorrect or held interpolation phase"
                assert 0.9 < spread < 1.06, "Interpolated frames changed the source range"
                if full_range:
                    try:
                        request(process, {**messages[-1], "fullRange":False})
                    except RuntimeError as error:
                        assert "declared format" in str(error)
                    else:
                        raise AssertionError("Accepted a conflicting HDR range declaration")
            finally:
                process.stdin.close()


if __name__ == "__main__":
    main()
