"""Verify the three 4K output textures against FlyHigh v0.5.1 with the same render options."""

import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np
from benchmark import ASSETS
from metal_reference import metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--first", type=Path, required=True, help="3840x2160 RGBA8")
    parser.add_argument("--last", type=Path, required=True, help="3840x2160 RGBA8")
    parser.add_argument("--sampler", choices=["bilinear", "bicubic"], required=True)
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

    phases = [0.25, 0.5, 0.75]
    w, h = 3840, 2160
    shape = (h, w, 4)
    assets = [(ASSETS / name).read_bytes() for name in ("graph.json", "flyhighfg.json", "flyhighfg.bin")]
    result = {}
    with (
        flyhigh.Engine(backend="metal", precision="f16") as engine,
        flyhigh.Model.from_bytes(*assets) as model,
        flyhigh.Session(
            engine,
            model,
            w,
            h,
            internal=(1920, 1080),
            k=1,
            repair=0,
            render=args.sampler,
            static_protection=False,
            fast_render=True,
            linear_t=True,
        ) as session,
    ):
        slots = [session.add_input(), session.add_input()]
        for slot, path in zip(slots, (args.first, args.last)):
            session.write(slot, path.read_bytes())
        out = session.add_output()
        session.pair(*slots)
        result["session"] = session.report()
        for index, t in enumerate(phases):
            session.mid(t, out)
            official = np.frombuffer(session.read(out), np.uint8).reshape(shape)
            for path in sorted(args.work.glob(f"4k-*-{args.sampler}-{index}.rgba")):
                prediction = np.memmap(path, dtype=np.uint8, mode="r", shape=shape)
                result[path.stem] = metrics(prediction[..., :3], official[..., :3])
            if not any(key.endswith(f"-{index}") for key in result):
                raise FileNotFoundError(f"No measured texture for phase {t}")
    (args.work / f"parity-4k-{args.sampler}.json").write_text(json.dumps(result, indent=2) + "\n")
    print(result)


if __name__ == "__main__":
    main()
