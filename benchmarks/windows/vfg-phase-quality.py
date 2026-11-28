import argparse
import json
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "native/windows"))
from smoke import Avc, Image, np, output, request
from quality import psnr


def measure(fixtures, baseline):
    hosts = {"current": ROOT / "native/windows/host.py"}
    if baseline:
        hosts["baseline"] = baseline
    config = json.loads((output / "host-config.json").read_text(encoding="utf-8-sig"))
    codec = Avc((3840, 2160))
    rows = []
    with ExitStack() as stack:
        processes = {}
        for name, host in hosts.items():
            process = stack.enter_context(subprocess.Popen([config["python"], "-B", str(host), str(output)],
                                                           stdin=subprocess.PIPE, stdout=subprocess.PIPE))
            stack.callback(process.stdin.close)
            probe = request(process, {"op": "probe", "provider": "winVFG"})
            if not probe.get("vfgAvc") or not probe.get("resizable") or 8 not in probe["factors"]:
                raise RuntimeError(f"{name} does not support GPU VFG 8×")
            processes[name] = process
        for scene in ("Beauty", "Bosphorus", "Jockey"):
            for pair in range(4):
                images = []
                for index in range(pair * 5, pair * 5 + 5):
                    with Image.open(fixtures / f"{scene}-{index:02d}.png") as image:
                        if image.size != (3840, 2160):
                            raise ValueError(f"Expected 4K inputs, got {image.size}")
                        images.append(image.convert("RGB"))
                message = {"op": "mid", "encoding": "vfg-avc", "jpegParts": True, "fullRange": True,
                           "seconds": 1/30, "width": 3840, "height": 2160, "factor": 8,
                           "from": f"{scene}-{pair}-a", "to": f"{scene}-{pair}-b",
                           "previous": codec.encode(images[0]), "current": codec.encode(images[-1])}
                mask = np.abs(np.asarray(images[0], dtype=np.int16) - np.asarray(images[-1], dtype=np.int16)).sum(axis=2) > 48
                for name, process in processes.items():
                    packets = request(process, message)["phases"]
                    if len(packets) != 7 or not all(packets):
                        raise RuntimeError(f"Missing phase in {name} {scene} {pair}")
                    decoded = codec.decode(packets)
                    size = sum(map(len, packets))
                    for quarter in (1, 2, 3):
                        error = np.asarray(decoded[quarter * 2 - 1], dtype=np.float32) - np.asarray(images[quarter])
                        rows.append({"host": name, "scene": scene, "pair": pair, "phase": quarter / 4,
                                     "psnr": psnr(error), "motionPsnr": psnr(error[mask]) if mask.any() else None,
                                     "pairBase64Bytes": size})
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Compare 4K VFG 8× host output to held-out 120 fps frames.")
    parser.add_argument("fixtures", type=Path, help="Three UVG scenes with four groups of five 3840×2160 PNGs each")
    parser.add_argument("--baseline", type=Path, help="Optional host.py with its matching modules alongside it")
    args = parser.parse_args()
    print(json.dumps(measure(args.fixtures, args.baseline), indent=2))
