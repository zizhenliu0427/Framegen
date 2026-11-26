"""Score three VideoToolbox phases against the luma of withheld 4K120 frames."""
import argparse
import json
import math
from pathlib import Path
import statistics
import subprocess
import tempfile

import numpy as np

WIDTH, HEIGHT = 3840, 2160
LUMA = WIDTH * HEIGHT
FFMPEG = ['ffmpeg', '-nostdin', '-loglevel', 'error']
BINARY = Path(__file__).resolve().parents[3] / 'output/metalfx-research/nv12-phases'


def score(scene, raw, height, scratch):
    width = height * 16 // 9
    anchors = subprocess.check_output(FFMPEG + ['-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', '3840x2160',
        '-framerate', '120', '-i', str(raw), '-vf', rf'select=not(mod(n\,4)),scale={width}:{height}:flags=bicubic',
        '-fps_mode', 'passthrough', '-pix_fmt', 'nv12', '-f', 'rawvideo', 'pipe:1'])
    result = subprocess.run([BINARY, str(width), str(height)], input=anchors, capture_output=True, timeout=90)
    if result.returncode:
        raise RuntimeError(result.stderr.decode())
    times = list(map(float, result.stderr.split()))
    if len(times) != 9 or len(result.stdout) != 27 * width * height:
        raise ValueError('Incomplete VideoToolbox output')
    luma = scratch / 'generated.y'
    subprocess.run(FFMPEG + ['-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', f'{width}x{height}', '-i', 'pipe:0',
        '-vf', 'scale=3840:2160:flags=bilinear', '-pix_fmt', 'gray', '-f', 'rawvideo', str(luma)], input=result.stdout, check=True)
    truth = np.memmap(raw, mode='r', dtype='u1', shape=(37, LUMA*3//2))[:, :LUMA]
    generated = np.memmap(luma, mode='r', dtype='u1', shape=(27, LUMA))
    squared_error, count = 0., 0
    for pair in range(9):
        a = pair * 4
        mask = np.abs(truth[a].astype('i2') - truth[a+4]) > 16
        for phase in range(3):
            diff = generated[3*pair+phase, mask].astype('f4') - truth[a+phase+1, mask]
            squared_error += float(np.sum(diff*diff, dtype='f8'))
            count += diff.size
    return dict(scene=scene, height=height, squared_error=squared_error, channels=count,
                psnr=10 * math.log10(255**2 * count / squared_error), ms=times, frames=27)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('clips', type=Path, help='Folder with Jockey.hevc and ReadySetGo.hevc')
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    rows = []
    with tempfile.TemporaryDirectory() as folder:
        scratch = Path(folder)
        raw = scratch / 'truth.yuv'
        for scene in ('Jockey', 'ReadySetGo'):
            subprocess.run(FFMPEG + ['-y', '-i', str(args.clips / (scene + '.hevc')), '-vf', r'select=gte(n\,20)',
                '-frames:v', '37', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', str(raw)], check=True)
            if raw.stat().st_size != 37 * LUMA * 3//2:
                raise ValueError('Expected 37 full 3840×2160 YUV420p frames')
            for height in (720, 1080):
                rows.append(score(scene, raw, height, scratch))
    for height in (720, 1080):
        group = [r for r in rows if r['height'] == height]
        psnr = 10 * math.log10(255**2 * sum(r['channels'] for r in group) / sum(r['squared_error'] for r in group))
        print(f'{height}p: {psnr:.2f} dB, {statistics.median(t for r in group for t in r["ms"][1:]):.2f} ms/pair')
    args.report.write_text(json.dumps({'scores': rows}, indent=2) + '\n')
