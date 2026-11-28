import ctypes
from ctypes import POINTER, byref, c_char_p, c_float, c_int, c_int32, c_int64, c_size_t, c_uint, c_uint8, c_uint16, c_uint64, c_void_p, wintypes
from functools import cache
from pathlib import Path

import av


class CudaError(RuntimeError):
    pass


class Cuda:
    BLOCKING_SYNC = 4

    def __init__(self, device=0):
        self.lib = lib = ctypes.WinDLL("nvcuda.dll")
        signatures = {
            "cuMemAlloc_v2": [POINTER(c_uint64), c_size_t], "cuMemFree_v2": [c_uint64],
            "cuMemAllocHost_v2": [POINTER(c_void_p), c_size_t], "cuMemFreeHost": [c_void_p],
            "cuMemcpyDtoHAsync_v2": [c_void_p, c_uint64, c_size_t, c_void_p],
            "cuMemsetD8Async": [c_uint64, c_uint8, c_size_t, c_void_p],
            "cuLaunchKernel": [c_void_p, c_uint, c_uint, c_uint, c_uint, c_uint, c_uint, c_uint, c_void_p, POINTER(c_void_p), c_void_p],
            "cuStreamCreate": [POINTER(c_void_p), c_uint], "cuStreamDestroy_v2": [c_void_p],
            "cuStreamSynchronize": [c_void_p], "cuStreamWaitEvent": [c_void_p, c_void_p, c_uint],
            "cuEventCreate": [POINTER(c_void_p), c_uint], "cuEventDestroy_v2": [c_void_p],
            "cuEventRecord": [c_void_p, c_void_p], "cuEventSynchronize": [c_void_p],
            "cuModuleLoadData": [POINTER(c_void_p), c_char_p], "cuModuleUnload": [c_void_p],
            "cuModuleGetFunction": [POINTER(c_void_p), c_void_p, c_char_p], "cuCtxSetCurrent": [c_void_p],
            "cuGetErrorString": [c_int, POINTER(c_char_p)],
        }
        for name, argtypes in signatures.items():
            getattr(lib, name).argtypes = argtypes
        self.check(lib.cuInit(0), "cuInit")
        self.device = c_int()
        self.check(lib.cuDeviceGet(byref(self.device), device), "cuDeviceGet")
        # FFmpeg only shares the primary context when it was created with blocking synchronisation.
        flags, active = c_uint(), c_int()
        self.check(lib.cuDevicePrimaryCtxGetState(self.device, byref(flags), byref(active)), "cuDevicePrimaryCtxGetState")
        if not active.value and flags.value != self.BLOCKING_SYNC:
            self.check(lib.cuDevicePrimaryCtxSetFlags_v2(self.device, self.BLOCKING_SYNC), "cuDevicePrimaryCtxSetFlags")
        self.context = c_void_p()
        self.check(lib.cuDevicePrimaryCtxRetain(byref(self.context), self.device), "cuDevicePrimaryCtxRetain")
        self.bind()

    def check(self, code, what):
        if code:
            text = c_char_p()
            self.lib.cuGetErrorString(code, byref(text))
            raise CudaError(f"{what}: CUDA error {code} {text.value.decode() if text.value else ''}".rstrip())

    def bind(self):
        self.check(self.lib.cuCtxSetCurrent(self.context), "cuCtxSetCurrent")

    def stream(self):
        stream = c_void_p()
        self.check(self.lib.cuStreamCreate(byref(stream), 1), "cuStreamCreate")
        return stream

    def event(self):
        event = c_void_p()
        self.check(self.lib.cuEventCreate(byref(event), 2), "cuEventCreate")
        return event

    def alloc(self, size):
        pointer = c_uint64()
        self.check(self.lib.cuMemAlloc_v2(byref(pointer), size), "cuMemAlloc")
        return pointer.value

    def host(self, size):
        pointer = c_void_p()
        self.check(self.lib.cuMemAllocHost_v2(byref(pointer), size), "cuMemAllocHost")
        return pointer.value

    def record(self, event, stream):
        self.check(self.lib.cuEventRecord(event, stream), "cuEventRecord")

    def wait(self, stream, event):
        self.check(self.lib.cuStreamWaitEvent(stream, event, 0), "cuStreamWaitEvent")

    def synchronize(self, event):
        self.check(self.lib.cuEventSynchronize(event), "cuEventSynchronize")

    def module(self, ptx):
        module = c_void_p()
        self.check(self.lib.cuModuleLoadData(byref(module), c_char_p(ptx + b"\0")), "cuModuleLoadData")
        return module

    def function(self, module, name):
        function = c_void_p()
        self.check(self.lib.cuModuleGetFunction(byref(function), module, name.encode()), f"cuModuleGetFunction {name}")
        return function

    def launch(self, function, grid, block, stream, *args):
        params = (c_void_p * len(args))(*[ctypes.cast(byref(arg), c_void_p) for arg in args])
        self.check(self.lib.cuLaunchKernel(function, grid[0], grid[1], 1, block[0], block[1], 1, 0, stream, params, None),
                   "cuLaunchKernel")


@cache
def shared_cuda():
    return Cuda()


class DLTensor(ctypes.Structure):
    _fields_ = [("data", c_void_p), ("device_type", c_int32), ("device_id", c_int32), ("ndim", c_int32),
                ("code", c_uint8), ("bits", c_uint8), ("lanes", c_uint16), ("shape", POINTER(c_int64)),
                ("strides", POINTER(c_int64)), ("byte_offset", c_uint64)]


DELETER = ctypes.CFUNCTYPE(None, c_void_p)


class DLManagedTensor(ctypes.Structure):
    _fields_ = [("tensor", DLTensor), ("manager", c_void_p), ("deleter", DELETER)]


_new_capsule = ctypes.pythonapi.PyCapsule_New
_new_capsule.restype = ctypes.py_object
_new_capsule.argtypes = [c_void_p, c_char_p, c_void_p]
_capsule_pointer = ctypes.pythonapi.PyCapsule_GetPointer
_capsule_pointer.restype = c_void_p
_capsule_pointer.argtypes = [ctypes.py_object, c_char_p]
_live_tensors = {}


@DELETER
def _release_tensor(address):
    _live_tensors.pop(address, None)


def device_tensor(pointer, rows, columns, pitch, bits):
    shape = (c_int64 * 2)(rows, columns)
    strides = (c_int64 * 2)(pitch * 8 // bits, 1)
    managed = DLManagedTensor()
    managed.tensor = DLTensor(pointer, 2, 0, 2, 1, bits, 1, shape, strides, 0)
    managed.deleter = _release_tensor
    address = ctypes.addressof(managed)
    _live_tensors[address] = (managed, shape, strides)
    return _new_capsule(address, b"dltensor", None)


def device_plane(plane):
    capsule = plane.__dlpack__()
    tensor = DLTensor.from_address(_capsule_pointer(capsule, b"dltensor"))
    if tensor.device_type != 2 or not tensor.strides:
        raise ValueError("Decoded plane is not pitched CUDA memory")
    return tensor.data + tensor.byte_offset, tensor.strides[0] * tensor.bits // 8, tensor.bits, capsule


# PyAV 17 does not expose hw_frames_ctx on encoders, which NVENC needs for CUDA input. The pointer is written
# into AVCodecContext after locating the hw_device_ctx field by its AVClass and checking the field before it.
_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel.GetCurrentProcess.restype = wintypes.HANDLE
_kernel.ReadProcessMemory.argtypes = [wintypes.HANDLE, c_void_p, c_void_p, c_size_t, POINTER(c_size_t)]
_process = _kernel.GetCurrentProcess()
_OBJECT_POINTER = 24


@cache
def _avutil():
    library = ctypes.CDLL(str(next((Path(av.__file__).parent.parent / "av.libs").glob("avutil-*.dll"))))
    library.av_buffer_ref.restype = c_void_p
    library.av_buffer_ref.argtypes = [c_void_p]
    return library


def _read(address, size):
    buffer = ctypes.create_string_buffer(size)
    done = c_size_t()
    if not address or not _kernel.ReadProcessMemory(_process, c_void_p(address), buffer, size, byref(done)) or done.value != size:
        return None
    return buffer.raw


def _word(address):
    raw = _read(address, 8)
    return None if raw is None else int.from_bytes(raw, "little")


def _class_name(context):
    av_class = _word(context)
    name = _word(av_class) if av_class else None
    raw = _read(name, 32) if name else None
    return raw.split(b"\0", 1)[0].decode(errors="replace") if raw else None


def _buffer_class(ref):
    data = _word(ref + 8) if ref else None
    return _class_name(data) if data else None


def _find_buffer(struct, size, name):
    for offset in range(0, size, 8):
        value = _word(struct + offset)
        if value and _buffer_class(value) == name:
            return offset
    return None


_layout = {}


def _device_slot(codec):
    context = _word(id(codec) + _OBJECT_POINTER)
    if _class_name(context) != "AVCodecContext":
        raise RuntimeError("Unexpected PyAV codec context layout")
    device = _find_buffer(context, 2048, "AVHWDeviceContext")
    if device is None:
        raise RuntimeError("Codec has no CUDA device context")
    return context, device


def verify_layout(decoder):
    if "device" not in _layout:
        context, device = _device_slot(decoder)
        if _buffer_class(_word(context + device - 8)) != "AVHWFramesContext":
            raise RuntimeError("hw_frames_ctx does not precede hw_device_ctx")
        _layout["device"] = device


def attach_frames(encoder, frame):
    context, device = _device_slot(encoder)
    if _layout.get("device") != device:
        raise RuntimeError("Unverified AVCodecContext layout")
    picture = _word(id(frame) + _OBJECT_POINTER)
    frames = _find_buffer(picture, 512, "AVHWFramesContext")
    if frames is None:
        raise RuntimeError("CUDA frame has no frames context")
    slot = context + device - 8
    if _word(slot) != 0:
        raise RuntimeError("Encoder already has a frames context")
    ref = _avutil().av_buffer_ref(c_void_p(_word(picture + frames)))
    if not ref:
        raise MemoryError("av_buffer_ref failed")
    c_uint64.from_address(slot).value = ref
