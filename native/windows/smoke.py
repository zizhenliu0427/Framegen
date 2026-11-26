import base64
import io
import json
import struct
import subprocess
import sys
from pathlib import Path


output = Path(__file__).resolve().parents[2] / "output/windows"
sys.path.insert(0, str(output / "packages"))
from PIL import Image, ImageChops, ImageStat
import numpy as np


def request(process, message):
    data = json.dumps(message).encode()
    process.stdin.write(struct.pack("<I", len(data)) + data)
    process.stdin.flush()
    parts = [[] for _ in range(message.get("factor", 1)-1)]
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


def main():
    size = (640, 360)
    pixels = np.random.default_rng(42).normal(128, 24, (36, 64)).clip(0, 255).astype(np.uint8)
    texture = Image.fromarray(pixels).resize(size, Image.Resampling.BICUBIC).convert("RGB")
    def image(index):
        return ImageChops.offset(texture, 12 * index, 4 * index)
    for method, factor in (("winVFG", 4), ("winDLSS", 4), ("winFSR", 2)):
        with subprocess.Popen([output / "framegen-windows.exe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                probe = request(process, {"op": "probe", "provider": method})
                assert factor in probe["factors"]
                samples = []
                for first in (0, 1, 2, 7):
                    def encode(index):
                        blob = io.BytesIO()
                        image(index).save(blob, "JPEG", quality=92)
                        return base64.b64encode(blob.getvalue()).decode()
                    message = {"op": "mid", "encoding": "jpeg", "width": size[0], "height": size[1],
                               "seconds": 1/30, "factor": factor, "from": str(first), "to": str(first+1),
                               "current": encode(first+1)}
                    if first in (0, 7):
                        message["previous"] = encode(first)
                    reply = request(process, message)
                    phases = [reply["jpeg"]] if factor == 2 else reply["phases"]
                    assert len(phases) == factor-1
                    closest = []
                    for encoded in phases:
                        if encoded is None:
                            closest.append(-1)
                            continue
                        frame = Image.open(io.BytesIO(base64.b64decode(encoded))).convert("RGB")
                        assert frame.size == size
                        scores = []
                        for index in range(factor+1):
                            target = ImageChops.offset(image(first), 12*index//factor, 4*index//factor)
                            diff = ImageChops.difference(frame, target).crop((24, 24, 616, 336))
                            scores.append(sum(ImageStat.Stat(diff).mean)/3)
                        closest.append(scores.index(min(scores)))
                    samples.append(closest)
                print(method, "closest source-timeline slots", samples, flush=True)
                assert samples == [list(range(1, factor))] * len(samples), "Incorrect or held interpolation phase"
            finally:
                process.stdin.close()


if __name__ == "__main__":
    main()
