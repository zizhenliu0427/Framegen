// Run the real extension and one native host in an isolated macOS Edge profile.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [clip, backend, report, resolution = '720', canvas = '4k'] = process.argv.slice(2);
const binaries = { metal: 'metalfx/framegen-metalfx', imageio: 'metalfx-research/vt-imageio', turbo: 'metalfx-research/vt-turbo' };
if (!clip || !Object.hasOwn(binaries, backend) || !report || !['480', '720'].includes(resolution) || !['4k', 'hd'].includes(canvas)) {
  throw Error('Usage: node playback.mjs clip-4k30.mp4 metal|imageio|turbo report.json [480|720] [4k|hd]');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const ext = await realpath(join(root, 'extension'));
const host = join(root, 'output', binaries[backend]);
await access(host);
const { size } = await stat(clip);
const token = randomBytes(16).toString('hex');
const config = { token, expected: backend === 'metal' ? 'Apple' : 'VideoToolbox', res: Number(resolution), canvas4k: canvas === '4k' };

async function measure({ token, expected, res, canvas4k }) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let serial = 0;
  function request(command, payload) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const onMessage = ({ data }) => {
        if (data?.source !== 'framegen-product-bench-extension' || data.id !== id || data.token !== token) return;
        clearTimeout(timeout);
        removeEventListener('message', onMessage);
        if (data.ok) resolve(data.value);
        else reject(Error(data.error));
      };
      const timeout = setTimeout(() => {
        removeEventListener('message', onMessage);
        reject(Error(`Timeout waiting for ${command}`));
      }, command === 'ping' ? 500 : 30000);
      addEventListener('message', onMessage);
      postMessage({ source: 'framegen-product-bench-fixture', id, command, payload, token }, location.origin);
    });
  }
  const submit = value => fetch('/' + token, { method: 'POST', body: JSON.stringify(value) });
  try {
    for (let i = 0; i < 20; i++) { try { await request('ping'); break; } catch {} }
    await document.querySelector('video').play();
    await sleep(200);
    await request('configure', { fgMethod: 'metalFX', res, canvas4k, factor: 4, limitToDisplay: false, duplicateFrames: 'off' });
    const device = await request('prepare');
    if (!device.gpu?.includes(expected)) throw Error('Unexpected host: ' + JSON.stringify(device));
    await request('start');
    await sleep(5500);
    const first = await request('snapshot');
    const start = performance.now();
    await sleep(10000);
    const last = await request('snapshot');
    const seconds = (performance.now() - start) / 1000;
    const completed = last.stream.returned - first.stream.returned;
    const phases = last.stream.presentedPhases.map((n, i) => n - first.stream.presentedPhases[i]);
    const mids = last.status.pacer.counters.presented_mids - first.status.pacer.counters.presented_mids;
    if (last.errors.length || completed <= 0 || mids <= 0 || phases.reduce((a,b) => a + b, 0) !== mids ||
        [first, last].some(s => s.status.pool.height !== res || s.status.fgMethod !== 'metalFX')) {
      throw Error('Incomplete sample: ' + JSON.stringify({ phases, completed, mids, errors: last.errors, pool: last.status.pool }));
    }
    await request('stop');
    await submit({ device, res, canvas4k, seconds, completed, completed_pairs_per_second: completed / seconds,
      presented_intermediates: mids, presented_by_phase: phases, callback_hz: last.status.browserCallbackHz,
      first: first.stream, last: last.stream, counters: last.status.pacer.counters });
  } catch (err) { await submit({ error: String(err) }); }
}

let finish;
const result = new Promise(resolve => { finish = resolve; });
const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/' + token) {
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 1024 * 1024) throw Error('Oversized report');
        chunks.push(chunk);
      }
      finish(JSON.parse(Buffer.concat(chunks)));
      res.end('ok');
    } catch (err) { res.writeHead(400).end(); finish({ error: String(err) }); }
  } else if (req.url === '/clip.mp4') {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = Number(range?.[1] || 0), end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) return res.writeHead(416).end();
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes', ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
    const stream = createReadStream(clip, { start, end });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } else if (req.url === `/?framegenProductBench=1&framegenBenchToken=${token}`) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<video autoplay muted loop style="width:3840px;height:auto" src="/clip.mp4"></video><script>(${measure})(${JSON.stringify(config)})</script>`);
  } else res.writeHead(404).end();
});
const profile = await mkdtemp(join(tmpdir(), 'framegen-vt-playback-'));
let edge, exited, timeout;
try {
  const id = createHash('sha256').update(ext).digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  const folder = join(profile, 'NativeMessagingHosts');
  await mkdir(folder);
  await writeFile(join(folder, 'org.framegen.metalfx.json'), JSON.stringify({ name: 'org.framegen.metalfx', description: 'Framegen benchmark',
    type: 'stdio', path: host, allowed_origins: [`chrome-extension://${id}/`] }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  edge = spawn(process.env.EDGE_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ['--headless=new', '--enable-gpu', '--use-angle=metal', '--fake-vsync-rate=120', '--force-device-scale-factor=1',
      '--window-size=3880,2250', '--no-first-run', '--disable-sync', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
      '--user-data-dir=' + profile, '--disable-extensions-except=' + ext, '--load-extension=' + ext,
      `http://127.0.0.1:${server.address().port}/?framegenProductBench=1&framegenBenchToken=${token}`], { stdio: 'ignore' });
  exited = new Promise(resolve => edge.once('close', resolve));
  edge.once('error', err => finish({ error: String(err) }));
  edge.once('exit', () => finish({ error: 'Edge exited before reporting' }));
  timeout = setTimeout(() => finish({ error: 'Edge benchmark timed out' }), 80000);
  const data = await result;
  if (data.error) throw Error(data.error);
  await writeFile(report, JSON.stringify(data, null, 2) + '\n');
  console.log(`${data.completed_pairs_per_second.toFixed(2)} pairs/s, ${data.presented_intermediates} intermediate presentations`);
} finally {
  clearTimeout(timeout);
  edge?.kill();
  await exited;
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
