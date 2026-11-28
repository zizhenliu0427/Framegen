import base64
import ctypes
import os
import threading
from concurrent.futures import ThreadPoolExecutor, wait
from ctypes import POINTER, byref, c_char_p, c_float, c_int, c_uint, c_uint8, c_uint64, c_void_p
from functools import cache
from pathlib import Path

import av
from av.codec.hwaccel import HWAccel
from av.video.format import VideoFormat

from cuda_av import attach_frames, device_plane, device_tensor, shared_cuda, verify_layout
from vfg_video import TRANSFERS, phase_encoder, phase_packet


SOURCE = Path(__file__).resolve().parent
LIBRARIES = ("cudart64_12.dll", "NVCVImage.dll", "NVVideoEffects.dll", "nvVFXVideoFrameGeneration.dll")
FACTORS = (2, 4, 8)
MAX_WIDTH, MAX_HEIGHT = 3840, 2160
SCENE_CUT = 0.15
RGB10, PACKED_U32, CHUNKY, CUDA_MEMORY = 13, 11, 0, 1
IDLE_GPU_PRIORITY = 0


class Coding(ctypes.Structure):
    _fields_ = [(name, c_float) for name in ("kr", "kb", "yMul", "yAdd", "cMul", "cAdd", "yOut", "yOutAdd", "cOut", "cOutAdd")] + \
               [("maxCode", c_int), ("shift", c_int)]


def coding(bits, full_range, matrix):
    kr, kb = {"601":(0.299, 0.114), "709":(0.2126, 0.0722), "2020":(0.2627, 0.0593)}[matrix]
    scale = 1 << (bits - 8)
    if full_range:
        top = (1 << bits) - 1
        y_mul, y_add, c_mul, y_out, y_out_add, c_out = 1 / top, 0.0, 1 / top, top, 0.0, top
    else:
        y_mul, y_add, c_mul = 1 / (219 * scale), -16 / 219, 1 / (224 * scale)
        y_out, y_out_add, c_out = 219 * scale, 16 * scale, 224 * scale
    half = 1 << (bits - 1)
    return Coding(kr, kb, y_mul, y_add, c_mul, -half * c_mul, y_out, y_out_add, c_out, half, (1 << bits) - 1,
                  16 - bits if bits > 8 else 0)


class Image(ctypes.Structure):
    _fields_ = [("width", c_uint), ("height", c_uint), ("pitch", c_int), ("pixelFormat", c_int), ("componentType", c_int),
                ("pixelBytes", c_uint8), ("componentBytes", c_uint8), ("numComponents", c_uint8), ("planar", c_uint8),
                ("gpuMem", c_uint8), ("colorspace", c_uint8), ("reserved", c_uint8 * 2), ("pixels", c_void_p),
                ("deletePtr", c_void_p), ("deleteProc", c_void_p), ("bufferBytes", c_uint64)]


class Sdk:
    def __init__(self, folder):
        folder = Path(folder)
        self.directory = os.add_dll_directory(str(folder))
        self.libraries = [ctypes.CDLL(str(folder / name)) for name in LIBRARIES]
        image, effects = self.libraries[1], self.libraries[2]
        signatures = {
            "NvCVImage_Init": (image, [POINTER(Image), c_uint, c_uint, c_int, c_void_p, c_int, c_int, c_uint, c_uint]),
            "NvCV_GetErrorStringFromCode": (image, [c_int]),
            "NvVFX_CreateEffect": (effects, [c_char_p, POINTER(c_void_p)]), "NvVFX_DestroyEffect": (effects, [c_void_p]),
            "NvVFX_SetU32": (effects, [c_void_p, c_char_p, c_uint]), "NvVFX_SetImage": (effects, [c_void_p, c_char_p, POINTER(Image)]),
            "NvVFX_SetCudaStream": (effects, [c_void_p, c_char_p, c_void_p]), "NvVFX_Load": (effects, [c_void_p]),
            "NvVFX_Run": (effects, [c_void_p, c_int]), "NvVFX_GetVersion": (effects, [POINTER(c_uint)]),
        }
        for name, (library, argtypes) in signatures.items():
            function = getattr(library, name)
            function.argtypes = argtypes
            setattr(self, name, function)
        self.NvCV_GetErrorStringFromCode.restype = c_char_p
        self.NvVFX_DestroyEffect.restype = None

    def check(self, code, what):
        if code:
            raise RuntimeError(f"NVIDIA VFG {what}: {code} {self.NvCV_GetErrorStringFromCode(code).decode(errors='replace')}")


@cache
def sdk(folder):
    return Sdk(Path(folder) / "vfg")


@cache
def kernels():
    cuda = shared_cuda()
    module = cuda.module((SOURCE / "vfg_kernels.ptx").read_bytes())
    return {name: cuda.function(module, name) for name in
            ("yuv8_to_rgb10", "yuv16_to_rgb10", "rgb10_to_nv12", "rgb10_to_p010", "rgb10_difference")}


_probe = threading.Lock()


def ready(folder, hdr=False):
    with _probe:
        return _ready(folder, False) and (not hdr or _ready(folder, True))


@cache
def _ready(folder, hdr):
    try:
        self_test(folder, hdr)
        return True
    except Exception:
        return False


def self_test(folder, hdr):
    size, transfer = (640, 360), "pq" if hdr else None
    encoder = phase_encoder(size, False, transfer, "p010le" if hdr else "yuv420p")
    encoder.open()
    packets = []
    for serial in range(2):
        picture = av.VideoFrame(*size, "p010le" if hdr else "yuv420p")
        for plane in picture.planes:
            ctypes.memset(plane.buffer_ptr, 0x40 + serial, plane.buffer_size)
        picture.pts = serial
        picture.pict_type = av.video.frame.PictureType.I
        packets.append(base64.b64encode(phase_packet(encoder.encode(picture), True)).decode("ascii"))
    request = {"width":size[0], "height":size[1], "fullRange":False, "transfer":transfer,
               "previous":packets[0], "current":packets[1]}
    (previous, current), full_range = GpuInput(hdr).decode(request)
    with ThreadPoolExecutor(1) as executor:
        graph = GpuGraph(size, 2, GpuVideo(size, full_range, transfer), folder, executor)
        try:
            phases = [phase.result() for phase in graph.generate(previous, current, "1")]
        finally:
            graph.close()
    if not phases[0]:
        raise RuntimeError("NVIDIA VFG self-test produced no frame")


def grid(width, height):
    return ((width + 31) // 32, (height + 7) // 8)


class Generator:
    SLOTS = 3

    def __init__(self, sdk, size, factor, mode=1):
        self.sdk, self.cuda, self.kernels = sdk, shared_cuda(), kernels()
        self.size, self.factor = size, factor
        self.memory, self.events, self.streams, self.effect, self.host = [], [], [], None, None
        try:
            self.setup(mode)
        except BaseException:
            self.close()
            raise

    def setup(self, mode):
        sdk, cuda, factor, (width, height) = self.sdk, self.cuda, self.factor, self.size
        cuda.bind()
        self.streams = [cuda.stream(), cuda.stream()]
        self.model, self.prep = self.streams
        self.sources = [self.alloc(width * height * 4) for _ in range(self.SLOTS)]
        self.outputs = [self.alloc(width * height * 4) for _ in range(factor - 1)]
        self.images = {}
        for pointer in self.sources + self.outputs:
            image = Image()
            sdk.check(sdk.NvCVImage_Init(byref(image), width, height, width * 4, c_void_p(pointer), RGB10, PACKED_U32, CHUNKY,
                                       CUDA_MEMORY), "image")
            self.images[pointer] = image
        self.sum = self.alloc(8)
        self.host = cuda.host(8)
        self.decoded = self.event()
        self.converted = [self.event() for _ in range(self.SLOTS)]
        self.released = [self.event() for _ in range(self.SLOTS)]
        for event in self.released:
            cuda.record(event, self.model)
        effect = c_void_p()
        sdk.check(sdk.NvVFX_CreateEffect(b"VideoFrameGeneration", byref(effect)), "create")
        self.effect = effect
        sdk.check(sdk.NvVFX_SetCudaStream(effect, b"CudaStream", self.model), "stream")
        for name, value in (("InputWidth", width), ("InputHeight", height), ("Mode", mode),
                            ("AutomaticShotChangeDetectionEnabled", 0)):
            sdk.check(sdk.NvVFX_SetU32(effect, name.encode(), value), name)
        self.bind(0, 1, shot_change=False)
        sdk.check(sdk.NvVFX_Load(effect), "load")
        self.set_output(1)
        sdk.check(sdk.NvVFX_SetU32(effect, b"FrameMultiplier", factor), "multiplier")

    def alloc(self, size):
        pointer = self.cuda.alloc(size)
        self.memory.append(pointer)
        return pointer

    def event(self):
        event = self.cuda.event()
        self.events.append(event)
        return event

    def bind(self, previous, current, shot_change=True):
        sdk = self.sdk
        sdk.check(sdk.NvVFX_SetImage(self.effect, b"SrcImage0", byref(self.images[self.sources[previous]])), "previous")
        sdk.check(sdk.NvVFX_SetImage(self.effect, b"SrcImage1", byref(self.images[self.sources[current]])), "current")
        if shot_change:
            sdk.check(sdk.NvVFX_SetU32(self.effect, b"ShotChange", 0), "shot change")

    def set_output(self, phase):
        self.sdk.check(self.sdk.NvVFX_SetImage(self.effect, b"DstImage0", byref(self.images[self.outputs[phase - 1]])), "output")

    def convert(self, frame, code, slot, against=None):
        cuda, (width, height) = self.cuda, self.size
        cuda.record(self.decoded, None)
        cuda.wait(self.prep, self.decoded)
        cuda.wait(self.prep, self.released[slot])
        source = frame.chroma + (frame.bits // 8)
        cuda.launch(self.kernels["yuv16_to_rgb10" if frame.bits > 8 else "yuv8_to_rgb10"], grid(width, height), (32, 8), self.prep,
                    c_uint64(frame.luma), c_int(frame.luma_pitch), c_uint64(frame.chroma), c_uint64(source),
                    c_int(frame.chroma_pitch), c_int(2), c_uint64(self.sources[slot]), c_int(width), c_int(height), code)
        if against is not None:
            cuda.check(cuda.lib.cuMemsetD8Async(self.sum, 0, 8, self.prep), "cuMemsetD8Async")
            cuda.launch(self.kernels["rgb10_difference"], grid((width + 7) // 8, (height + 7) // 8), (32, 8), self.prep,
                        c_uint64(self.sources[against]), c_uint64(self.sources[slot]), c_int(width), c_int(height),
                        c_uint64(self.sum))
            cuda.check(cuda.lib.cuMemcpyDtoHAsync_v2(self.host, self.sum, 8, self.prep), "cuMemcpyDtoHAsync")
        cuda.record(self.converted[slot], self.prep)
        cuda.synchronize(self.converted[slot])
        frame.release()
        if against is None:
            return None
        samples = ((width + 7) // 8) * ((height + 7) // 8)
        return c_uint64.from_address(self.host).value / (samples * 1023)

    def run(self, previous, current, targets, code, done):
        cuda, sdk, (width, height) = self.cuda, self.sdk, self.size
        for slot in (previous, current):
            cuda.wait(self.model, self.converted[slot])
        self.bind(previous, current)
        kernel = self.kernels["rgb10_to_p010" if code.shift else "rgb10_to_nv12"]
        for phase, ((luma, pitch), event) in enumerate(zip(targets, done), 1):
            self.set_output(phase)
            sdk.check(sdk.NvVFX_SetU32(self.effect, b"FrameIndex", phase), "frame index")
            sdk.check(sdk.NvVFX_Run(self.effect, 1), "run")
            cuda.launch(kernel, grid(width // 2, height // 2), (32, 8), self.model, c_uint64(self.outputs[phase - 1]),
                        c_int(width), c_int(height), c_uint64(luma), c_int(pitch), c_uint64(luma + pitch * height),
                        c_int(pitch), code)
            cuda.record(event, self.model)
        for slot in (previous, current):
            cuda.record(self.released[slot], self.model)

    def close(self):
        cuda = self.cuda
        cuda.bind()
        for stream in self.streams:
            cuda.lib.cuStreamSynchronize(stream)
        if self.effect:
            self.sdk.NvVFX_DestroyEffect(self.effect)
        for pointer in self.memory:
            cuda.lib.cuMemFree_v2(pointer)
        for event in self.events:
            cuda.lib.cuEventDestroy_v2(event)
        if self.host:
            cuda.lib.cuMemFreeHost(c_void_p(self.host))
        for stream in self.streams:
            cuda.lib.cuStreamDestroy_v2(stream)
        self.memory, self.events, self.streams, self.effect, self.host = [], [], [], None, None


class GpuFrame:
    def __init__(self, frame, color=None):
        (self.luma, self.luma_pitch, self.bits, luma), (self.chroma, self.chroma_pitch, bits, chroma) = \
            (device_plane(plane) for plane in frame.planes)
        if bits != self.bits:
            raise ValueError("Mismatched CUDA frame planes")
        self.frame, self.capsules = frame, (luma, chroma)
        color = frame if color is None else color
        self.colorspace, self.color_range, self.color_trc = color.colorspace, color.color_range, color.color_trc

    def release(self):
        self.frame = self.capsules = None


class GpuInput:
    def __init__(self, hdr):
        self.hdr, self.decoder, self.parser, self.size = hdr, None, None, None

    def decode(self, request):
        size, full_range = (request["width"], request["height"]), request.get("fullRange")
        transfer = TRANSFERS.get(request.get("transfer")) if self.hdr else None
        if self.hdr and (transfer is None or type(full_range) is not bool):
            raise ValueError("Unsupported HDR input format")
        try:
            frames = [self.frame(request[key], size) if request.get(key) is not None else None
                      for key in ("previous", "current")]
        except Exception:
            self.decoder = self.parser = None
            raise
        if frames[1] is None:
            raise ValueError("Missing VFG input")
        if self.hdr:
            if any(frame and (frame.bits != 16 or frame.color_trc not in (2, transfer) or
                              frame.color_range not in (0, 2 if full_range else 1)) for frame in frames):
                raise ValueError("HDR input does not match the declared format")
        else:
            if any(frame and frame.bits != 8 for frame in frames):
                raise ValueError("Unsupported VFG AVC input format")
            # Chromium's Windows hardware H.264 encoder writes full-range samples without VUI colour
            # signalling, so the browser declares the range its encoder reported.
            if full_range is None:
                full_range = frames[1].color_range == 2
        return frames, full_range

    def frame(self, data, size):
        if self.decoder is None or self.size != size:
            hardware = HWAccel("cuda", options={"primary_ctx":"1"}, is_hw_owned=True)
            if self.hdr:
                # Without extradata av1_cuvid sizes its CUDA output from the pixel format set before opening.
                self.decoder = av.CodecContext.create("av1_cuvid", "r", hwaccel=hardware)
                self.decoder.format = VideoFormat("p010le", *size)
                self.decoder.flags |= av.codec.context.Flags.low_delay
                self.parser = av.CodecContext.create("av1", "r")
            else:
                self.decoder = av.CodecContext.create("h264", "r", hwaccel=hardware)
                self.decoder.thread_count = 1
            self.size = size
        payload = base64.b64decode(data, validate=True)
        if self.parser is not None:
            packets = self.parser.parse(payload)
            if len(packets) != 1:
                raise ValueError("Expected one AV1 input frame")
            packet = packets[0]
        else:
            packet = av.Packet(payload)
        frames = self.decoder.decode(packet)
        if len(frames) != 1 or (frames[0].width, frames[0].height) != size or frames[0].format.name != "cuda":
            raise ValueError("Invalid VFG input frame")
        if not self.hdr:
            verify_layout(self.decoder)
        return GpuFrame(frames[0], self.parser)


class GpuVideo:
    def __init__(self, size, full_range, transfer=None):
        self.size, self.full_range, self.transfer = size, full_range, transfer
        hdr = transfer is not None
        self.bits, self.format = (16, "p010le") if hdr else (8, "nv12")
        self.pitch = (size[0] * self.bits // 8 + 255) & ~255
        self.bytes = self.pitch * size[1] * 3 // 2
        self.coding = coding(10 if hdr else 8, full_range, "2020" if hdr else "709")
        self.encoder, self.serial = None, 0

    def picture(self, pointer):
        width, height = self.size
        planes = [device_tensor(pointer, height, width, self.pitch, self.bits),
                  device_tensor(pointer + self.pitch * height, height // 2, width, self.pitch, self.bits)]
        return av.VideoFrame.from_dlpack(planes, format=self.format)

    def encode(self, pointer, key):
        picture = self.picture(pointer)
        if self.encoder is None:
            encoder = phase_encoder(self.size, self.full_range, self.transfer, "cuda",
                                    hwaccel=HWAccel("cuda", options={"primary_ctx":"1"}))
            attach_frames(encoder, picture)
            encoder.open()
            self.encoder = encoder
        picture.pts = self.serial
        self.serial += 1
        if key:
            picture.pict_type = av.video.frame.PictureType.I
        return phase_packet(self.encoder.encode(picture), key)


@cache
def yield_gpu():
    # Edge must win GPU time slices to present at 240 Hz; mids are ready 65+ ms before they are due.
    ctypes.WinDLL("gdi32").D3DKMTSetProcessSchedulingPriorityClass(c_void_p(-1), c_int(IDLE_GPU_PRIORITY))


class GpuGraph:
    RINGS = 3

    def __init__(self, size, factor, video, folder, executor):
        yield_gpu()
        self.size, self.factor, self.video, self.executor = size, factor, video, executor
        self.last_id = self.current = None
        self.generator = Generator(sdk(folder), size, factor)
        self.rings = [[(self.generator.alloc(video.bytes), video.pitch) for _ in range(factor - 1)] for _ in range(self.RINGS)]
        self.ring_events = [[self.generator.event() for _ in range(factor - 1)] for _ in range(self.RINGS)]
        self.pending = [[] for _ in range(self.RINGS)]
        self.ring = 0
        self.codings = {}

    def input_coding(self, frame):
        hdr = self.video.transfer is not None
        matrix = "2020" if hdr else "601" if frame.colorspace in (5, 6) else "709"
        key = (matrix, self.video.full_range)
        if key not in self.codings:
            self.codings[key] = coding(10 if hdr else 8, self.video.full_range, matrix)
        return self.codings[key]

    def generate(self, previous, current, current_id):
        generator = self.generator
        if previous is not None:
            first = next(slot for slot in range(Generator.SLOTS) if slot != self.current)
            generator.convert(previous, self.input_coding(previous), first)
        elif self.current is None:
            raise ValueError("Missing previous VFG input")
        else:
            first = self.current
        second = next(slot for slot in ((first + 1) % 3, (first + 2) % 3) if slot != self.current)
        difference = generator.convert(current, self.input_coding(current), second, against=first)
        self.current, self.last_id = second, current_id
        if difference > SCENE_CUT:
            return [None] * (self.factor - 1)
        self.ring = (self.ring + 1) % self.RINGS
        wait(self.pending[self.ring])
        targets, events = self.rings[self.ring], self.ring_events[self.ring]
        generator.run(first, second, targets, self.video.coding, events)
        self.pending[self.ring] = [self.executor.submit(self.encode, pointer, event, phase == 0)
                                   for phase, ((pointer, _), event) in enumerate(zip(targets, events))]
        return list(self.pending[self.ring])

    def encode(self, pointer, event, key):
        self.generator.cuda.synchronize(event)
        return self.video.encode(pointer, key)

    def close(self):
        if self.generator:
            wait([future for futures in self.pending for future in futures])
            self.generator.close()
            self.generator = None

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass
