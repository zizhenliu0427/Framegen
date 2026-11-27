"""Verify HDR interpolation in mpv or Edge with lossless BT.2020 fixtures."""
from array import array
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import argparse
import os
import subprocess

launcher = Path(__file__).resolve().parents[3] / 'native/metalfx/play-mpv.sh'
source_frames = 12


def fixture(path, transfer, full, w, h, ramp=False, fps=30):
    color_range = 'full' if full else 'limited'
    tags = f'setparams=range={color_range}:color_primaries=bt2020:colorspace=bt2020nc:color_trc={transfer}'
    x265 = f'lossless=1:log-level=error:colorprim=bt2020:colormatrix=bt2020nc:transfer={transfer}:range={color_range}'
    command = ['ffmpeg', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', '1280x720',
               '-framerate', str(fps), '-i', '-', '-vf', f'scale={w}:{h}:flags=neighbor,{tags}',
               '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', x265]
    if path.suffix == '.mp4':
        command.extend(['-bf', '0', '-video_track_timescale', '60000', '-tag:v', 'hvc1'])
    command.append(str(path))
    sky = array('H', [720] * 640 + [880] * 640).tobytes()
    base = array('H', [240 + (x // 8) % 50 for x in range(1280)])
    gradient = array('H', (64 + round(876*x/1279) for x in range(1280))).tobytes() if ramp else base.tobytes()
    color_patch = array('H', [550]) * 1280
    with subprocess.Popen(command, stdin=subprocess.PIPE) as proc:
        for n in range(source_frames):
            row = base[:]
            left = 190 + n * 12
            row[left:left + 150] = array('H', [800]) * 150
            proc.stdin.write(sky * 100 + gradient * 90 + row.tobytes() * 280 + color_patch.tobytes() * 250)
            for value in (480, 552):
                proc.stdin.write(array('H', [512]).tobytes() * (640 * 235))
                proc.stdin.write(array('H', [value]).tobytes() * (640 * 125))
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError('Unable to create HDR fixture')


def measure(path, w, h, count):
    command = ['ffmpeg', '-v', 'error', '-i', str(path), '-frames:v', str(count), '-fps_mode', 'passthrough',
               '-pix_fmt', 'yuv420p10le', '-f', 'rawvideo', '-']
    samples = []
    with subprocess.Popen(command, stdout=subprocess.PIPE) as proc:
        for _ in range(count):
            raw = proc.stdout.read(w * h * 3)
            assert len(raw) == w * h * 3, 'Truncated frame'
            yuv = memoryview(raw).cast('H')
            motion = yuv[w * (h // 2):w * (h // 2 + 1)]
            xs = [x for x, value in enumerate(motion) if value > 650]
            y0 = w * (h // 16)
            uv = w * h + w // 2 * (3 * h // 8) + w // 4
            values = [yuv[y0 + w // 4], yuv[y0 + 3 * w // 4], yuv[uv], yuv[uv + w * h // 4]]
            samples.append((sha256(raw).digest(), sum(xs) / len(xs), values))
        assert proc.wait() == 0
    return samples


def check(folder, transfer, gamma, full, w, h, size, factor, edge):
    src, dst, log = (folder / (gamma + suffix) for suffix in ('.mkv', '-out.mkv', '.log'))
    fixture(src, transfer, full, w, h)
    count = factor * source_frames
    subprocess.run([str(launcher), '--videotoolbox', f'--{factor}x', f'--{size}p', '--no-config', '--no-audio',
                    '--ovc=ffv1', '--term-status-msg=', f'--log-file={log}', f'--o={dst}',
                    str(src)], check=True)
    levels = 'full' if full else 'limited'
    output = log.read_text()
    assert f'[out] {w}x{h} yuv420p10 bt.2020-ncl/bt.2020/{gamma}/{levels}' in output
    assert 'could not init VS' not in output and 'No PTS after filter' not in output
    probe = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries',
        'frame=best_effort_timestamp_time:stream=width,height,pix_fmt', '-of', 'json', str(dst)]))
    stream = probe['streams'][0]
    assert (stream['width'], stream['height'], stream['pix_fmt']) == (w, h, 'yuv420p10le')
    assert len(probe['frames']) == count
    for n, frame in enumerate(probe['frames']):
        assert abs(float(frame['best_effort_timestamp_time']) - n / (factor * 30)) <= .0011
    anchors, result = measure(src, w, h, source_frames), measure(dst, w, h, count)
    assert result[::factor] == anchors, 'Original frame pixels changed'
    assert result[-factor:] == [anchors[-1]] * factor, 'Last source frame was shortened or interpolated'
    for n, (_, x, values) in enumerate(result[:-factor]):
        index, phase = divmod(n, factor)
        if phase:
            first, last = anchors[index:index + 2]
            target = first[1] + (last[1] - first[1]) * phase / factor
            assert abs(x - target) <= 1.5 * w / 1280, (n, x, target)
            assert max(abs(a - b) for a, b in zip(values, first[2])) <= 2, (n, values, first[2])
    phases = (source_frames - 1) * (factor - 1)
    print(f'{gamma} {levels} {w}x{h} {factor}x: {len(anchors)} exact originals, {phases} verified phases, full final hold')
    if edge:
        clip = folder / (gamma + '.mp4')
        subprocess.run(['ffmpeg', '-v', 'error', '-stream_loop', '49', '-i', str(src), '-c', 'copy',
                        '-tag:v', 'hvc1', '-movflags', 'faststart', str(clip)], check=True)
        env = dict(os.environ, FRAMEGEN_BENCH_HDR=gamma, FRAMEGEN_BENCH_HDR_LEVELS='720,880', FRAMEGEN_BENCH_HDR_RANGE=levels,
                   FRAMEGEN_BENCH_SECONDS='6')
        subprocess.run(['node', str(Path(__file__).with_name('playback.mjs')), str(clip), 'videoToolbox',
                        str(folder / (gamma + '.json')), '480', '4k' if w == 3840 else 'hd',
                        'fixed' if factor == 4 else '2'], env=env, check=True)


def flyhigh_edge(folder, transfer, gamma, full, w, h, size, rate, method, fps=30, seconds=8):
    src = folder / (gamma + ('-source.mp4' if fps == 60 else '.mkv'))
    clip = folder / (gamma + '.mp4')
    fixture(src, transfer, full, w, h, ramp=True, fps=fps)
    subprocess.run(['ffmpeg', '-v', 'error', '-stream_loop', '179', '-i', str(src), '-c', 'copy',
                    '-tag:v', 'hvc1', '-movflags', 'faststart', str(clip)], check=True)
    env = dict(os.environ, FRAMEGEN_BENCH_HDR=gamma, FRAMEGEN_BENCH_HDR_MOTION='1', FRAMEGEN_BENCH_HDR_RAMP='1',
               FRAMEGEN_BENCH_HDR_LEVELS='720,880', FRAMEGEN_BENCH_HDR_RANGE='full' if full else 'limited',
               FRAMEGEN_BENCH_VISIBLE='1', FRAMEGEN_BENCH_SECONDS=str(seconds))
    report = folder / (gamma + '.json')
    subprocess.run(['node', str(Path(__file__).with_name('playback.mjs')), str(clip), method, str(report),
                    str(size), '4k' if w == 3840 else 'hd', rate], env=env, check=True)
    result = json.loads(report.read_text())
    print(gamma, result.get('hdrCodec'), result['pool'], 'presented', result['presented_intermediates'], 'in', result['seconds'],
          'seconds, HDR gradient', result['measured'][0]['ramp'], flush=True)
    return result


def flyhigh_cadence(folder):
    for fps, size in [(30, 1080), (30, 720), (60, 1080)]:
        case = folder / f'pq-{fps}-{size}'
        case.mkdir()
        result = flyhigh_edge(case, 'smpte2084', 'pq', False, 3840, 2160, size, 'hz', 'flyhigh', fps, 20)
        accepted = result['accepted_sources']
        unique = result['submitted_hdr_sources'] - result['repeated_hdr_sources']
        shown = result['presented_track_frames'] - result['dropped_track_frames']
        duration = result['seconds']
        print(f'{fps} fps, {size}p: {accepted} inputs, {unique} original frames, {shown/duration:.2f} fps', flush=True)
        assert 237 <= result['callback_hz'] <= 243, 'This check requires a visible 240 Hz display'
        assert result['pool']['height'] == size and abs(result['source_hz'] - fps) < 0.2
        assert accepted >= 0.95 * fps * duration and unique >= 0.95 * fps * duration
        assert result['presented_intermediates'] >= 0.95 * (240 - fps) * duration
        assert shown >= 0.95 * 240 * duration


def static_detail_edge(folder, method):
    width, height = 3840, 2160
    short, clip, report = (folder / ('detail' + suffix) for suffix in ('-1s.mp4', '.mp4', '.json'))
    params = 'lossless=1:log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited'
    command = ['ffmpeg', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', f'{width}x{height}',
               '-framerate', '60', '-i', '-', '-c:v', 'libx265', '-preset', 'ultrafast',
               '-x265-params', params, '-tag:v', 'hvc1', str(short)]
    detail = array('H', (320 if (x // 3) % 2 else 570 for x in range(width))).tobytes() * 240
    chroma = array('H', [512]).tobytes() * (width * height // 2)
    with subprocess.Popen(command, stdin=subprocess.PIPE) as proc:
        for frame in range(60):
            moving = array('H', (330 + ((x - frame * 8) // 60 % 9) * 40 for x in range(width))).tobytes()
            proc.stdin.write(detail)
            proc.stdin.write(moving * (height - 240))
            proc.stdin.write(chroma)
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError('Unable to encode static-detail fixture')
    subprocess.run(['ffmpeg', '-v', 'error', '-stream_loop', '39', '-i', str(short), '-c', 'copy',
                    '-movflags', 'faststart', '-tag:v', 'hvc1', str(clip)], check=True)
    env = dict(os.environ, FRAMEGEN_BENCH_CAPTURE='1', FRAMEGEN_BENCH_HDR_ALTERNATION='1',
               FRAMEGEN_BENCH_VISIBLE='1', FRAMEGEN_BENCH_HDR='pq', FRAMEGEN_BENCH_SECONDS='8')
    subprocess.run(['node', str(Path(__file__).with_name('playback.mjs')), str(clip), method,
                    str(report), '720', 'hd', 'hz'], env=env, check=True)
    result = json.loads(report.read_text())
    sample = result['alternation']
    print(json.dumps(result, ensure_ascii=False), flush=True)
    assert result['accepted_sources'] >= 0.93 * result['source_frames']
    assert min(sample['anchors'], sample['mids']) >= 3
    assert sample['formats'] == ['1280x720/I420P10'] and sample['switches'] == 0
    assert sample['staticPatchP95'] <= 2 and sample['staticPatchMax'] <= 5


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--edge', action='store_true', help='also run the extension and check returned 10-bit highlights')
    parser.add_argument('--flyhigh-edge', action='store_true', help='check PQ and HLG interpolation in visible Edge windows')
    parser.add_argument('--flyhigh-flicker', action='store_true', help='measure a stationary HDR pattern during 4K60 motion')
    parser.add_argument('--flyhigh-cadence', action='store_true', help='check original frame retention and track throughput on a 240 Hz display')
    parser.add_argument('--method', choices=['flyhigh', 'flow', 'flowWebGL'], default='flyhigh',
                        help='extension engine for --flyhigh-edge and --flyhigh-flicker')
    args = parser.parse_args()
    with TemporaryDirectory() as temp:
        if args.flyhigh_cadence:
            flyhigh_cadence(Path(temp))
            raise SystemExit(0)
        if args.flyhigh_flicker:
            static_detail_edge(Path(temp), args.method)
            raise SystemExit(0)
        if args.flyhigh_edge:
            flyhigh_edge(Path(temp), 'arib-std-b67', 'hlg', True, 1280, 720, 480, '2', args.method)
            flyhigh_edge(Path(temp), 'smpte2084', 'pq', False, 3840, 2160, 1080, 'fixed', args.method)
            raise SystemExit(0)
        check(Path(temp), 'smpte2084', 'pq', False, 3840, 2160, 1080, 4, args.edge)
        check(Path(temp), 'arib-std-b67', 'hlg', True, 1280, 720, 720, 2, args.edge)
