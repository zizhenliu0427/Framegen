"""Probe FlyHigh's one-iteration, first-pair midpoint maps on Apple Silicon.

Python 3.12, coremltools 9, numpy, macOS 14.4+ and FFmpeg. The public model
weights stay in extension/engine. --work is for compiled experiment artifacts.
"""

import argparse
import hashlib
import json
import platform
import subprocess
import time
from collections import Counter
from pathlib import Path

import coremltools as ct
import numpy as np
from coremltools.converters.mil import Builder as mb
from coremltools.converters.mil.mil import types
from coremltools.models.compute_plan import MLComputePlan

ASSETS = Path(__file__).resolve().parents[2] / "extension/engine"
F16 = np.float16


def channel_slice(x, start, end):
    _, _, h, w = x.shape
    return mb.slice_by_size(x=x, begin=[0, start, 0, 0], size=[1, end - start, h, w])


def neighborhood(x, radius, replicate):
    """One convolution collects all shifted pixels, in upstream SAD channel order."""
    span = 2 * radius + 1
    filters = np.eye(span**2, dtype=F16).reshape(span**2, 1, span, span)
    if replicate:
        x = mb.pad(x=x, pad=[radius] * 4, mode="replicate", constant_val=F16(0))
    return mb.conv(x=x, weight=filters, pad_type="valid" if replicate else "same")


def sad(a, b, radius):
    diff = mb.abs(x=mb.sub(x=a, y=neighborhood(b, radius, True)))
    return mb.avg_pool(
        x=diff, kernel_sizes=[3, 3], strides=[1, 1], pad_type="same", exclude_padding_from_average=False
    )


def warp(x, flow, coordinates):
    _, _, h, w = x.shape
    dtype = F16 if coordinates == "fp16" else np.float32
    grid = np.stack(np.meshgrid(np.arange(w), np.arange(h)), axis=-1)[None].astype(dtype)
    delta = mb.transpose(x=flow, perm=[0, 2, 3, 1])
    if coordinates == "fp32":
        delta = mb.cast(x=delta, dtype="fp32")
    return mb.resample(
        x=x,
        coordinates=mb.add(x=grid, y=delta),
        sampling_mode="bilinear",
        padding_mode="border",
        padding_value=F16(0),
        coordinates_mode="unnormalized",
        align_corners=True,
    )


def convex(x, logits):
    _, channels, h, w = x.shape
    prob = mb.softmax(x=mb.reshape(x=logits, shape=[1, 9, 4, h, w]), axis=1)
    pieces = []
    for c in range(channels):
        patch = neighborhood(channel_slice(x, c, c + 1), 1, False)
        weighted = mb.mul(x=mb.expand_dims(x=patch, axes=[2]), y=prob)
        pieces.append(mb.reduce_sum(x=weighted, axes=[1]))
    return mb.pixel_shuffle(x=mb.concat(values=pieces, axis=1), upscale_factor=2)


def build_maps(width, height, coordinates):
    spec = json.loads((ASSETS / "graph.json").read_text())["ops"]
    manifest = json.loads((ASSETS / "flyhighfg.json").read_text())["tensors"]
    blob = np.fromfile(ASSETS / "flyhighfg.bin", dtype="<f2")
    live_channels = {}

    def weight(name):
        item = manifest[name]
        return blob[item["offset"] : item["offset"] + int(np.prod(item["shape"]))].reshape(item["shape"])

    def execute(op, env):
        kind = op["op"]
        if kind == "repeat":
            for sub in op["body"]:
                execute(sub, env)
            return
        if kind == "render_pix" or op["out"][0] in ("aq", "bq"):
            return
        args = [env[k] for k in op["in"]]
        x = args[0]
        if kind in ("conv", "conv2d"):
            weights = [weight(key) for key in op["w"]]
            if op["in"][0] in live_channels:
                weights[0] = weights[0][:, live_channels[op["in"][0]]].copy()
            y = mb.conv(
                x=x,
                weight=weights[0],
                bias=weights[1],
                strides=[op.get("stride", 1)] * 2,
                pad_type="custom",
                pad=[1] * 4,
            )
            if kind == "conv":
                y = mb.prelu(x=y, alpha=weights[2])
        elif kind == "add":
            y = mb.add(x=x, y=args[1])
        elif kind == "mul":
            y = mb.mul(x=x, y=args[1])
        elif kind == "concat":
            if op["out"][0] in ("cin", "fx"):
                # In this K=1 first-pair probe these constant input planes are exactly zero.
                # Keeping them in the concat moved the SAD channels on this Mac's NE plan.
                keep = [not isinstance(v, np.ndarray) for v in args]
                live_channels[op["out"][0]] = np.repeat(keep, [v.shape[1] for v in args])
                args = [v for v, live in zip(args, keep) if live]
            y = mb.concat(values=args, axis=1)
        elif kind in ("zeros", "zeros_like"):
            y = np.zeros((1, op.get("ch", x.shape[1]), *x.shape[2:]), dtype=F16)
        elif kind == "slice":
            y = channel_slice(x, op["a"], op["b"])
        elif kind == "scale":
            y = mb.mul(x=x, y=F16(op["factor"]))
        elif kind == "avgpool":
            y = mb.avg_pool(x=x, kernel_sizes=[op["k"]] * 2, strides=[op["k"]] * 2, pad_type="valid")
        elif kind in ("luma", "luma_grad"):
            coeff = np.array([0.114, 0.587, 0.299], dtype=F16).reshape(1, 3, 1, 1)
            y = mb.conv(x=x, weight=coeff)
            if kind == "luma_grad":
                h, w = y.shape[-2:]
                edges = mb.pad(x=y, pad=[0, 1, 0, 1], mode="replicate", constant_val=F16(0))

                def gradient(dy, dx):
                    neighbor = mb.slice_by_size(x=edges, begin=[0, 0, dy, dx], size=[1, 1, h, w])
                    return mb.abs(x=mb.sub(x=neighbor, y=y))

                y = mb.add(x=gradient(1, 0), y=gradient(0, 1))
        elif kind == "sad_volume":
            y = sad(x, args[1], op["radius"])
        elif kind == "warp":
            y = warp(x, args[1], coordinates)
        elif kind == "interpolate":
            y = mb.upsample_bilinear(
                x=x, scale_factor_height=op["scale"], scale_factor_width=op["scale"], align_corners=False
            )
        elif kind in ("copy", "mul_t"):
            y = x  # At t=0.5 both flow multipliers equal 1.
        elif kind == "film_mlp":
            w1, b1, w2, b2 = [weight(key).astype(np.float32) for key in op["w"]]
            y = (w2 @ np.maximum(w1[:, 0] * 0.5 + b1, 0) + b2).astype(F16).reshape(1, -1, 1, 1)
        elif kind == "film_modulate":
            scale, offset = np.split(args[1], 2, axis=1)
            y = mb.add(x=mb.mul(x=x, y=(1 + scale)), y=offset)
        elif kind == "neg":
            y = mb.mul(x=x, y=F16(-1))
        elif kind == "convex_upsample":
            logits = mb.conv(x=x, weight=weight("up.w.weight"), bias=weight("up.w.bias"), pad_type="same")
            y = convex(args[1], logits)
        elif kind == "blend_weights":
            probs = mb.softmax(x=x, axis=1)
            shared = mb.mul(x=channel_slice(probs, 2, 3), y=F16(0.5))
            for i, name in enumerate(op["out"]):
                env[name] = mb.add(x=channel_slice(probs, i, i + 1), y=shared)
            return
        elif kind == "affine_out":
            y = mb.tanh(x=mb.mul(x=x, y=F16(0.5)))
        else:
            raise ValueError(kind)
        env[op["out"][0]] = y

    input_specs = [mb.TensorSpec(shape=(1, 3, height // 4, width // 4), dtype=types.fp16) for _ in range(2)]

    @mb.program(input_specs=input_specs, opset_version=ct.target.iOS17)
    def maps(aq, bq):
        env = {"aq": aq, "bq": bq, "t": 0.5}
        for op in spec:
            execute(op, env)
        outputs = [("flow_tq", "flow"), ("vis_tq", "vis"), ("R_t", "residual")]
        return tuple(mb.identity(x=env[k], name=name) for k, name in outputs)

    # coremltools 9's FiLM-to-batch_norm fusion mixes fp16 gamma with fp32 mean.
    pipeline = ct.PassPipeline.DEFAULT
    pipeline.remove_passes({"common::fuse_elementwise_to_batchnorm"})
    return ct.convert(
        maps,
        convert_to="mlprogram",
        minimum_deployment_target=ct.target.macOS14,
        pass_pipeline=pipeline,
        compute_precision=ct.precision.FLOAT32,
        skip_model_load=True,
    )


def rgb_frame(path, width, height):
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(path),
        "-vf",
        f"scale={width}:{height}",
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
    ]
    return np.frombuffer(subprocess.check_output(cmd), np.uint8).reshape(height, width, 3)


def quarter(rgb):
    h, w = rgb.shape[:2]
    # Match the separable antialiased triangle and renormalize truncated edge taps.
    data = np.pad(
        rgb[..., ::-1].astype(np.float32) / 255, ((0, (-h) % 32), (0, (-w) % 32), (0, 0)), mode="edge"
    )
    for axis in (0, 1):
        a = np.moveaxis(data, axis, 0)
        center = np.arange(len(a) // 4) * 4 + 1.5
        taps = np.arange(-2, 6)[None] + (np.arange(len(center)) * 4)[:, None]
        weights = np.maximum(0, 1 - np.abs(taps - center[:, None]) / 4) * ((taps >= 0) & (taps < len(a)))
        weights /= weights.sum(axis=1, keepdims=True)
        data = np.moveaxis(
            np.einsum("ik,ikxy->ixy", weights.astype(np.float32), a[taps.clip(0, len(a) - 1)]), 0, axis
        )
    return np.ascontiguousarray(data.transpose(2, 0, 1)[None], dtype=F16)


def device_plan(compiled, units):
    plan = MLComputePlan.load_from_path(compiled, compute_units=units)
    grouped = {}
    for op in plan.model_structure.program.functions["main"].block.operations:
        if op.operator_name == "const":
            continue
        usage = plan.get_compute_device_usage_for_mlprogram_operation(op)
        preferred = type(usage.preferred_compute_device).__name__ if usage else "unreported"
        grouped.setdefault(preferred, Counter())[op.operator_name.split(".")[-1]] += 1
    return grouped


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--first", type=Path, default=ASSETS.parents[1] / "demo/I0_0.png")
    parser.add_argument("--last", type=Path, default=ASSETS.parents[1] / "demo/I0_1.png")
    parser.add_argument("--runs", type=int, default=24)
    parser.add_argument(
        "--coordinates",
        choices=["fp16", "fp32"],
        default="fp16",
        help="Coordinate arithmetic used by the six dynamic warps",
    )
    args = parser.parse_args()
    args.work.mkdir(parents=True, exist_ok=True)
    w, h = args.width, args.height
    pw, ph = (w + 31) // 32 * 32, (h + 31) // 32 * 32
    if min(w, h, args.runs) < 1:
        parser.error("Dimensions and run count must be positive.")
    dest = args.work / f"maps-{pw}x{ph}.mlpackage"
    build_maps(pw, ph, args.coordinates).save(str(dest))
    compiled = ct.models.utils.compile_model(str(dest))
    source = [rgb_frame(path, w, h) for path in (args.first, args.last)]
    inputs = dict(zip(("aq", "bq"), map(quarter, source)))
    report = {
        "model": "FlyHighFG midpoint maps K=1, zero initial state, repair off",
        "macos": platform.mac_ver()[0],
        "coremltools": ct.__version__,
        "coordinates": args.coordinates,
        "width": w,
        "height": h,
        "padded": [pw, ph],
        "graph_sha256": hashlib.sha256((ASSETS / "graph.json").read_bytes()).hexdigest(),
        "weights_sha256": hashlib.sha256((ASSETS / "flyhighfg.bin").read_bytes()).hexdigest(),
        "inputs_sha256": [hashlib.sha256(im.tobytes()).hexdigest() for im in source],
        "modes": {},
    }
    models = {}
    samples = {}
    reference = None
    for key, units in [
        ("cpu", ct.ComputeUnit.CPU_ONLY),
        ("ne", ct.ComputeUnit.CPU_AND_NE),
        ("gpu", ct.ComputeUnit.CPU_AND_GPU),
        ("all", ct.ComputeUnit.ALL),
    ]:
        print(f"loading {key}", flush=True)
        models[key] = ct.models.CompiledMLModel(compiled, compute_units=units)
        result = models[key].predict(inputs)
        assert all(np.isfinite(a).all() for a in result.values())
        if reference is None:
            reference = result
        np.savez(args.work / f"maps-{w}-{key}.npz", **result)
        report["modes"][key] = {
            "preferred_ops": device_plan(compiled, units),
            "error_vs_cpu": {
                k: float(np.abs(v.astype(np.float32) - reference[k].astype(np.float32)).mean())
                for k, v in result.items()
            },
        }
        samples[key] = []
        models[key].predict(inputs)
    for repeat in range(args.runs):
        keys = list(models)
        rotation = repeat % len(keys)
        for key in keys[rotation:] + keys[:rotation]:
            start = time.perf_counter_ns()
            models[key].predict(inputs)
            samples[key].append((time.perf_counter_ns() - start) / 1e6)
    for key, values in samples.items():
        report["modes"][key].update(
            p50_ms=float(np.median(values)), p95_ms=float(np.percentile(values, 95)), samples_ms=values
        )
    (args.work / f"result-{w}.json").write_text(json.dumps(report, indent=2) + "\n")
    for key, v in report["modes"].items():
        print(key, v["p50_ms"], v["p95_ms"], v["preferred_ops"], flush=True)


if __name__ == "__main__":
    main()
