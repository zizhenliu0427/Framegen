"""Compare saved predictions to the official FlyHigh Metal runtime on the same RGB inputs."""

import argparse
import hashlib
import json
import os
import sys
from contextlib import ExitStack
from pathlib import Path

import numpy as np
from benchmark import ASSETS, rgb_frame


def bilinear(image, x, y):
    h, w = image.shape[:2]
    x, y = np.clip(x, 0, w - 1), np.clip(y, 0, h - 1)
    x0, y0 = x.astype(np.int32), y.astype(np.int32)
    fx, fy = (x - x0)[..., None].astype(np.float32), (y - y0)[..., None].astype(np.float32)
    x1, y1 = np.minimum(x0 + 1, w - 1), np.minimum(y0 + 1, h - 1)
    top = image[y0, x0] * (1 - fx) + image[y0, x1] * fx
    bottom = image[y1, x0] * (1 - fx) + image[y1, x1] * fx
    return top * (1 - fy) + bottom * fy


def render_midpoint(a, b, maps):
    h, w = a.shape[:2]
    planes = (
        np.concatenate([maps[k][0] for k in ("flow", "vis", "residual")])
        .transpose(1, 2, 0)
        .astype(np.float32)
    )
    qh, qw = planes.shape[:2]
    padded_h, padded_w = (h + 31) // 32 * 32, (w + 31) // 32 * 32
    output = np.empty_like(a)
    x = np.arange(w, dtype=np.float32)[None, :]
    for row in range(0, h, 64):
        y = np.arange(row, min(row + 64, h), dtype=np.float32)[:, None]
        sampled = bilinear(planes, (x + 0.5) * qw / padded_w - 0.5, (y + 0.5) * qh / padded_h - 0.5)
        warped_a = bilinear(a, x + sampled[..., 0], y + sampled[..., 1])
        warped_b = bilinear(b, x + sampled[..., 2], y + sampled[..., 3])
        visibility = sampled[..., 4:7]
        p = np.exp(visibility - visibility.max(axis=-1, keepdims=True))
        wa = (p[..., :1] + 0.5 * p[..., 2:3]) / p.sum(axis=-1, keepdims=True)
        value = warped_a * wa + warped_b * (1 - wa) + sampled[..., 7:10][..., ::-1] * 255
        output[row : row + len(y)] = np.rint(np.clip(value, 0, 255)).astype(np.uint8)
    return output


def metrics(output, reference):
    err = output.astype(np.float32) - reference
    mse = float(np.mean(err**2))
    return {
        "mae_8bit": float(np.abs(err).mean()),
        "psnr_db": float(10 * np.log10(255**2 / mse)) if mse else None,
        "p99_abs_8bit": float(np.percentile(np.abs(err), 99)),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--release", type=Path, required=True, help="Unpacked official macOS v0.5.1 release"
    )
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--first", type=Path, required=True)
    parser.add_argument("--last", type=Path, required=True)
    parser.add_argument("--truth", type=Path, help="Original middle frame of the same sequence")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    args = parser.parse_args()
    os.environ.update(
        FLYHIGH_LIB=str(args.release.resolve() / "lib/libflyhigh.dylib"),
        FH_STILL="0",
        FH_NEAR="0",
        FH_BLEND="soft",
        FH_PRECISE="0",
    )
    sys.path.insert(0, str(args.release / "bindings/python"))
    import flyhigh

    w, h = args.width, args.height
    source = [rgb_frame(path, w, h) for path in (args.first, args.last)]
    previous = json.loads((args.work / f"result-{w}.json").read_text())
    if [hashlib.sha256(im.tobytes()).hexdigest() for im in source] != previous[
        "inputs_sha256"
    ] or h != previous["height"]:
        raise ValueError("The reference must use the same input pixels as the map predictions.")
    assets = [(ASSETS / f).read_bytes() for f in ("graph.json", "flyhighfg.json", "flyhighfg.bin")]
    with ExitStack() as stack:
        engine = stack.enter_context(flyhigh.Engine(backend="metal", precision="f16"))
        model = stack.enter_context(flyhigh.Model.from_bytes(*assets))
        session = stack.enter_context(
            flyhigh.Session(
                engine,
                model,
                w,
                h,
                internal="frame",
                k=1,
                repair=0,
                render="bilinear",
                static_protection=False,
            )
        )
        slots = [session.add_input(), session.add_input()]
        for slot, frame in zip(slots, source):
            rgba = np.pad(frame, ((0, 0), (0, 0), (0, 1)), constant_values=255)
            session.write(slot, rgba.tobytes())
        out = session.add_output()
        session.generate(*slots, 0.5, out)
        reference = np.frombuffer(session.read(out), np.uint8).reshape(h, w, 4)[:, :, :3]
        result = {"engine": engine.info(), "session": session.report(), "vs_official_metal": {}}
    truth = rgb_frame(args.truth, w, h) if args.truth else None
    if truth is not None:
        result["vs_true_midpoint"] = {
            "official_metal": metrics(reference, truth),
            "frame_average": metrics((source[0].astype(np.float32) + source[1]) * 0.5, truth),
        }
    for key in previous["modes"]:
        with np.load(args.work / f"maps-{w}-{key}.npz") as maps:
            pixels = render_midpoint(*source, maps)
        result["vs_official_metal"][key] = metrics(pixels, reference)
        if truth is not None:
            result["vs_true_midpoint"][key] = metrics(pixels, truth)
    (args.work / f"parity-{w}.json").write_text(json.dumps(result, indent=2) + "\n")
    print(result["vs_official_metal"], result.get("vs_true_midpoint"))


if __name__ == "__main__":
    main()
