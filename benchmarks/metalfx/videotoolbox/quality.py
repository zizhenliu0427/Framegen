"""Generate the Edge 4K quality comparison from 37 consecutive PNGs per scene."""
import argparse
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import secrets
import struct
import subprocess
import tempfile
import threading

BENCH = Path(__file__).resolve().parent
ROOT = BENCH.parents[2]
SCENES = ('Jockey', 'ReadySetGo')
EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'


def summarize(rows):
    summary = {}
    for scene in ('全部', *SCENES):
        summary[scene] = {}
        for method in ('Flow New', 'MetalFX', 'VideoToolbox'):
            group = [r for r in rows if r['method'] == method and scene in ('全部', r['scene'])]
            if len(group) != (54 if scene == '全部' else 27):
                raise ValueError(f'Incomplete {scene} / {method} sequence')
            temporal = [r['time'] for r in group if 'time' in r]
            psnr = 10 * math.log10(255**2 * sum(r['count'] for r in group) / sum(r['motion'] for r in group))
            summary[scene][method] = dict(withheld_frames=len(group), motion_rgb_psnr_db=round(psnr, 3),
                temporal_rgb_error_change=round(sum(r['sum'] for r in temporal) / sum(r['n'] for r in temporal), 3))
    return summary


def run(fixtures, output):
    for scene in SCENES:
        for i in range(37):
            if not (fixtures / f'{scene}-{i:02}.png').is_file():
                raise FileNotFoundError(f'Missing {scene}-{i:02}.png')
    output.mkdir(exist_ok=True, parents=True)
    token = secrets.token_hex(24)
    done = threading.Event()
    errors = []
    hosts = {}
    host_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, data, kind, status=200):
            self.send_response(status)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == '/' + token:
                self.reply(b'<script type="module" src="/quality.mjs"></script>', 'text/html')
            elif self.path == '/quality.mjs':
                self.reply((BENCH / 'quality.mjs').read_bytes(), 'application/javascript')
            elif re.fullmatch(r'/frames/(Jockey|ReadySetGo)-\d\d\.png', self.path):
                self.reply((fixtures / Path(self.path).name).read_bytes(), 'image/png')
            elif re.fullmatch(r'/extension/(src|engine)/[\w-]+\.js', self.path) and (ROOT / self.path[1:]).is_file():
                self.reply((ROOT / self.path[1:]).read_bytes(), 'application/javascript')
            else:
                self.send_error(404)

        def do_POST(self):
            prefix = '/' + token + '/'
            if not self.path.startswith(prefix):
                return self.send_error(404)
            action = self.path[len(prefix):]
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 8 * 1024 * 1024:
                    return self.send_error(413)
                data = self.rfile.read(size)
                if action in ('host/metal', 'host/vt'):
                    with host_lock:
                        host = hosts[action]
                        host.stdin.write(struct.pack('=I', size) + data)
                        host.stdin.flush()
                        length, = struct.unpack('=I', host.stdout.read(4))
                        if not 0 < length < 1024 * 1024:
                            raise ValueError('Invalid native reply length')
                        result = host.stdout.read(length)
                        reply = json.loads(result)
                        if 'error' in reply:
                            raise RuntimeError(reply['error'])
                    return self.reply(result, 'application/json')
                if re.fullmatch(r'img/(Jockey|ReadySetGo)-\d\d', action):
                    (output / (action[4:] + '.png')).write_bytes(data)
                elif action == 'done':
                    raw = json.loads(data)
                    report = dict(device=raw['methods'], summary=summarize(raw['rows']), per_frame=raw['rows'])
                    (output / 'quality.json').write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
                elif action == 'fail':
                    raise RuntimeError(data.decode())
                elif action != 'progress':
                    return self.send_error(404)
                self.reply(b'ok', 'text/plain')
                if action == 'done':
                    done.set()
            except Exception as exc:
                errors.append(str(exc))
                done.set()
                self.reply(str(exc).encode(), 'text/plain', 500)

    with ExitStack() as stack:
        for key, name in [('host/metal', 'metalfx/framegen-metalfx'), ('host/vt', 'metalfx-research/vt-turbo')]:
            proc = stack.enter_context(subprocess.Popen([ROOT / 'output' / name], stdin=subprocess.PIPE, stdout=subprocess.PIPE))
            stack.callback(proc.kill)
            hosts[key] = proc
        server = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), Handler))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        profile = stack.enter_context(tempfile.TemporaryDirectory())
        edge = stack.enter_context(subprocess.Popen([os.environ.get('EDGE_PATH', EDGE), '--headless=new', '--no-first-run',
            '--disable-sync', '--disable-background-networking', '--enable-gpu', '--use-angle=metal',
            '--user-data-dir=' + profile, f'http://127.0.0.1:{server.server_port}/{token}'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        stack.callback(edge.terminate)
        if not done.wait(240):
            raise TimeoutError('Edge quality comparison timed out')
        if errors:
            raise RuntimeError(errors[0])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fixtures', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    run(args.fixtures, args.output)
