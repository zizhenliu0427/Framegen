// The product benchmark bridge: a page served from loopback with a per-run token drives the real extension path and
// reads the Pacer's report and its trace v1 recording (what `flyhigh-dev replay` reproduces). Unreachable from ordinary
// pages: no benchmark state exists without the gate.
import { errors } from './log.js';
import { Profiles } from './profiles.js';

export function benchToken() {
  try {
    const params = new URL(location.href).searchParams;
    const token = params.get('framegenBenchToken') || '';
    const loopback = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
    return window === window.top && location.protocol === 'http:' && loopback
      && params.get('framegenProductBench') === '1' && /^[a-f0-9]{32,128}$/.test(token)
      ? token : null;
  } catch { return null; }
}

function movingEdges(row) {
  return [450, 650].flatMap(threshold => [row.findIndex(y => y > threshold), row.findLastIndex(y => y > threshold)]);
}

async function measureHdrAlternation(player) {
  const surface = player.overlay.rtx;
  if (!surface || !player.stream?.hdrTransfer) throw Error('HDR output required');
  const video = surface.output, present = surface.present;
  const strip = new OffscreenCanvas(64, 2);
  const context = strip.getContext('2d', {willReadFrequently:true});
  const formats = new Set(), differences = [], intervals = [];
  let lastFormat, switches = 0, anchors = 0, mids = 0, previous, lastDisplay, callback, expired;
  surface.present = function(frame, ...rest) {
    const accepted = present.call(this, frame, ...rest);
    if (accepted) {
      if (player.stream.outputs.includes(frame)) mids++;
      else anchors++;
      const format = `${frame.codedWidth}x${frame.codedHeight}/${frame.format ?? 'opaque'}`;
      if (lastFormat && lastFormat !== format) switches++;
      formats.add(format);
      lastFormat = format;
    }
    return accepted;
  };
  try {
    await new Promise((resolve, reject) => {
      expired = setTimeout(() => reject(Error('Too few HDR output callbacks')), 5000);
      function sample(now, meta) {
        try {
          const scale = video.videoWidth / 1920;
          context.drawImage(video, 160*scale, video.videoHeight/16, 64*scale, 2*scale, 0, 0, 64, 2);
          const rgba = context.getImageData(0, 0, 64, 1).data;
          const row = Array.from({length:64}, (_, x) => rgba[x*4+1]);
          if (previous) {
            differences.push(row.reduce((sum, value, x) => sum + Math.abs(value-previous[x]), 0) / row.length);
            intervals.push(meta.expectedDisplayTime-lastDisplay);
          }
          previous = row;
          lastDisplay = meta.expectedDisplayTime;
          if (differences.length === 90) resolve();
          else callback = video.requestVideoFrameCallback(sample);
        } catch (error) { reject(error); }
      }
      callback = video.requestVideoFrameCallback(sample);
    });
    const p95 = values => values.sort((a,b) => a-b)[Math.floor(values.length*0.95)];
    return {formats:[...formats], switches, anchors, mids, samples:differences.length, staticPatchP95:p95(differences),
      staticPatchMax:Math.max(...differences),
      callbackGapP95Ms:p95(intervals)};
  } finally {
    clearTimeout(expired);
    video.cancelVideoFrameCallback(callback);
    surface.present = present;
  }
}

async function measurePresentedMotion(stream) {
  if (!stream?.hdrTransfer) throw Error('10-bit HDR stream required');
  const pending = new Map();
  const width = stream.width, row = Math.floor(stream.height / 4) * 2;
  const midpoint = stream.midpoint, didPresent = stream.didPresentOutput;
  let timer, resolveSample, captured = false, generated = 0, shown = 0, lastEdges;
  const sample = new Promise((resolve, reject) => {
    resolveSample = resolve;
    timer = setTimeout(() => reject(Error('No moving HDR phase presented: '+JSON.stringify({generated, shown, lastEdges}))), 4000);
  });
  stream.midpoint = async function(request, slot) {
    pending.delete(slot);
    const previous = this.inputs[request.previous], current = this.inputs[request.current];
    const first = previous?.description, second = current?.description;
    const written = await midpoint.call(this, request, slot);
    if (!written || previous.description !== first || current.description !== second) return written;
    const edges = input => movingEdges(new Uint16Array(input.bytes.buffer, row * width * 2, width));
    const from = edges(previous), to = edges(current);
    generated++;
    lastEdges = {from, to};
    if (to[0] - from[0] >= 3 && to[0] - from[0] < width / 8)
      pending.set(slot, {from, to, t:request.t});
    return written;
  };
  stream.didPresentOutput = function(slot) {
    didPresent.call(this, slot);
    shown++;
    const pair = pending.get(slot);
    if (pair && !captured) {
      captured = true;
      resolveSample({...pair, frame:this.outputs[slot].clone()});
    }
    pending.delete(slot);
  };
  try {
    const {frame, ...pair} = await sample;
    try {
      const rect = {x:0, y:row, width, height:2};
      const bytes = new Uint8Array(frame.allocationSize({rect}));
      const [plane] = await frame.copyTo(bytes, {rect});
      return {...pair, actual:movingEdges(new Uint16Array(bytes.buffer, plane.offset, width)), width};
    } finally { frame.close(); }
  } finally {
    clearTimeout(timer);
    delete stream.midpoint;
    delete stream.didPresentOutput;
  }
}

export function installBenchBridge({ token, settings, player, version, biggestVideo }) {
  let nativeDraws;
  const reply = (id, ok, value, error) => window.postMessage({
    source: 'framegen-product-bench-extension', token, id, ok, value, error,
  }, location.origin);
  window.addEventListener('message', event => {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.source !== 'framegen-product-bench-fixture'
        || message.token !== token || !Number.isInteger(message.id)) return;
    (async () => {
      switch (message.command) {
        case 'ping':
          return { bridgeVersion: 3, extensionVersion: version };
        case 'configure': {
          if (player.isRunning()) throw new Error('configure requires a stopped product path');
          const p = message.payload || {};
          // the FPS plate and the hover controls stay as a viewer has them: they cost frames in Firefox
          settings.set({ ...Profiles.DEFAULT_SETTINGS, debug: false, showWatermark: false, compare: false, hdr: false, ...p },
            { persist: false });
          // not a setting: a fast GPU tried with the stages a slower one keeps
          player.benchBudgetMs = Number.isFinite(p.preciseBudgetMs) && p.preciseBudgetMs > 0 ? p.preciseBudgetMs : null;
          return { ...settings.cfg };
        }
        case 'prepare': {
          if (player.isRunning()) throw new Error('prepare requires a stopped product path');
          const backend = await player.preload();
          return { engine: backend.class, gpu: backend.name, timestamps: backend.timestamps };
        }
        case 'start': {
          const video = biggestVideo();
          if (!video) throw new Error('no ready benchmark video');
          await player.start(video);
          return { running: player.isRunning(), width: video.videoWidth, height: video.videoHeight };
        }
        case 'snapshot':
          return {
            schemaVersion: 3,
            ...(nativeDraws && {nativeDraws:{...nativeDraws}}),
            extensionVersion: version,
            status: player.status(),
            stream: player.stream ? player.stream.report() : null,
            engine: player.backend ? player.backend.report() : null,
            errors: errors.map(e => ({ ...e })),
          };
        case 'measureNativeDraws': {
          if (nativeDraws) return true;
          const shown = [], present = player.present;
          nativeDraws = {sources:0, repeats:0, mids:0};
          player.present = function(frame, now, options) {
            const accepted = present.call(this, frame, now, options);
            if (accepted) {
              const slot = options?.source;
              if (!(slot >= 0)) nativeDraws.mids++;
              else {
                const id = this.stream?.inputs?.[slot]?.id;
                if (id != null && shown[slot] === id) nativeDraws.repeats++;
                else { nativeDraws.sources++; shown[slot] = id; }
              }
            }
            return accepted;
          };
          return true;
        }
        case 'measureCapture': {
          const source = player.source;
          if (!source || source.benchCapture) return;
          const method = source.readReference ? 'readReference' : 'write';
          const write = source[method];
          const times = [];
          source.benchCapture = times;
          source[method] = function(...args) {
            const start = performance.now();
            const result = write.apply(this, args);
            const record = () => { if (times.length < 20000) times.push(performance.now() - start); };
            if (result?.then) result.then(record, () => {});
            else record();
            return result;
          };
          return true;
        }
        case 'captureTimes':
          return player.source?.benchCapture || [];
        case 'hdrMotion':
          return measurePresentedMotion(player.stream);
        case 'hdrAlternation':
          return measureHdrAlternation(player);
        case 'hdrLevels': {
          const phases = player.stream?.hdrTransfer ? player.stream.outputs.map(frame => frame?.clone()) : [];
          try {
            return await Promise.all(phases.filter(Boolean).map(async frame => {
              const levels = [];
              for (const fraction of [0.25, 0.75]) {
                const rect = {x:Math.floor(frame.codedWidth*fraction/2)*2, y:Math.floor(frame.codedHeight/32)*2,
                  width:2, height:2};
                const pixels = new Uint8Array(frame.allocationSize({rect}));
                const [luma] = await frame.copyTo(pixels, {rect});
                levels.push(new DataView(pixels.buffer).getUint16(luma.offset, true));
              }
              let ramp;
              if (message.payload?.checkRamp) {
                const width = frame.codedWidth;
                const rect = {x:0, y:Math.floor(frame.codedHeight/10)*2, width, height:2};
                const buf = new Uint8Array(frame.allocationSize({rect}));
                const [y] = await frame.copyTo(buf, {rect});
                const row = new Uint16Array(buf.buffer, y.offset, width);
                const sourceFull = message.payload.sourceFull;
                const targetFull = frame.colorSpace.fullRange;
                const targetCode = code => {
                  const signal = sourceFull ? code / 1023 : (code - 64) / 876;
                  return targetFull ? signal * 1023 : 64 + signal * 876;
                };
                const errors = Array.from(row, (v,x) => Math.abs(v-targetCode(64+876*x/(width-1)))).sort((a,b)=>a-b);
                const patch = {x:Math.floor(width/4)*2, y:Math.floor(frame.codedHeight*0.4)*2, width:2, height:2};
                const uv = new Uint8Array(frame.allocationSize({rect:patch}));
                const [,u,v] = await frame.copyTo(uv, {rect:patch});
                const view = new DataView(uv.buffer);
                ramp = {distinct:new Set(row).size, p95Error:errors[Math.floor(width*0.95)],
                  u:view.getUint16(u.offset,true), v:view.getUint16(v.offset,true)};
              }
              return {levels, fullRange:frame.colorSpace.fullRange, ...(ramp && {ramp})};
            }));
          } finally { for (const frame of phases) frame?.close(); }
        }
        case 'trace':
          return player.pacer ? player.pacer.trace() : null;
        case 'stop':
          player.stop();
          return { running: player.isRunning() };
        default:
          throw new Error('unknown product benchmark command');
      }
    })().then(value => reply(message.id, true, value, null))
      .catch(error => reply(message.id, false, null, error.stack || error.message || String(error)));
  });
  window.postMessage({ source: 'framegen-product-bench-extension', token, id: 0, ok: true,
    value: { bridgeVersion: 3, extensionVersion: version }, error: null }, location.origin);
}
