import argparse
import base64
import io
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from smoke import Image, output, request
import numpy as np


def jpeg(image, quality=90):
    blob = io.BytesIO()
    image.save(blob, "JPEG", quality=quality)
    return base64.b64encode(blob.getvalue()).decode()


def psnr(error):
    return float(10*np.log10(65025 / max(1e-10, np.square(error).mean())))


def measure(fixtures):
    results = {}
    for method, factor in (("winVFG", 4), ("winDLSS", 4), ("winFSR", 2)):
        rows = []
        with subprocess.Popen([output / "framegen-windows.exe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                request(process, {"op":"probe", "provider":method})
                for scene in ("Beauty", "Bosphorus", "Jockey"):
                    for pair in range(4):
                        images = []
                        for index in range(5):
                            with Image.open(fixtures / f"{scene}-{5*pair+index:02d}.png") as original:
                                images.append(original.convert("RGB").resize((1280,720), Image.Resampling.LANCZOS))
                        reference = np.asarray(images[2], dtype=np.float32)
                        before = np.asarray(images[0], dtype=np.float32)
                        after = np.asarray(images[-1], dtype=np.float32)
                        mask = np.abs(after-before).sum(axis=2) > 48
                        reply = request(process, {"op":"mid", "encoding":"jpeg", "width":1280, "height":720, "factor":factor,
                                                  "seconds":1/30, "from":f"{scene}-{pair}-a", "to":f"{scene}-{pair}-b",
                                                  "previous":jpeg(images[0]), "current":jpeg(images[-1])})
                        encoded = reply["jpeg"] if factor == 2 else reply["phases"][1]
                        if encoded is None:
                            rows.append({"scene":scene, "pair":pair, "held":True})
                            continue
                        with Image.open(io.BytesIO(base64.b64decode(encoded))) as generated:
                            error = np.asarray(generated, dtype=np.float32) - reference
                        rows.append({"scene":scene, "pair":pair, "psnr":psnr(error),
                                     "motionPsnr":psnr(error[mask]) if mask.any() else None})
            finally:
                process.stdin.close()
        results[method] = rows
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("fixtures", type=Path, help="Beauty/Bosphorus/Jockey, four groups of five consecutive 120 fps PNGs each")
    args = parser.parse_args()
    print(json.dumps(measure(args.fixtures), indent=2))
