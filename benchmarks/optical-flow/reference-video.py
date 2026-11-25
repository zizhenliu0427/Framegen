import argparse
import contextlib
import json
from pathlib import Path
import subprocess

import cv2
import numpy as np


def read_exact(stream, size):
    data = stream.read(size)
    if len(data) != size:
        raise RuntimeError(f"Short video frame: {len(data)} of {size} bytes")
    return data


def score(actual, target, first, last):
    delta = actual[:, :, :3].astype(np.float32) - target[:, :, :3]
    motion = np.abs(first[:, :, :3].astype(np.int16) - last[:, :, :3]).sum(axis=2) > 48
    def psnr(errors):
        return min(99.0, float(10 * np.log10(65025 / max(1e-12, np.square(errors).mean(dtype=np.float64)))))
    return {"psnr": psnr(delta), "motionPsnr": psnr(delta[motion]) if motion.any() else None}


def read_png(path):
    image = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Missing fixture: {path}")
    return cv2.cvtColor(image, cv2.COLOR_BGR2RGBA)

def verify_reference(args):
    width, height = 320, 180
    payload = bytearray()
    for index in range(8):
        left = 30 + index * 12
        color = np.zeros((height, width, 4), np.uint8)
        color[:, :, 3] = 255
        color[60:120, left:left + 50, :3] = 230
        motion = np.zeros((height, width, 2), np.float32)
        motion[60:120, left:left + 50, 0] = -12
        depth = np.full((height, width), 0.98, np.float32)
        depth[60:120, left:left + 50] = 0.5
        for plane in [color, motion, depth]:
            payload.extend(plane.tobytes())
    result = subprocess.run([args.exe, args.dll, str(width), str(height), "30"],
                            input=payload, stdout=subprocess.PIPE, check=True)
    frames = np.frombuffer(result.stdout, np.uint8).reshape(8, height, width, 4)
    for index, frame in enumerate(frames):
        lit = np.flatnonzero(frame[height // 2, :, 1] > 100)
        expected = 54.5 + 12 * index - (6 if index else 0)
        if not len(lit) or abs(lit.mean() - expected) > 1:
            raise RuntimeError(f"Native midpoint, motion direction or frame order failed at frame {index}")


def run_scene(args, scene):
    width, height = 1920, 1080
    pixels = width * height
    depth = np.full((height, width), 0.9, np.float32)
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    continuous = args.sequence
    frames = 30 if continuous else 137
    source_stride = 2 if args.source_fps == 60 else 4
    first_frame = args.start if continuous else 0
    step = source_stride // 2 if continuous else source_stride
    media = args.source_file or args.fixtures / f"{scene}.hevc"
    seek = ["-ss", str(first_frame / args.source_fps)] if args.source_file else []
    decoder_start = 0 if seek else first_frame
    decoder_args = ["ffmpeg", "-v", "error", *seek, "-i", str(media), "-vf",
                    f"select='gte(n,{decoder_start})*not(mod(n-{decoder_start},{step}))',scale=1920:1080:flags=lanczos", "-fps_mode", "passthrough",
                    "-frames:v", str(frames * 2 - 1 if continuous else frames), "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]
    oracle_args = [str(args.exe), str(args.dll), str(width), str(height), "30"]
    rows, cases = [], []
    with contextlib.ExitStack() as cleanup:
        decoder = cleanup.enter_context(subprocess.Popen(decoder_args, stdout=subprocess.PIPE))
        oracle = cleanup.enter_context(subprocess.Popen(oracle_args, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        cleanup.callback(decoder.kill)
        cleanup.callback(oracle.kill)
        previous = previous_gray = None
        for index in range(frames):
            if continuous and index:
                target = np.frombuffer(read_exact(decoder.stdout, pixels * 4), np.uint8).reshape(height, width, 4)
            frame = np.frombuffer(read_exact(decoder.stdout, pixels * 4), np.uint8).reshape(height, width, 4)
            group, phase = divmod(index - 3, 12)
            if not continuous and group >= 0 and phase in (0, 1):
                frame = read_png(args.fixtures / f"{scene}-{3 * group + 2 * phase:02}.png")
            gray = cv2.cvtColor(frame, cv2.COLOR_RGBA2GRAY)
            flow = dis.calc(gray, previous_gray, None) if index else np.zeros((height, width, 2), np.float32)
            for plane in [frame, flow, depth]:
                oracle.stdin.write(plane.data)
            oracle.stdin.flush()
            midpoint = np.frombuffer(read_exact(oracle.stdout, pixels * 4), np.uint8).reshape(height, width, 4)
            if (continuous and index >= 6) or (not continuous and group >= 0 and phase == 1):
                center = first_frame + index * source_stride - source_stride // 2
                if continuous:
                    names = [f"{scene}-{center + offset}.png" for offset in (-step, 0, step)]
                    for name, image in zip(names, (previous, target, frame)):
                        if not cv2.imwrite(str(args.output / name), cv2.cvtColor(image, cv2.COLOR_RGBA2BGR)):
                            raise RuntimeError(f"Failed to write {name}")
                    path = args.output / f"{scene}-native-{center}.png"
                    cases.append({"scene": scene, "center": center, "frames": names, "native": path.name,
                                  "step": source_stride, "sourceFps": args.source_fps})
                else:
                    target = read_png(args.fixtures / f"{scene}-{3 * group + 1:02}.png")
                    path = args.output / f"{scene}-{group:02}.png"
                if not cv2.imwrite(str(path), cv2.cvtColor(midpoint, cv2.COLOR_RGBA2BGR)):
                    raise RuntimeError(f"Failed to write {path}")
                rows.append({"scene": scene, "frame": center, **score(midpoint, target, previous, frame)})
            previous, previous_gray = frame, gray
        oracle.stdin.close()
        if oracle.wait() or decoder.wait():
            raise RuntimeError(f"{scene} reference failed")
    return rows, cases


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ["exe", "dll", "fixtures", "output"]:
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--sequence", action="store_true")
    parser.add_argument("--scenes", nargs="+", default=["Beauty", "Bosphorus", "Jockey"])
    parser.add_argument("--source-file", type=Path)
    parser.add_argument("--source-fps", type=int, choices=[60, 120], default=120)
    parser.add_argument("--start", type=int, default=96)
    args = parser.parse_args()
    if not args.sequence and (args.source_file or args.source_fps != 120):
        parser.error("custom media requires --sequence")
    args.output.mkdir(parents=True, exist_ok=True)
    verify_reference(args)
    cv2.setNumThreads(8)
    rows, cases = [], []
    for scene in args.scenes:
        samples, groups = run_scene(args, scene)
        rows.extend(samples)
        cases.extend(groups)
        print(scene, "complete", flush=True)
    (args.output / "scores.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
    if args.sequence:
        (args.output / "cases.json").write_text(json.dumps(cases, indent=2), encoding="utf-8")
