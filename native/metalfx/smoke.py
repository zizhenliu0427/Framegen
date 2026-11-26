"""Exercise Edge's native-message framing and compare a known midpoint with its endpoints."""
import base64
import json
import math
import struct
import subprocess
from pathlib import Path
from statistics import mean

host = Path(__file__).resolve().parents[2] / 'output/metalfx/framegen-metalfx'
w, h = 192, 128


def image(dx, dy):
    rgba = bytearray()
    for y in range(h):
        for x in range(w):
            value = round(124 + 38 * math.sin((x-dx) * .24) + 32 * math.cos((y-dy) * .29)
                        + 45 * math.sin((x-dx + y-dy) * .10))
            rgba.extend((value, value, value, 255))
    return bytes(rgba)


def call(process, request):
    payload = json.dumps(request).encode()
    process.stdin.write(struct.pack('=I', len(payload)) + payload)
    process.stdin.flush()
    length, = struct.unpack('=I', process.stdout.read(4))
    response = json.loads(process.stdout.read(length))
    if 'error' in response:
        raise RuntimeError(response['error'])
    return response


if __name__ == '__main__':
    with subprocess.Popen([host], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            print(call(proc, {'op': 'probe'}), flush=True)
            base = dict(op='mid', width=w, height=h, seconds=1/30)
            for i, (dx, dy) in enumerate([(6, 4), (6, 4), (-4, 6)]):
                sx, sy = (6, 4) if i == 1 else (0, 0)
                a, b, ref = image(sx, sy), image(sx+dx, sy+dy), image(sx+dx/2, sy+dy/2)
                request = dict(base, to=str(i+1), current=base64.b64encode(b).decode())
                request['from'] = str(i) if i != 2 else 'seek'
                if i != 1:
                    request['previous'] = base64.b64encode(a).decode()
                out = base64.b64decode(call(proc, request)['rgb'], validate=True)
                assert len(out) == w*h*3
                region = [y*w+x for y in range(16,h-16) for x in range(16,w-16)]
                midpoint = mean(abs(out[j*3] - ref[j*4]) for j in region)
                endpoint = min(mean(abs(frame[j*4] - ref[j*4]) for j in region) for frame in (a,b))
                print(f'pair {i+1}: midpoint MAE {midpoint:.2f}, nearest endpoint {endpoint:.2f}', flush=True)
                assert midpoint < endpoint*.85
            def jpeg(frame):
                command = ['ffmpeg', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{w}x{h}',
                           '-i', 'pipe:0', '-frames:v', '1', '-f', 'mjpeg', '-q:v', '2', 'pipe:1']
                return base64.b64encode(subprocess.check_output(command, input=frame)).decode()

            request = dict(base, encoding='jpeg', to='jpeg-right', previous=jpeg(a), current=jpeg(b))
            request['from'] = 'jpeg-left'
            encoded = base64.b64decode(call(proc, request)['jpeg'], validate=True)
            decoded = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo',
                                               '-pix_fmt', 'rgb24', 'pipe:1'], input=encoded)
            error = mean(abs(decoded[j*3] - ref[j*4]) for j in region)
            print(f'JPEG midpoint MAE {error:.2f}, nearest endpoint {endpoint:.2f}', flush=True)
            assert error < endpoint*.85
            for step, (sx, sy, dx, dy) in enumerate([(0, 0, 8, 4), (8, 4, 8, 4), (0, 0, -4, 8)]):
                request = dict(base, encoding='jpeg', factor=4, to=f'four-{step+1}', current=jpeg(image(sx+dx, sy+dy)))
                request['from'] = f'four-{step}' if step != 2 else 'jump'
                if step != 1:
                    request['previous'] = jpeg(image(sx, sy))
                phases = call(proc, request)['phases']
                assert len(phases) == 3
                for phase, jpg in zip((.25, .5, .75), phases):
                    output = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo',
                                                      '-pix_fmt', 'rgb24', 'pipe:1'], input=base64.b64decode(jpg))
                    candidates = [image(sx+dx*t, sy+dy*t) for t in (0, .25, .5, .75, 1)]
                    errors = [mean(abs(output[j*3] - expected[j*4]) for j in region) for expected in candidates]
                    assert errors.index(min(errors)) == int(phase*4), (step, phase, errors)
                    print(f'4× pair {step+1}, phase {phase:.2f}, MAE {min(errors):.2f}', flush=True)
        finally:
            proc.stdin.close()
