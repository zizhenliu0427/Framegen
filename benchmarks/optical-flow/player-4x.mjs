import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, cp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const [mediaPath, dimensions, method, vendor, adapterLuid] = process.argv.slice(2);
if (!mediaPath || !/^\d{2,4}x\d{2,4}$/.test(dimensions) || !['flowLegacy', 'flow'].includes(method) || !vendor) {
  throw Error('Usage: node benchmarks/optical-flow/player-4x.mjs clip.mp4 WIDTHxHEIGHT flowLegacy|flow vendor [adapterLuid]');
}
const [width,height] = dimensions.split('x').map(Number);
const token = randomBytes(16).toString('hex');
const profile = await mkdtemp(join(tmpdir(), 'framegen-player-smoke-'));
const media = await readFile(resolve(mediaPath));
let finish;
const done = new Promise(r => finish = r);
async function fixture(config) {
  const sleep = ms => new Promise(r=>setTimeout(r,ms));
  const token = new URL(location.href).searchParams.get('framegenBenchToken');
  const log = value => fetch('/'+token, {method:'POST',body:JSON.stringify(value)});
  let seq=0;
  function ask(command,payload) {
    const id=++seq;
    return new Promise((resolve,reject)=>{
      function on(e) {
        const m=e.data;
        if(m?.source!=='framegen-product-bench-extension'||m.id!==id||m.token!==token)return;
        clearTimeout(timer);removeEventListener('message',on);
        m.ok?resolve(m.value):reject(Error(m.error));
      }
      const timer=setTimeout(()=>{removeEventListener('message',on);reject(Error('timeout '+command))},command==='ping'?500:30000);
      addEventListener('message',on);
      postMessage({source:'framegen-product-bench-fixture',token,id,command,payload},location.origin);
    });
  }
  try {
    for(let i=0;i<20;i++){try{await ask('ping');break}catch{}}
    const video=document.querySelector('video');await video.play(); await sleep(200);
    await ask('configure',{fgMethod:config.method,factor:4,maxRes:config.width>1920 || config.height>1080 ? 2160 : 1080,limitToDisplay:false,anime:false,duplicateFrames:'off',rtxVideo:'off',sr:false,fg:true});
    const prep=await ask('prepare'); await log(prep); if(!String(prep.actualVendor || '').toLowerCase().includes(config.vendor.toLowerCase()))throw Error('GPUDevice vendor mismatch: '+JSON.stringify(prep));
    await log(await ask('start'));await sleep(5500);
    const first=await ask('snapshot');const t0=performance.now();await sleep(10000);const last=await ask('snapshot');const dt=(performance.now()-t0)/1000;
    const v=last.status,c=v.pacer?.counters,p=first.status.pacer?.counters;const delta=k=>(c?.[k]??0)-(p?.[k]??0);
    if ([first.status.pool,v.pool].some(size=>size?.width!==config.width||size?.height!==config.height)) throw Error('Unexpected pool: '+JSON.stringify(v.pool)); if(v.fgMethod!==config.method) throw Error('wrong Flow mode '+v.fgMethod); await log({method:v.fgMethod,seconds:dt,pool:v.pool,requested:4,factor:v.factor,sourceHz:v.pacer?.source_hz,callbackHz:v.browserCallbackHz, pair:v.pairMs,mid:v.midMs,present:v.pacer?.present_cost_ms,sources:delta('presented_sources'),mids:delta('presented_mids'),drops:delta('drops'),ticks:delta('ticks'),gpuSkipped:delta('pairs_skipped_gpu'),errors:last.errors,rate:v.rateState,plan:v.pacer?.plan,stream:last.stream});await ask('stop');await log({done:true});
  } catch(e) {await log({done:false,error:String(e)});}
}
const server = createServer(async(req,res)=>{
  if(req.url==='/'+token && req.method==='POST'){
    let body='';for await(const chunk of req)body+=chunk;
    let msg=JSON.parse(body);console.log(JSON.stringify(msg));res.end('ok');if('done' in msg)finish(msg.done);return;
  }
  if(req.url==='/clip.mp4'){
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
    const start=Number(range?.[1]||0),end=range?.[2]?Number(range[2]):media.length-1;
    res.writeHead(range?206:200,{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1,...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+media.length}:{})});res.end(media.subarray(start,end+1));return;
  }
  res.writeHead(200,{'Content-Type':'text/html'});res.end('<video autoplay muted loop style="width:'+width+'px;height:auto" src="/clip.mp4"></video><script>('+fixture.toString()+')('+JSON.stringify({width,height,method,vendor}).replaceAll('<','\\u003c')+')</script>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const ext=join(profile,'instrumented-extension');
await cp(resolve('extension'),ext,{recursive:true});
const bridge=join(ext,'src/bench.js');const orig=await readFile(bridge,'utf8');await writeFile(bridge,orig.replace('return { engine: backend.class', 'return { actualVendor: backend.device.adapterInfo?.vendor, actualDescription: backend.device.adapterInfo?.description, engine: backend.class'));
const edge=spawn(process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',['--headless=new','--use-angle=d3d11',...(adapterLuid ? ['--use-adapter-luid='+adapterLuid] : []),'--use-webgpu-power-preference=force-low-power','--fake-vsync-rate='+(process.env.BENCH_REFRESH_HZ || 240),'--force-device-scale-factor=1','--window-size='+Math.max(2000,width+40)+','+Math.max(1250,height+90),'--no-first-run','--disable-sync','--disable-background-networking','--autoplay-policy=no-user-gesture-required','--user-data-dir='+profile,'--disable-extensions-except='+ext,'--load-extension='+ext,'http://127.0.0.1:'+server.address().port+'/?framegenProductBench=1&framegenBenchToken='+token],{windowsHide:true,stdio:'ignore'});
edge.on('error', error => { console.error(error); finish(false); });
const timeout=setTimeout(()=>finish(false),80000);
try {process.exitCode=await done?0:1;}finally{clearTimeout(timeout);edge.kill();server.closeAllConnections();server.close();}
