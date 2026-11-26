// Run from any directory: node benchmarks/optical-flow/run-legacy-api-compare.mjs [output.json] [WIDTHxHEIGHT...]
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const args = process.argv.slice(2);
const standalone = args.includes('--webgl-only');
const kernelsOnly = args.includes('--kernels-only');
const motionSequence = args.includes('--motion-sequence');
const qualityOption = args.find(arg => arg.startsWith('--quality-frames='));
const qualityFrames = qualityOption?.slice('--quality-frames='.length);
if (qualityOption && (!qualityFrames || standalone || kernelsOnly || motionSequence)) {
  throw Error('Use --quality-frames=DIRECTORY on its own with an output file and optional dimensions');
}
const rendererOption = args.find(arg => arg.startsWith('--renderer='));
const renderer = rendererOption ? rendererOption.slice('--renderer='.length).trim() : 'apple';
if (!/^[a-z0-9 ._-]{1,80}$/i.test(renderer)) throw Error('Expected a GPU name such as Intel, AMD or Apple');
const [outFile, ...dimensions] = args.filter(arg => arg !== rendererOption && arg !== qualityOption && !['--webgl-only','--kernels-only','--motion-sequence'].includes(arg));
if (standalone && (kernelsOnly || motionSequence)) throw Error('Motion comparison and kernel timings require both APIs');
const sizes = (dimensions.length ? dimensions : ['1280x720','1920x1080','3840x2160']).map(value => {
  if (!/^\d{2,4}x\d{2,4}$/.test(value)) throw Error('Expected WIDTHxHEIGHT');
  return value.split('x').map(Number);
});
const root = fileURLToPath(new URL('../../', import.meta.url));
const token = randomBytes(20).toString('hex');
const route = '/' + token;
// WebGPU is a secure-context API. An HTTP test hostname mapped to loopback
// makes the browser genuinely withhold it; the GL-only test checks this at runtime.
const hostname = standalone ? 'framegen-bench.test' : '127.0.0.1';
const allowed = new Set(['/benchmarks/optical-flow/legacy-api-compare.mjs','/benchmarks/optical-flow/legacy-page-playback.mjs', '/demo/test_720p.mp4','/demo/I0_0.png','/demo/I0_1.png']);
allowed.add('/benchmarks/optical-flow/legacy-motion-sequence.mjs');
allowed.add('/benchmarks/optical-flow/webgl-quality.mjs');
allowed.add('/docs/media/hero.gif');
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cache-Control': 'no-store' };
let resolveDone, rejectDone;
const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'POST' && path === route) {
      if (req.headers.origin !== 'http://' + hostname + ':' + server.address().port) {
        res.writeHead(403).end(); return;
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 5_000_000) throw Error('Report too large');
      }
      const data = JSON.parse(body);
      res.end('ok');
      if (data.error) rejectDone(Error(data.error));
      else if (data.result) resolveDone(data.result);
      else console.error(JSON.stringify(data));
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (path === route) {
      const script = `const send = x => fetch(location.pathname, {method:'POST',body:JSON.stringify(x)});
        try { const { ${standalone ? 'webglOnly' : 'run'}: run } = await import('/benchmarks/optical-flow/${qualityFrames ? 'webgl-quality' : 'legacy-api-compare'}.mjs');
          await send({result:await run(${JSON.stringify(sizes)}, send, ${JSON.stringify({kernelsOnly,renderer,motionSequence})})});
        } catch(e) { await send({error:String(e)+'\\n'+e.stack}); }`;
      res.writeHead(200, { ...headers, 'Content-Type':'text/html' }).end('<script type="module">'+script+'</script>');
      return;
    }
    const frame = qualityFrames && /^\/frames\/((?:park|ped|town|tree|rush)-(?:0\d|1[0-2])\.png)$/.exec(path);
    if (!frame && !allowed.has(path) && !/^\/extension\/src\/[\w-]+\.js$/.test(path)) { res.writeHead(404).end(); return; }
    const data = await readFile(frame ? join(qualityFrames, frame[1]) : join(root, path));
    const type = ({'.mp4':'video/mp4','.png':'image/png','.gif':'image/gif'})[posix.extname(path)] || 'text/javascript';
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]),data.length-1) : data.length-1;
      if (start > end) { res.writeHead(416).end(); return; }
      res.writeHead(206,{...headers,'Content-Type':type,'Content-Range':`bytes ${start}-${end}/${data.length}`,
        'Accept-Ranges':'bytes','Content-Length':end-start+1}).end(data.subarray(start,end+1));
    } else res.writeHead(200,{...headers,'Content-Type':type,'Content-Length':data.length,'Accept-Ranges':'bytes'}).end(data);
  } catch (err) { res.writeHead(500).end(); rejectDone(err); }
});
const profile = await mkdtemp(join(tmpdir(),'framegen-legacy-mac-'));
server.listen(0,'127.0.0.1');
await once(server,'listening');
const chrome = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : process.platform === 'win32' ? join(process.env.ProgramFiles || 'C:/Program Files','Google','Chrome','Application','chrome.exe')
  : 'google-chrome';
const browser = spawn(process.env.CHROME_PATH || chrome,
  ['--headless=new','--enable-gpu',...(process.platform === 'darwin' ? ['--use-angle=metal'] : []),'--no-first-run','--disable-sync','--disable-background-networking',
    '--disable-component-update','--fake-vsync-rate=120',...(standalone ? ['--host-resolver-rules=MAP framegen-bench.test 127.0.0.1','--no-proxy-server'] : []),'--disable-extensions','--user-data-dir='+profile,
    'http://'+hostname+':'+server.address().port+route], { stdio:['ignore','ignore','pipe'] });
let stderr = '';
browser.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
browser.once('error', rejectDone);
browser.once('exit', code => rejectDone(Error('Chrome exited '+code+' '+stderr)));
const timeout = setTimeout(() => rejectDone(Error('Benchmark timed out '+stderr)), 10*60*1000);
try {
  const result = await done;
  const json = JSON.stringify(result,null,2)+'\n';
  if (outFile) await writeFile(outFile,json);
  else process.stdout.write(json);
} finally {
  clearTimeout(timeout);
  if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
    const closed = once(browser,'exit');
    browser.kill();
    await closed;
  }
  server.closeAllConnections();
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:3});
}
