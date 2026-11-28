import base64
import ctypes
import io
import json
import math
import os
import queue
import struct
import sys
import threading
from concurrent.futures import Future, ThreadPoolExecutor, wait
from importlib.util import find_spec
from fractions import Fraction
from functools import partial
from pathlib import Path


SOURCE = Path(__file__).resolve().parent
CONFIG_DIR = Path(sys.argv[1]).resolve() if __name__ == "__main__" else SOURCE.parents[1] / "output/windows"
sys.path.insert(0, str(SOURCE))
sys.path.insert(0, str(CONFIG_DIR / "packages"))
from PIL import Image
import vapoursynth as vs
from providers import PROVIDERS, interpolate, supported_factors

PACKETS = ThreadPoolExecutor(1)


def gpu_vfg(folder, hdr=False):
    if not find_spec("av"):
        return False
    try:
        import nvvfx
    except (ImportError, OSError):
        return False
    return nvvfx.ready(folder, hdr)


def input_image(encoded, encoding, size):
    data = base64.b64decode(encoded, validate=True)
    if encoding == "rgba":
        if len(data) != size[0] * size[1] * 4:
            raise ValueError("Incorrect RGBA size")
        return Image.frombytes("RGBA", size, data).convert("RGB")
    with Image.open(io.BytesIO(data), formats=["JPEG"]) as image:
        if image.size != size:
            raise ValueError("Incorrect JPEG dimensions")
        return image.convert("RGB")


def put_plane(frame, plane, data):
    width, height = frame.width, frame.height
    address = frame.get_write_ptr(plane).value
    stride = frame.get_stride(plane)
    if stride == width:
        ctypes.memmove(address, data, len(data))
    else:
        for row in range(height):
            ctypes.memmove(address + row * stride, data[row*width:(row+1)*width], width)


class Graph:
    def __init__(self, size, factor, seconds, method, folder, video=None):
        self.size, self.factor = size, factor
        self.video = video
        self.index = 0
        self.last_id = None
        self.frames = {}
        rate = Fraction(1 / seconds).limit_denominator(1001)
        core = vs.core
        blank = core.std.BlankClip(width=size[0], height=size[1], length=1 << 24,
                                   fpsnum=rate.numerator, fpsden=rate.denominator,
                                   format=(vs.YUV420P10 if video.transfer else vs.YUV420P8) if video else vs.RGB24)
        frames = self.frames

        def supply(n, f):
            result = f.copy()
            if video:
                video.supply(result, frames[n])
            else:
                for plane, data in enumerate(frames[n]):
                    put_plane(result, plane, data)
            return result

        source = core.std.ModifyFrame(blank, clips=blank, selector=supply)
        yuv = source if video else core.resize.Point(source, format=vs.YUV444P8, matrix_s="709", range_s="limited")
        self.output = interpolate(yuv, method, factor, folder)
        if not video:
            self.output = core.resize.Point(self.output, format=vs.RGB24, matrix_in_s="709", range_in_s="limited")

    def generate(self, previous, current, current_id):
        if previous is not None and self.last_id is not None:
            self.index += 2
            self.frames.clear()
        index = self.index
        if previous is not None:
            self.frames[index] = previous if self.video else [plane.tobytes() for plane in previous.split()]
        self.frames[index + 1] = current if self.video else [plane.tobytes() for plane in current.split()]
        images = []
        key = True
        try:
            for offset in range(1, self.factor):
                frame = self.output.get_frame(index * self.factor + offset)
                if frame.props.get("_DLSSGFallback", 0) or frame.props.get("_DLSSGSceneCut", 0):
                    frame.close()
                    images.append(None)
                elif self.video:
                    images.append(PACKETS.submit(self.video.packet, frame, key))
                    key = False
                else:
                    with frame:
                        planes = [Image.frombytes("L", self.size, bytes(frame[plane])) for plane in range(3)]
                    images.append(Image.merge("RGB", planes))
        except BaseException:
            wait([image for image in images if isinstance(image, Future)])
            raise
        self.frames.pop(index - 1, None)
        self.index += 1
        self.last_id = current_id
        return images


def jpeg_reply(images):
    for quality in (92, 82, 72, 60, 48, 32, 20, 10, 4):
        encoded = []
        for image in images:
            if image is None:
                encoded.append(None)
                continue
            blob = io.BytesIO()
            image.save(blob, "JPEG", quality=quality)
            encoded.append(base64.b64encode(blob.getvalue()).decode("ascii"))
        if sum(len(data) for data in encoded if data) < 1048500:
            return {"jpeg": encoded[0]} if len(images) == 1 else {"phases": encoded}
    raise ValueError("Native reply exceeds 1 MiB")


def write_message(pipe, message):
    payload = json.dumps(message, separators=(",", ":")).encode()
    pipe.write(struct.pack("<I", len(payload)) + payload)
    pipe.flush()


def write_jpeg_parts(pipe, images):
    for phase, image in enumerate(images):
        if isinstance(image, Future):
            image = image.result()
        if image is None:
            continue
        if isinstance(image, bytes):
            data = base64.b64encode(image).decode("ascii")
        else:
            buf = io.BytesIO()
            image.save(buf, "JPEG", quality=94, subsampling=1)
            data = base64.b64encode(buf.getbuffer()).decode("ascii")
        for i in range(0, len(data), 960000):
            write_message(pipe, {"phase":phase, "chunk":data[i:i+960000]})
    return {"parts":len(images)}


class Replies:
    def __init__(self, pipe):
        self.pipe, self.queue = pipe, queue.Queue()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def put(self, reply):
        self.queue.put(reply)

    def run(self):
        while (reply := self.queue.get()) is not None:
            if callable(reply):
                try:
                    reply = reply(self.pipe)
                except Exception as error:
                    reply = {"error": str(error)[:2000]}
            write_message(self.pipe, reply)

    def close(self):
        self.queue.put(None)
        self.thread.join()


class FsrPair:
    def __init__(self, size, seconds, video=None):
        from fsr31 import Session
        self.session = Session(*size, 1/seconds)
        self.size, self.factor, self.video, self.last_id = size, 2, video, None

    def generate(self, previous, current, current_id):
        import numpy as np
        if self.video:
            frame = self.session.render(previous, *current)
            self.last_id = current_id
            return [PACKETS.submit(self.video.image, frame, True)]
        first = np.asarray(previous.convert("RGBA")) if previous is not None else None
        frame = self.session.render(first, np.asarray(current.convert("RGBA")))
        self.last_id = current_id
        return [Image.fromarray(frame).convert("RGB")]


def read_requests(stdin, requests, folder):
    video = hdr = guidance = None
    fsr = gpu = False
    try:
        while header := stdin.read(4):
            if len(header) != 4:
                break
            length, = struct.unpack("<I", header)
            if not 0 < length <= 12 * 1024 * 1024:
                break
            request = inputs = None
            try:
                request = json.loads(stdin.read(length))
                if type(request) is dict and request.get("op") == "probe":
                    fsr, guidance = request.get("provider") == "winFSR", None
                    if gpu != (request.get("provider") == "winVFG" and gpu_vfg(folder)):
                        gpu, video, hdr = not gpu, None, None
                if type(request) is dict and request.get("op") == "mid" and request.get("encoding") == "av1-hdr" and not fsr:
                    if hdr is None:
                        if gpu:
                            from nvvfx import GpuInput
                            hdr = GpuInput(True)
                        else:
                            from vfg_video import HdrInput
                            hdr = HdrInput()
                    inputs = hdr.decode(request)
                elif type(request) is dict and request.get("op") == "mid" and request.get("encoding") == "vfg-avc":
                    if video is None:
                        if gpu:
                            from nvvfx import GpuInput
                            video = GpuInput(False)
                        else:
                            from vfg_video import VfgInput
                            video = VfgInput()
                    inputs = video.decode(request) if gpu else video.decode(request, rgba=fsr)
                    if fsr:
                        if guidance is None:
                            from fsr31 import Guidance
                            guidance = Guidance()
                        (sent, current), full_range = inputs
                        inputs = (sent, guidance.prepare(sent, current, request.get("from"), request.get("to"))), full_range
            except Exception as error:
                inputs = error
            requests.put((request, inputs))
    finally:
        requests.put(None)


def serve():
    config = json.loads((CONFIG_DIR / "host-config.json").read_text(encoding="utf-8-sig"))
    graph = method = factors = None
    gpu = False
    native_out = Replies(os.fdopen(os.dup(sys.stdout.fileno()), "wb"))
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    # A pending synchronous read on the standard input pipe blocks GetFileType on that handle, which the
    # CRT start-up of a DLL loaded later (the FSR runtime) calls, so the reader owns a private copy.
    native_in = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
    os.dup2(os.open(os.devnull, os.O_RDONLY), sys.stdin.fileno())
    requests = queue.Queue(2)
    threading.Thread(target=read_requests, args=(native_in, requests, config["plugins"]), daemon=True).start()
    while (item := requests.get()) is not None:
        request, inputs = item
        try:
            if request is None:
                raise inputs
            if request.get("op") == "probe":
                method = factors = graph = None
                gpu = request["provider"] == "winVFG" and gpu_vfg(config["plugins"])
                if gpu:
                    from nvvfx import FACTORS, GpuGraph, GpuVideo
                    factors = FACTORS
                else:
                    factors = supported_factors(request["provider"], config["plugins"])
                method = request["provider"]
                label = PROVIDERS[method][1]
                reply = {"device": label, "version": 2, "factors": factors, "maxShortSide":2160 if gpu else 1080, "jpegParts":True}
                if gpu:
                    reply["resizable"] = True
                if find_spec("av"):
                    reply["vfgAvc"] = True
                    if gpu:
                        if gpu_vfg(config["plugins"], hdr=True):
                            reply["hdrAv1"] = True
                    elif method != "winFSR":
                        from vfg_video import hdr_supported
                        if hdr_supported():
                            reply["hdrAv1"] = True
            elif request.get("op") == "mid" and method:
                width, height, factor = (request[k] for k in ("width", "height", "factor"))
                encoding, seconds = request["encoding"], request["seconds"]
                avc = encoding in ("vfg-avc", "av1-hdr")
                side, area = (3840, 3840*2160) if gpu and avc else (1920, 1920*1080)
                if (any(type(n) is not int for n in (width, height, factor)) or min(width, height) < 1
                    or max(width, height) > side or width*height > area or factor not in factors
                    or encoding not in ("jpeg", "rgba", "vfg-avc", "av1-hdr") or not math.isfinite(seconds) or not 0.001 <= seconds <= 10
                    or (encoding == "rgba" and (width*height > 640*360 or factor != 2))):
                    raise ValueError("Unsupported frame specification")
                size = (width, height)
                transfer = request.get("transfer") if encoding == "av1-hdr" else None
                if avc and (not request.get("jpegParts") or width%2 or height%2
                            or request.get("fullRange") not in (None, True, False)):
                    raise ValueError("Unsupported VFG transport")
                if encoding == "av1-hdr" and (method == "winFSR" or transfer not in ("pq", "hlg")
                                              or type(request.get("fullRange")) is not bool):
                    raise ValueError("Unsupported HDR transport")
                if isinstance(inputs, ImportError):
                    graph = None
                    native_out.put({"vfgAvcUnavailable":True})
                    continue
                if isinstance(inputs, Exception):
                    raise inputs
                (sent, current), full_range = inputs if avc else ((None, None), None)
                previous = None
                rebuild = (not graph or graph.size != size or graph.factor != factor or bool(getattr(graph, "video", None)) != avc
                           or (avc and (graph.video.full_range != full_range or graph.video.transfer != transfer)))
                if rebuild or graph.last_id != request["from"]:
                    if rebuild:
                        graph = None
                        codec = None
                        try:
                            if avc and gpu:
                                graph = GpuGraph(size, factor, GpuVideo(size, full_range, transfer), config["plugins"], PACKETS)
                            elif avc:
                                from vfg_video import VfgVideo
                                codec = VfgVideo(size, full_range, transfer)
                        except (ImportError, RuntimeError, ValueError, OSError):
                            native_out.put({"vfgAvcUnavailable":True})
                            continue
                        if not graph:
                            graph = FsrPair(size, seconds, codec) if method == "winFSR" else Graph(size, factor, seconds, method, config["plugins"], codec)
                    previous = sent if avc else input_image(request["previous"], encoding, size)
                    if previous is None:
                        raise ValueError("Missing previous VFG AVC input")
                if not avc:
                    current = input_image(request["current"], encoding, size)
                images = graph.generate(previous, current, request["to"])
                if encoding != "rgba":
                    reply = partial(write_jpeg_parts, images=images) if request.get("jpegParts") is True else jpeg_reply(images)
                else:
                    reply = {"rgb": base64.b64encode(images[0].tobytes()).decode("ascii") if images[0] else None}
            else:
                raise ValueError("Unknown operation or missing probe")
        except Exception as error:
            graph = None
            reply = {"error": str(error)[:2000]}
        native_out.put(reply)
    native_out.close()


if __name__ == "__main__":
    serve()
