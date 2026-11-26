import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path


def hashes(path, count):
    command = ["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:v:0", "-frames:v", str(count),
               "-pix_fmt", "yuv420p", "-f", "framemd5", "-"]
    text = subprocess.check_output(command, text=True)
    return [line.split(",")[-1].strip() for line in text.splitlines() if not line.startswith("#")]


def check(source):
    root = Path(__file__).resolve().parents[2]
    folder = root / "native/windows"
    config = json.loads((root / "output/windows/host-config.json").read_text(encoding="utf-8-sig"))
    originals = hashes(source, 5)
    results = []
    with tempfile.TemporaryDirectory() as temp:
        for method, factor in (("winVFG", 4), ("winDLSS", 4), ("winFSR", 2)):
            env = dict(os.environ, FRAMEGEN_PROVIDER=method, FRAMEGEN_FACTOR=str(factor),
                       FRAMEGEN_WINDOWS_DIR=str(folder), FRAMEGEN_VS_PLUGINS=config["plugins"])
            export = Path(temp) / f"{method}.mkv"
            command = [str(Path(config["python"]).with_name("mpv.exe")), "--no-config", "--hwdec=no", "--audio=no",
                       f"--vf=vapoursynth=mpv.vpy:8:1:{factor}x1080", f"--frames={factor*4}", "--ovc=ffv1",
                       f"--o={export}", "--", str(source.resolve())]
            subprocess.run(command, cwd=folder, env=env, check=True)
            info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(export)]))
            video = info["streams"][0]
            actual = hashes(export, factor*4)
            if (video["width"], video["height"]) != (3840,2160) or len(actual) != factor*4 or actual[::factor] != originals[:4]:
                raise AssertionError("Source frame dimensions or hashes changed")
            generated = [i for i in range(len(actual)) if i%factor]
            if any(actual[i] in (originals[i//factor], originals[i//factor+1]) for i in generated):
                raise AssertionError("Generated frame repeats an endpoint")
            results.append(dict(method=method, factor=factor, workingHeight=1080, width=video["width"], height=video["height"],
                                rate=video["avg_frame_rate"], verifiedSources=4, verifiedIntermediates=len(generated)))
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path, help="4K30 SDR YUV420P8 clip with visible motion")
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    results = check(args.source)
    args.report.write_text(json.dumps(results, indent=2) + "\n")
    print(results)
