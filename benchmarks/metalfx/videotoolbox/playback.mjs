// Run the real extension in an isolated Edge profile.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOWS_FG, isWindowsFG, maxNativeFactor } from '../../../extension/src/native-methods.js';

const [clip, backend, report, resolution = '720', canvas = '4k', rate = 'fixed'] = process.argv.slice(2);
const binaries = { videoToolbox: 'metalfx/framegen-videotoolbox', metal: 'metalfx/framegen-metalfx', imageio: 'metalfx-research/vt-imageio', turbo: 'metalfx-research/vt-turbo' };
const pure = ['flyhigh', 'flow', 'flowWebGL'].includes(backend), windows = isWindowsFG(backend), onWindows = process.platform === 'win32';
const sizes = ['288', '360', '480', '720', ...(pure || windows ? ['1080'] : []), ...(backend === 'winVFG' ? ['1440','2160'] : [])];
const rates = ['fixed','auto','2', ...(pure ? ['hz'] : []), ...(backend === 'winVFG' ? ['4','8'] : [])];
if (!clip || !(pure || windows || Object.hasOwn(binaries, backend)) || !report || !sizes.includes(resolution) || !['4k', 'hd'].includes(canvas) || !rates.includes(rate)) {
  throw Error('Usage: node playback.mjs clip.mp4 backend report.json [resolution] [4k|hd] [fixed|auto|2|4|8|hz]');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const ext = await realpath(join(root, 'extension'));
const host = pure ? null : join(root, 'output', windows ? 'windows/framegen-windows.exe' : binaries[backend]);
if (host) await access(host);
const { size } = await stat(clip);
const token = randomBytes(16).toString('hex');
const visible = process.env.FRAMEGEN_BENCH_VISIBLE === '1';
const checkRamp = process.env.FRAMEGEN_BENCH_HDR_RAMP === '1';
const checkMotion = process.env.FRAMEGEN_BENCH_HDR_MOTION === '1';
const sampleSeconds = Number(process.env.FRAMEGEN_BENCH_SECONDS || 10);
const measureCapture = process.env.FRAMEGEN_BENCH_CAPTURE === '1';
const saveTrace = process.env.FRAMEGEN_BENCH_TRACE === '1';
const hdrTransfer = process.env.FRAMEGEN_BENCH_HDR || null;
if (measureCapture && (!pure || rate !== 'hz')) throw Error('Capture timing requires FlyHigh or Flow with Match display');
const hdrLevels = process.env.FRAMEGEN_BENCH_HDR_LEVELS?.split(',').map(Number);
const levelsRange = process.env.FRAMEGEN_BENCH_HDR_RANGE || 'limited';
if (!['full','limited'].includes(levelsRange)) throw Error('Expected full or limited HDR fixture range');
if (hdrLevels && (!hdrTransfer || hdrLevels.length !== 2 || !hdrLevels.every(Number.isFinite))) throw Error('Expected two HDR luma codes');
if (hdrTransfer && ((!pure && !['videoToolbox','winVFG','winDLSS'].includes(backend)) || !['pq','hlg'].includes(hdrTransfer))) throw Error('Unsupported HDR backend or transfer function');
if (!(sampleSeconds >= 1 && sampleSeconds <= 300)) throw Error('Expected a 1–300 second sample');
const config = { token, checkAlternation:process.env.FRAMEGEN_BENCH_HDR_ALTERNATION === '1', expected: pure ? '' : windows ? WINDOWS_FG[backend] : backend === 'metal' ? 'Apple' : 'VideoToolbox',
  method: pure || windows || backend === 'videoToolbox' ? backend : 'metalFX', factor: rate === 'fixed' ? maxNativeFactor(backend) : Number(rate) || rate, res: Number(resolution), canvas4k: canvas === '4k', sampleSeconds, measureCapture, checkMotion, checkRamp, hdrTransfer, hdrLevels, levelsRange, saveTrace };

async function measure({ token, expected, method, factor, res, canvas4k, sampleSeconds, measureCapture, checkMotion, checkRamp, checkAlternation, hdrTransfer, hdrLevels, levelsRange, saveTrace }) {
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
  let trace;
  const submit = value => fetch('/' + token, { method: 'POST', body: JSON.stringify({...value, trace}) });
  try {
    for (let i = 0; i < 20; i++) { try { await request('ping'); break; } catch {} }
    await document.querySelector('video').play();
    await sleep(200);
    const nativeVfg = method === 'winVFG';
    const settings = {fgMethod:method, res, maxRes:canvas4k ? 2160 : 1080, factor, limitToDisplay:factor === 'auto' || factor === 'hz',
      ...(nativeVfg ? {rtxVideo:'off', sr:false, fillDisplay:true} : {}),
      duplicateFrames:factor === 'hz' || nativeVfg ? 'auto' : 'off', ...(hdrTransfer ? {nativeHdr:'real'} : measureCapture ? {nativeHdr:'off'} : {})};
    await request('configure', settings);
    const device = await request('prepare');
    if (!device.gpu?.includes(expected)) throw Error('Unexpected host: ' + JSON.stringify(device));
    const source = document.querySelector('video');
    if (source.currentTime > 1) {
      const seek = new Promise(resolve => source.addEventListener('seeked', resolve, {once:true}));
      source.currentTime = 0; await seek;
    }
    await request('start');
    if (nativeVfg) await request('measureNativeDraws');
    await sleep(5500);
    if (measureCapture) await request('measureCapture');
    const firstQuality = (measureCapture || nativeVfg) && source.getVideoPlaybackQuality();
    const first = await request('snapshot');
    const start = performance.now();
    const startMedia = source.currentTime;
    let waits = 0, visibilityChanges = 0;
    if (measureCapture) {
      source.addEventListener('waiting', () => waits++);
      document.addEventListener('visibilitychange', () => visibilityChanges++);
    }
    const samples = [];
    let timer;
    if (factor === 'auto') timer = setInterval(async () => {
      try {
        const state = await request('snapshot');
        samples.push({ms:performance.now()-start, pool:state.status.pool, factor:state.status.factor, rate:state.status.rateLabel,
          mids:state.nativeDraws?.mids ?? state.status.pacer?.counters.presented_mids, returned:state.stream?.returned,
          sourceHz:state.status.pacer?.source_hz, displayHz:state.status.pacer?.display?.display_hz,
          delayMs:state.status.pacer?.delay_ms, mediaTime:source.currentTime});
      } catch {}
    }, 1000);
    await sleep(sampleSeconds * 1000);
    clearInterval(timer);
    const last = await request('snapshot');
    const seconds = (performance.now() - start) / 1000;
    const draws = nativeVfg ? Object.fromEntries(Object.entries(last.nativeDraws).map(([key, value]) =>
      [key, value - first.nativeDraws[key]])) : null;
    const playback = nativeVfg ? {draws, media_start_s:startMedia, media_end_s:source.currentTime, pool:last.status.pool,
      source_frames:source.getVideoPlaybackQuality().totalVideoFrames-firstQuality.totalVideoFrames,
      dropped_source_frames:source.getVideoPlaybackQuality().droppedVideoFrames-firstQuality.droppedVideoFrames} : {};
    const hdrPlayback = hdrTransfer && last.status.hdrVideo && first.status.hdrVideo ? {
      hdrVideo:last.status.hdrVideo, presented_track_frames:last.status.hdrVideo.frames-first.status.hdrVideo.frames,
      dropped_track_frames:last.status.hdrVideo.droppedFrames-first.status.hdrVideo.droppedFrames,
    } : {};
    if (measureCapture) {
      const times = (await request('captureTimes')).sort((a,b) => a-b);
      if (!times.length || last.errors.length || last.status.fgMethod !== method ||
          (last.status.hdrVideo?.transfer ?? null) !== hdrTransfer) throw Error('Incomplete capture sample: '+JSON.stringify({
            samples:times.length, errors:last.errors, track:last.status.hdrVideo, method:last.status.fgMethod}));
      const count = key => last.status.pacer.counters[key] - first.status.pacer.counters[key];
      const presented = hdrTransfer ? last.stream.presentedHdrMids - first.stream.presentedHdrMids : count('presented_mids');
      const lastQuality = source.getVideoPlaybackQuality();
      const elapsed = (performance.now()-start)/1000, endMedia = source.currentTime;
      if (saveTrace) trace = await request('trace');
      let alternation;
      if (checkAlternation) {
        await request('stop');
        await request('configure', {...settings, factor:2, limitToDisplay:false, duplicateFrames:'off'});
        await request('start');
        await sleep(1800);
        alternation = {factor:2, ...await request('hdrAlternation')};
      }
      await request('stop');
      await submit({device, res, factor, pool:last.status.pool, hdrTransfer, hdrCodec:last.stream?.hdrCodec ?? null, seconds:elapsed, media_time_start:startMedia, media_time_end:endMedia,
        waits, visibility_changes:visibilityChanges, visibility:document.visibilityState, alternation,
        callback_hz:last.status.browserCallbackHz, hud_fps:last.status.fps, estimated_source_hz:last.status.pacer.source_hz,
        capture_count:times.length, capture_median_ms:times[Math.floor(times.length/2)],
        capture_p95_ms:times[Math.floor(times.length*0.95)], accepted_sources:count('sources'),
        history_breaks:count('history_breaks'), presented_intermediates:presented,
        cuts:count('cuts'), holds:count('holds'), requests:count('requests'),
        source_frames:lastQuality.totalVideoFrames-firstQuality.totalVideoFrames,
        dropped_source_frames:lastQuality.droppedVideoFrames-firstQuality.droppedVideoFrames,
        dropped_track_frames:hdrTransfer ? last.status.hdrVideo.droppedFrames-first.status.hdrVideo.droppedFrames : null,
        presented_track_frames:hdrTransfer ? last.status.hdrVideo.frames-first.status.hdrVideo.frames : null});
      return;
    }
    if (hdrTransfer && (!last.stream || last.stream.hdrTransfer !== hdrTransfer ||
        last.status.hdrVideo?.transfer !== hdrTransfer || !(last.status.hdrVideo.frames > first.status.hdrVideo?.frames))) {
      throw Error('HDR video track failed: ' + JSON.stringify({errors:last.errors, stream:last.stream, track:last.status.hdrVideo,
        playback, mediaReady:source.readyState, paused:source.paused, counters:last.status.pacer?.counters, samples}));
    }
    if (saveTrace) trace = await request('trace');
    const measured = hdrLevels ? await request('hdrLevels', {checkRamp, sourceFull:levelsRange === 'full'}) : null;
    const expectedCode = (code, full) => {
      const signal = levelsRange === 'full' ? code / 1023 : (code - 64) / 876;
      return full ? signal * 1023 : 64 + signal * 876;
    };
    if (hdrLevels && (!measured.length || measured.some(({levels, fullRange}) =>
        typeof fullRange !== 'boolean' || levels.some((level, i) => Math.abs(level - expectedCode(hdrLevels[i], fullRange)) > 5))))
      throw Error('Native HDR highlights changed: ' + JSON.stringify(measured));
    const chroma = (code, full) => 512 + (code-512)*(full ? 1023 : 896)/(levelsRange === 'full' ? 1023 : 896);
    if (checkRamp && measured.some(({ramp, fullRange}) => !ramp || ramp.distinct <= 256 || ramp.p95Error > 5 ||
        Math.abs(ramp.u-chroma(480,fullRange))>5 || Math.abs(ramp.v-chroma(552,fullRange))>5)) throw Error('10-bit ramp or chroma changed: '+JSON.stringify(measured));
    const mids = last.status.pacer.counters.presented_mids - first.status.pacer.counters.presented_mids;
    const motion = [];
    if (checkMotion) {
      for (let n = 0; n < 5; ++n) motion.push(await request('hdrMotion'));
      for (const {from, to, actual, t} of motion) {
        const displacement = to[0]-from[0];
        if (actual.some((x,i) => Math.abs(x-(from[i]+(to[i]-from[i])*t)) > Math.max(2,displacement*0.24)))
          throw Error('Incorrect HDR moving edges: '+JSON.stringify(motion));
      }
    }
    const completed = last.stream.returned - first.stream.returned;
    const phases = last.stream.presentedPhases?.map((n, i) => n - first.stream.presentedPhases[i]);
    if (!['flyhigh', 'flow', 'flowWebGL'].includes(method) && (last.errors.length || first.stream.lastError || last.stream.lastError || (factor === 'auto' ? !samples.some((s,i) => i && s.mids > samples[i-1].mids) :
      (completed <= 0 || mids <= 0 || (!hdrTransfer && phases.reduce((a,b) => a + b, 0) !== (draws?.mids ?? mids)) ||
       (hdrTransfer && !phases.some(Boolean)))) ||
        [first, last].some(s => (factor !== 'auto' && Math.abs(s.status.pool.height-res)>1) || s.status.fgMethod !== method))) {
      throw Error('Incomplete sample: ' + JSON.stringify({ phases, completed, mids, errors: last.errors, stream:last.stream,
        pool:last.status.pool, delay:last.status.pacer?.delay_ms, track:last.status.hdrVideo, counters:last.status.pacer?.counters }));
    }
    if (hdrTransfer) {
      const video = document.querySelector('video');
      const seeked = new Promise(resolve => video.addEventListener('seeked', resolve, {once:true}));
      video.currentTime = Math.max(0, video.currentTime - 3);
      await seeked;
      const afterSeek = await request('snapshot');
      const presented = state => state.nativeDraws?.mids ?? state.stream?.presentedHdrMids ?? state.stream?.presentedPhases?.reduce((total, value) => total + value, 0) ?? 0;
      let resumed = false;
      for (let attempt = 0; attempt < 12 && !resumed; ++attempt) {
        await sleep(250);
        const current = await request('snapshot');
        resumed = current.status.hdrVideo?.transfer === hdrTransfer && presented(current) > presented(afterSeek);
      }
      if (!resumed) {
        const state = await request('snapshot');
        throw Error('HDR interpolation did not resume after seek: '+JSON.stringify({media:video.currentTime,
          paused:video.paused, ready:video.readyState, errors:state.errors, rate:state.status.rateLabel,
          draws:state.nativeDraws, afterDraws:afterSeek.nativeDraws, stream:state.stream, playback, samples}));
      }
    }
    await request('stop');
    if (hdrTransfer) {
      await request('configure', {fgMethod:method, nativeHdr:'original', fg:true});
      const original = await request('start');
      if (original.running || document.querySelector('framegen-video')) throw Error('Keep original did not restore source playback');
    }
    if (['flyhigh', 'flow', 'flowWebGL'].includes(method)) {
      if ((hdrTransfer && !(last.stream.presentedHdrMids > first.stream.presentedHdrMids)) || mids <= 0 || last.errors.length || last.status.res !== res || last.status.fgMethod !== method) {
        throw Error(`Incomplete ${method} sample: ` + JSON.stringify(last.status));
      }
      await submit({device, res, canvas4k, factor, seconds, ...(hdrTransfer ? {hdrVideo:last.status.hdrVideo, hdrCodec:last.stream.hdrCodec, measured, motion,
        dropped_track_frames:last.status.hdrVideo.droppedFrames-first.status.hdrVideo.droppedFrames,
        presented_track_frames:last.status.hdrVideo.frames-first.status.hdrVideo.frames} : {}),
        presented_intermediates:hdrTransfer ? last.stream.presentedHdrMids-first.stream.presentedHdrMids : mids,
        ...(last.stream.presentedHdrSources != null ? {submitted_hdr_sources:last.stream.presentedHdrSources-first.stream.presentedHdrSources,
          repeated_hdr_sources:last.stream.repeatedHdrSources-first.stream.repeatedHdrSources} : {}),
        accepted_sources:last.status.pacer.counters.sources-first.status.pacer.counters.sources,
        presented_sources:last.status.pacer.counters.presented_sources-first.status.pacer.counters.presented_sources,
        callback_hz:last.status.browserCallbackHz, pool:last.status.pool, counters:last.status.pacer.counters,
        ...(factor === 'hz' ? {plan:last.status.pacer.plan, sampledFactor:last.status.factor, source_hz:last.status.pacer.source_hz} : {})});
      return;
    }
    if (factor === 'auto') {
      await submit({device, res, canvas4k, seconds, factor, samples, ...playback, ...hdrPlayback, first:first.stream, last:last.stream});
      return;
    }
    const sourceTicks = last.status.pacer.counters.presented_sources-first.status.pacer.counters.presented_sources;
    await submit({ device, res, canvas4k, factor, seconds, completed, completed_pairs_per_second: completed / seconds, ...playback,
      ...(hdrTransfer ? {scheduled_sources:sourceTicks} : {presented_sources:sourceTicks}),
      presented_intermediates: phases.reduce((total, value) => total + value, 0), presented_by_phase: phases, callback_hz: last.status.browserCallbackHz,
      first: first.stream, last: last.stream, counters: last.status.pacer.counters,
      ...(hdrTransfer ? {...hdrPlayback, measured} : {}) });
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
        if (length > (config.saveTrace ? 32 : 1) * 1024 * 1024) throw Error('Oversized report');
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
    const width = !visible || (backend === 'winVFG' && canvas === '4k') ? 3840 : resolution === '1080' ? 1920 : 1280;
    res.end(`<style>body{margin:0}</style><video autoplay muted loop style="width:${width}px;height:auto" src="/clip.mp4"></video><script>(${measure})(${JSON.stringify(config)})</script>`);
  } else res.writeHead(404).end();
});
const profile = await mkdtemp(join(tmpdir(), 'framegen-vt-playback-'));
let edge, exited, timeout;
try {
  if (!windows && !pure) {
    const id = createHash('sha256').update(ext).digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
    const folder = join(profile, 'NativeMessagingHosts');
    await mkdir(folder);
    const name = backend === 'videoToolbox' ? 'org.framegen.videotoolbox' : 'org.framegen.metalfx';
    await writeFile(join(folder, name + '.json'), JSON.stringify({ name, description: 'Framegen benchmark',
      type: 'stdio', path: host, allowed_origins: [`chrome-extension://${id}/`] }));
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  edge = spawn(process.env.EDGE_PATH || (onWindows ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    [...(process.env.FRAMEGEN_BENCH_EDGE_ARGS?.split(' ').filter(Boolean) ?? []), ...(visible ? [] : ['--headless=new','--fake-vsync-rate=120']),
      ...(visible && process.env.FRAMEGEN_BENCH_POSITION ? ['--window-position=' + process.env.FRAMEGEN_BENCH_POSITION, '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion'] : []), '--mute-audio', '--enable-gpu', onWindows ? '--use-angle=d3d11' : '--use-angle=metal', '--force-device-scale-factor=1',
      ...(visible && backend === 'winVFG' && canvas === '4k' ? ['--start-fullscreen', '--window-size=3840,2160']
        : [visible ? '--window-size=1440,900' : '--window-size=3880,2250']), '--no-first-run', '--disable-sync', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
      '--user-data-dir=' + profile, '--disable-extensions-except=' + ext, '--load-extension=' + ext,
      `http://127.0.0.1:${server.address().port}/?framegenProductBench=1&framegenBenchToken=${token}`], { stdio: 'ignore' });
  exited = new Promise(resolve => edge.once('close', resolve));
  edge.once('error', err => finish({ error: String(err) }));
  edge.once('exit', () => finish({ error: 'Edge exited before reporting' }));
  timeout = setTimeout(() => finish({ error: 'Edge benchmark timed out' }), 70000 + sampleSeconds * 1000);
  const data = await result;
  if (data.error) throw Error(data.error);
  await writeFile(report, JSON.stringify(data, null, 2) + '\n');
  console.log(pure ? `${data.presented_intermediates} ${backend} intermediate presentations` : data.factor === 'auto' ? `${data.samples.length} Auto samples` :
    `${data.completed_pairs_per_second.toFixed(2)} pairs/s, ${data.presented_intermediates} intermediate presentations`);
} finally {
  clearTimeout(timeout);
  edge?.kill();
  await exited;
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
