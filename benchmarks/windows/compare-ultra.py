import argparse
import base64
import io
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "native/windows"))
from quality import jpeg, psnr
from smoke import Image, np, output, request
from host import Graph


def groups(folder):
    cases = folder / "cases.json"
    if cases.is_file():
        return json.loads(cases.read_text(encoding="utf-8-sig"))
    return [dict(scene=scene, center=14+144*i, frames=[f"{scene}-{5*i+j:02d}.png" for j in range(5)])
            for scene in ("Beauty", "Bosphorus", "Jockey") for i in range(4)]


def measure(folder, method, transport, ultra, config):
    factor = 2 if method == "winFSR" else 4
    rows = []
    graph = process = previous_id = None
    try:
        if transport == "jpeg":
            process = subprocess.Popen([output / "framegen-windows.exe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            request(process, {"op":"probe", "provider":method})
        for group in groups(folder):
            names = group["frames"]
            images = [Image.open(folder / name).convert("RGB") for name in names]
            a, b = images[0], images[-1]
            if a.size != (1920, 1080):
                raise ValueError("Expected lossless 1080p fixtures")
            if process:
                message = dict(op="mid", encoding="jpeg", width=a.width, height=a.height, seconds=1/30,
                               factor=factor, to=names[-1], current=jpeg(b, 95), jpegParts=True)
                message["from"] = names[0]
                if previous_id != names[0]:
                    message["previous"] = jpeg(a, 95)
                reply = request(process, message)
                blobs = [reply["jpeg"]] if factor == 2 else reply["phases"]
                generated = [Image.open(io.BytesIO(base64.b64decode(blob))).convert("RGB") if blob else None for blob in blobs]
            else:
                if graph is None:
                    graph = Graph(a.size, factor, 1/30, method, config["plugins"])
                generated = graph.generate(a if previous_id != names[0] else None, b, names[-1])
            previous_id = names[-1]
            mask = np.abs(np.asarray(a, dtype=np.int16)-np.asarray(b, dtype=np.int16)).sum(axis=2) > 48
            for i, frame in enumerate(generated, 1):
                t = i/factor
                ref_index = t*(len(names)-1)
                if not ref_index.is_integer():
                    continue
                target = np.asarray(images[int(ref_index)], dtype=np.float32)
                error = np.asarray(frame if frame is not None else a, dtype=np.float32)-target
                baseline = ultra[(group["scene"], group["center"], t)]
                rows.append(dict(scene=group["scene"], center=group["center"], t=t, held=frame is None,
                                 psnr=psnr(error), motionPsnr=psnr(error[mask]) if mask.any() else None,
                                 ultraPsnr=baseline["psnr"], ultraMotionPsnr=baseline["motionPsnr"]))
    finally:
        if process:
            process.stdin.close()
            process.wait()
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("report", type=Path)
    parser.add_argument("--transport", choices=["filter", "jpeg"], required=True)
    args = parser.parse_args()
    reference = json.loads((args.fixtures / "results-ultra/scores.json").read_text())
    if reference["internal"] != [1920, 1080] or reference["spec"]["res"] != 1080:
        raise ValueError("Ultra reference was not generated at full resolution")
    ultra = {(row["scene"], row["center"], row["t"]):row for row in reference["rows"]}
    config = json.loads((output / "host-config.json").read_text(encoding="utf-8-sig"))
    report = dict(transport=args.transport, gpu=reference["gpu"], precision=reference["precision"],
                  ultra=reference["spec"], methods={})
    for method in ("winVFG", "winDLSS", "winFSR"):
        rows = measure(args.fixtures, method, args.transport, ultra, config)
        report["methods"][method] = rows
        print(method, len(rows), "motion PSNR delta", np.mean([r["motionPsnr"]-r["ultraMotionPsnr"] for r in rows]), flush=True)
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
