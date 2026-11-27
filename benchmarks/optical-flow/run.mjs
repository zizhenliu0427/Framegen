import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || join(repo, '.bench/flow-compare'));
const fgMethod = process.argv.includes('--old') ? 'flowLegacy' : 'flow';
const ultra = process.argv.includes('--ultra');
const windows = ultra && process.argv.includes('--windows');
const film = windows && process.argv.includes('--film');
const edge = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const groups = process.argv.includes('--sequence') ? JSON.parse(await readFile(join(fixtures, 'cases.json'), 'utf8'))
  : ultra ? ['Beauty', 'Bosphorus', 'Jockey'].flatMap(scene => Array.from({length:4}, (_, i) => ({
    scene, center:14+144*i, frames:Array.from({length:5}, (_, j) => `${scene}-${String(5*i+j).padStart(2,'0')}.png`),
  })))
  : ['Beauty', 'Bosphorus', 'Jockey'].flatMap(scene => Array.from({ length: 12 }, (_, i) => ({
  scene, center: 14 + 48 * i, preview: i === 5, crop: scene === 'Jockey' ? [628, 352] : null,
  frames: [0, 1, 2].map(j => scene + '-' + String(3 * i + j).padStart(2, '0') + '.png'),
})));
const scenes = [...new Set(groups.map(group => group.scene))];
const files = new Set(groups.flatMap(group => [...group.frames, ...(group.native ? [group.native] : [])]));
if ([...files].some(name => !/^[\w-]+\.png$/.test(name))) throw Error('Invalid fixture name');
const nonce = randomUUID();
const temp = await mkdtemp(join(tmpdir(), 'framegen-flow-'));
const ext = join(temp, 'extension-test');
for (const path of ['extension/engine', 'extension/src/engine.js', 'extension/src/native-methods.js', 'web/flyhigh_phase_bench.mjs', 'benchmarks/windows/ultra.mjs',
  'extension/src/metalfx-player.js', 'extension/src/native-static-detail.js', 'extension/src/videotoolbox-hdr.js', 'extension/src/vfg-video.js',
  'benchmarks/optical-flow/compare.mjs', 'benchmarks/optical-flow/phases.mjs', 'extension/src/flow-shader.js', 'extension/src/flow-pyramid.js',
  'extension/src/flow-inpaint.js', 'extension/src/flow-refinement.js', 'extension/src/optical-flow.js',
  'extension/src/previous-flow-shader.js', 'extension/src/previous-flow-pyramid.js']) {
  await cp(join(repo, path), join(ext, path), { recursive: true });
}
await writeFile(join(ext, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Frame interpolation benchmark',
  version: '1', host_permissions: ['http://127.0.0.1/*'],
  permissions:windows ? ['nativeMessaging'] : [],
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
  background: { service_worker: 'launch.js' } }));
await writeFile(join(ext, 'bench.html'), '<meta charset="utf-8"><script type="module" src="bench.js"></script>');
const resultDir = join(fixtures, windows ? 'results-windows' : ultra ? 'results-ultra' : fgMethod === 'flowLegacy' ? 'results-old' : 'results');
await mkdir(resultDir, { recursive: true });
if (film) await mkdir(join(resultDir, 'film'), {recursive:true});
let finish;
const finished = new Promise(resolve => { finish = resolve; });
const server = createServer(async (req, res) => {
  try {
    const path = req.url.slice(1);
    if (req.method === 'GET' && files.has(path)) {
      res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(await readFile(join(fixtures, path)));
    } else if (req.method === 'POST' && path === nonce) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      if (film && scenes.includes(payload.scene) && Number.isSafeInteger(payload.index) && payload.index >= 0 && payload.index <= 4*groups.length) {
        await writeFile(join(resultDir,'film',`${payload.scene}-${String(payload.index).padStart(4,'0')}.png`),Buffer.from(payload.image,'base64'));
      } else if (scenes.includes(payload.preview)) {
        await writeFile(join(resultDir, payload.preview + '.png'), Buffer.from(payload.image, 'base64'));
      } else if (payload.rows) {
        await writeFile(join(resultDir, 'scores.json'), JSON.stringify(payload, null, 2));
        console.log('Completed', payload.rows.length, 'triplets on', payload.gpu, 'at', payload.precision, resultDir);
        finish(true);
      } else { console.error(payload.error); finish(false); }
      res.end('ok');
    } else { res.writeHead(404); res.end(); }
  } catch (error) { console.error(error); res.end(); finish(false); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/';
let background = '';
if (windows) {
  const { registerBenchmarkHost } = await import('../windows/edge-host.mjs');
  const name = await registerBenchmarkHost(repo, ext, temp);
  background = (await readFile(join(repo, 'extension/background.js'), 'utf8')).replace('org.framegen.windows', name);
}
await writeFile(join(ext, 'launch.js'), background + '\n' +
  "chrome.runtime.onInstalled.addListener(() => chrome.tabs.create({url:chrome.runtime.getURL('bench.html')}));");
await writeFile(join(ext, 'bench.js'), `
import { compare } from './benchmarks/${ultra ? 'windows/ultra' : 'optical-flow/compare'}.mjs';
const base = ${JSON.stringify(base)};
const send = payload => fetch(base + ${JSON.stringify(nonce)}, { method:'POST', body:JSON.stringify(payload) });
try {
  const read = async file => {
    const response = await fetch(base + file);
    if (!response.ok) throw Error('Missing '+file);
    const bitmap = await createImageBitmap(await response.blob());
    const {width,height} = bitmap;
    if(width!==1920||height!==1080) throw Error('Expected 1080p fixture');
    const ctx = new OffscreenCanvas(width,height).getContext('2d', {willReadFrequently:true});
    ctx.drawImage(bitmap,0,0); bitmap.close();
    return ctx.getImageData(0,0,width,height).data;
  };
  await send(await compare({width:1920,height:1080,windows:${windows},fgMethod:${JSON.stringify(fgMethod)},groups:${JSON.stringify(groups)},read,
    savePreview:(preview,image)=>send({preview,image}), saveFrame:${film ? '(scene,index,image)=>send({scene,index,image})' : 'null'}}));
} catch(error){await send({error:String(error)+' '+error.stack})}
`);
const browser = spawn(edge, ['--headless=new', '--disable-sync', '--no-first-run', '--disable-background-networking',
  '--disable-component-update', '--disable-default-apps', '--user-data-dir=' + join(temp, 'profile'),
  '--disable-extensions-except=' + ext, '--load-extension=' + ext, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
browser.on('error', e => { console.error(e); finish(false); });
const timeout = setTimeout(() => { console.error('Edge benchmark timed out'); finish(false); }, ultra ? 420000 : 150000);
try { process.exitCode = await finished ? 0 : 1; }
finally {
  clearTimeout(timeout);
  const exited = new Promise(resolve => browser.once('close', resolve));
  if (browser.exitCode === null && browser.kill()) await exited;
  server.closeAllConnections();
  server.close();
  await rm(temp, {recursive:true, force:true, maxRetries:5});
}
