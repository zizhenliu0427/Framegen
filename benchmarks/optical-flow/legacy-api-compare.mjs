import { LegacyFlowWebGL } from '../../extension/src/legacy-flow-webgl.js';
import { OpticalFlowStream } from '../../extension/src/optical-flow.js';

import { playback, glPresenter, gpuPresenter } from './legacy-page-playback.mjs';
import { compareMotionSequence } from './legacy-motion-sequence.mjs';

const phases = [0.25, 0.5, 0.75];
const starts = [9, 30, 51];
const frameGap = 4;
const framesPerSecond = 24;

async function videoFrames(width, height) {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.src = '/demo/test_720p.mp4';
  const once = event => new Promise((resolve, reject) => {
    function cleanup() {
      video.removeEventListener(event, success);
      video.removeEventListener('error', fail);
    }
    function success() { cleanup(); resolve(); }
    function fail() { cleanup(); reject(Error(video.error?.message ?? 'Video decode failed')); }
    video.addEventListener(event, success);
    video.addEventListener('error', fail);
  });
  await once('loadeddata');
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  const frames = [];
  for (const index of starts.flatMap(t => [t, t+frameGap])) {
    const ready = once('seeked');
    video.currentTime = (index + 0.25) / framesPerSecond;
    await ready;
    ctx.drawImage(video, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data);
  }
  video.removeAttribute('src');
  video.load();
  const loadPhoto = async name => {
    const response = await fetch('/demo/' + name);
    if (!response.ok) throw Error('Missing fixture ' + name);
    return createImageBitmap(await response.blob());
  };
  const photos = await Promise.all(['I0_0.png','I0_1.png'].map(loadPhoto));
  for (const photo of photos) {
    ctx.drawImage(photo, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data);
  }
  // A known pan forces nonzero vectors even for the simple bundled video fixture.
  for (const offset of [0, 3]) {
    ctx.drawImage(photos[0], offset, offset, photos[0].width-4, photos[0].height-4, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data);
  }
  photos.forEach(image => image.close());
  return frames;
}

export function gpuBackend(device, width, height, frames, fgMethod = 'flowLegacy') {
  const inputs = frames.map(data => {
    const texture = device.createTexture({ size: [width, height], format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    if (data) device.queue.writeTexture({ texture }, data, { bytesPerRow: width * 4 }, [width, height]);
    return texture;
  });
  const stream = new OpticalFlowStream(device, {
    inputTexture: i => inputs[i], reset() {}, free() {}
  }, { width, height, fgMethod });
  const slots = [0, stream.addOutput(), stream.addOutput()];
  const pitch = Math.ceil(width * 4 / 256) * 256;
  const readback = device.createBuffer({ size: pitch * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  return {
    reset() { stream.reset(); },
    push(slot, pts) { stream.push(slot, pts); },
    upload(slot, pixels) {
      device.queue.writeTexture({texture:inputs[slot]},pixels,{bytesPerRow:width*4},[width,height]);
    },
    estimate(pair) { this.estimateSlots(pair*2, pair*2+1); },
    estimateSlots(first, last) {
      stream.reset();
      stream.push(first, 0);
      stream.push(last, frameGap * 1000 / framesPerSecond);
    },
    presenter(w,h) { return gpuPresenter(device, inputs, i => stream.outputTexture(slots[i]), w,h); },
    generate(phase, slot) {
      if (!stream.generate(phase, slots[slot])) throw Error('WebGPU did not generate a frame');
    },
    generate4x() { phases.forEach((phase, slot) => this.generate(phase, slot)); },
    wait: () => device.queue.onSubmittedWorkDone(),
    async read(slot) {
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: stream.outputTexture(slots[slot]) },
        { buffer: readback, bytesPerRow: pitch }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const padded = new Uint8Array(readback.getMappedRange()), result = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) result.set(padded.subarray(y*pitch, y*pitch + width*4), y*width*4);
      readback.unmap();
      return result;
    },
    free() { stream.free(); readback.destroy(); inputs.forEach(texture => texture.destroy()); },
  };
}

export function glBackend(gl, width, height, frames, options) {
  const inputs = frames.map(data => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    if (data) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.LINEAR);
    for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
    return tex;
  });
  const stream = new LegacyFlowWebGL(gl, width, height, options);
  const group = stream.add4xOutput();
  const slots = group.outputs;
  // A timeout of zero is portable in WebGL. Yield between polls so the GPU process can signal.
  const { port1, port2 } = new MessageChannel();
  port1.start();
  return {
    upload(slot, pixels) {
      gl.bindTexture(gl.TEXTURE_2D,inputs[slot]);
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    },
    estimate(pair) { this.estimateSlots(pair*2, pair*2+1); },
    estimateSlots(first, last) { stream.estimate(inputs[first], inputs[last]); },
    presenter(w,h) { return glPresenter(gl, stream, inputs, slots, w,h); },
    generate(phase, slot) { stream.generate(phase, slots[slot]); },
    generate4x() { stream.generate4x(group); },
    async wait() {
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      try {
        for (;;) {
          const status = gl.clientWaitSync(sync, 0, 0);
          if (status === gl.WAIT_FAILED || gl.isContextLost()) throw Error('WebGL fence failed');
          if (status !== gl.TIMEOUT_EXPIRED) return;
          await new Promise(resolve => {
            port1.onmessage = resolve;
            port2.postMessage(0);
          });
        }
      } finally { gl.deleteSync(sync); }
    },
    read(slot) {
      const result = new Uint8Array(width * height * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, slots[slot].framebuffer);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, result);
      const err = gl.getError();
      if (err !== gl.NO_ERROR) throw Error('WebGL error ' + err);
      return result;
    },
    free() { stream.destroy(); inputs.forEach(texture => gl.deleteTexture(texture)); port1.close(); port2.close(); },
  };
}

function comparePixels(a, b, first, last) {
  let abs = 0, squared = 0, over2 = 0, motionAbs = 0, motionChannels = 0, max = 0;
  for (let i = 0; i < a.length; i += 4) {
    const motion = Math.abs(first[i]-last[i]) + Math.abs(first[i+1]-last[i+1]) + Math.abs(first[i+2]-last[i+2]) > 24;
    for (let c = i; c < i+3; c++) {
      const e = Math.abs(a[c]-b[c]);
      abs += e;
      squared += e*e;
      max = Math.max(max, e);
      if (e > 2) over2++;
      if (motion) { motionAbs += e; motionChannels++; }
    }
  }
  const channels = a.length * 0.75;
  return { mae: abs/channels, rmse: Math.sqrt(squared/channels), max, fractionOver2: over2/channels,
    motionMae: motionChannels ? motionAbs/motionChannels : null, motionPixels: motionChannels/3 };
}

async function verify(backends, frames) {
  const checks = [];
  for (let pair = 0; pair < frames.length / 2; pair++) {
    backends.forEach(b => b.estimate(pair));
    for (const [path,phase] of [
      ...[0,1/3,0.5,2/3,1].map(value => ['single',value]),
      ...phases.map(value => ['4x',value])
    ]) {
      const middle = path === '4x' ? phases.indexOf(phase) : -1;
      if (middle < 0) backends.forEach(b => b.generate(phase, 0));
      if (middle === 0) backends.forEach(b => b.generate4x());
      const [gpu, gl] = await Promise.all(backends.map(b => b.read(Math.max(0, middle))));
      const first = frames[pair*2], last = frames[pair*2+1];
      const row = { pair, phase, path, ...comparePixels(gpu, gl, first, last) };
      if (pair >= starts.length && phase === 0.5) {
        let deviation = 0;
        for (let i = 0; i < gpu.length; i += 4) {
          for (let c = i; c < i+3; c++) deviation += Math.abs(gpu[c] - (first[c]+last[c])/2);
        }
        row.maeFromBlend = deviation / (gpu.length * 0.75);
        if (pair === frames.length/2 - 1 && row.maeFromBlend < 0.1) throw Error('Pan collapsed to a blend');
      }
      if (phase === 0 || phase === 1) {
        const source = phase === 0 ? first : last;
        row.endpointMax = Math.max(comparePixels(gpu, source, first, last).max, comparePixels(gl, source, first, last).max);
        if (row.endpointMax > 1) throw Error('Endpoint mismatch ' + JSON.stringify(row));
      }
      if (row.rmse > 2 || !row.motionPixels || row.motionMae > 5) throw Error('Legacy parity failed ' + JSON.stringify(row));
      checks.push(row);
    }
  }
  return checks;
}

function quantiles(samples) {
  const values = [...samples].sort((a,b) => a-b);
  return { n: values.length, p50: values[Math.ceil(values.length*0.5)-1], p95: values[Math.ceil(values.length*0.95)-1] };
}

async function measure(backend, samples, round, pairs) {
  const render = () => backend.generate4x();
  for (let i = 0; i < 3; i++) { backend.estimate(i); render(); await backend.wait(); }
  for (let i = 0; i < pairs * 2; i++) {
    const pair = (round+i) % pairs;
    for (const stage of ['full', 'estimate', 'synthesis']) {
      const t = performance.now();
      if (stage !== 'synthesis') backend.estimate(pair);
      if (stage !== 'estimate') render();
      await backend.wait();
      samples[stage].push(performance.now()-t);
    }
  }
  for (let sample = 0; sample < pairs*2; sample++) {
    const start = performance.now();
    backend.estimate((round+sample)%pairs);
    backend.generate(0.5,0);
    await backend.wait();
    samples.midpointPair.push(performance.now()-start);
  }
}

// Submit several complete pairs per fence to amortize the cost of observing completion.
async function measureBatch(backend, round, pairs) {
  const rows = [];
  const batchSize = 8;
  for (let i = 0; i < 4; i++) {
    const emptyStart = performance.now();
    await backend.wait();
    const start = performance.now();
    for (let j = 0; j < batchSize; j++) {
      backend.estimate((round+i+j) % pairs);
      backend.generate4x();
    }
    const submitted = performance.now();
    await backend.wait();
    rows.push({ pairs:batchSize, wallMsPerPair:(performance.now()-start)/batchSize,
      submitMsPerPair:(submitted-start)/batchSize, idleFenceMs:start-emptyStart });
  }
  return rows;
}

export function hardwareWebGL(expected) {
  const gl = document.createElement('canvas').getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: false });
  if (!gl) throw Error('Missing WebGL 2 context');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
  if (!renderer?.toLowerCase().includes(expected.toLowerCase()) || /swiftshader|llvmpipe|software|lavapipe|basic render/i.test(renderer)) {
    throw Error('Expected hardware WebGL renderer matching '+expected+', got '+renderer);
  }
  return { gl, renderer };
}

export async function webglOnly(sizes, log, {renderer:expected = 'apple'} = {}) {
  if (await navigator.gpu?.requestAdapter()) throw Error('WebGPU is still enabled in the independence test');
  const { gl, renderer } = hardwareWebGL(expected);
  const results = [];
  const optionalExtensions = /^(EXT_color_buffer_(half_)?float|OES_texture_float_linear)$/i;
  const enabled = () => gl.getSupportedExtensions().filter(name => optionalExtensions.test(name));
  const getExtension = gl.getExtension.bind(gl);
  const withheld = enabled();
  gl.getExtension = name => optionalExtensions.test(name) ? null : getExtension(name);
  for (const [width,height] of sizes) {
    const backend = glBackend(gl,width,height,[null,null]);
    try {
      const trial = await playback(backend,width,height);
      results.push({width,height,...trial});
      await log({ width,height,canvasFps:trial.canvasFps,sourceCanvasMae:trial.sourceCanvasMae });
    } finally { backend.free(); }
  }
  return {webgpuAdapter:false,glRenderer:renderer,withheldExtensions:withheld,results};
}

export async function run(sizes, log, options = {}) {
  const adapter = await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
  if (!adapter) throw Error('Missing WebGPU adapter');
  const device = await adapter.requestDevice();
  const expected = options.renderer || 'apple';
  const { gl, renderer } = hardwareWebGL(expected);
  const gpu = { vendor: adapter.info.vendor, architecture: adapter.info.architecture,
    description: adapter.info.description, fallback: adapter.info.isFallbackAdapter,
    glRenderer: renderer };
  const adapterName = [gpu.vendor,gpu.architecture,gpu.description].join(' ').toLowerCase();
  if (gpu.fallback || !adapterName.includes(expected.toLowerCase())) throw Error('Unexpected WebGPU adapter: '+JSON.stringify(gpu));
  await log({ gpu });
  const results = [];
  for (const [width,height] of sizes) {
    await log({ begin: [width,height] });
    device.pushErrorScope('validation');
    const frames = await videoFrames(width, height);
    const backends = [gpuBackend(device, width, height, frames), glBackend(gl, width, height, frames, {legacyBlend:true})];
    const timings = backends.map(() => ({ full: [], estimate: [], synthesis: [], midpointPair: [] }));
    const batches = backends.map(() => []);
    try {
      const parity = await verify(backends, frames);
      for (let round = 0; round < 4; round++) {
        for (const id of (round % 2 ? [1,0] : [0,1])) {
          await measure(backends[id], timings[id], round, frames.length / 2);
          batches[id].push(...await measureBatch(backends[id], round, frames.length / 2));
        }
      }
      const summary = timings.map(stages => Object.fromEntries(Object.entries(stages).map(([k,v]) => [k,quantiles(v)])));
      const result = { width, height, summary: { webgpu: summary[0], webgl2: summary[1] }, timings, parity };
      result.batches = {webgpu:batches[0],webgl2:batches[1]};
      if (options.motionSequence) result.motionSequence = await compareMotionSequence(backends,width,height);
      if (!options.kernelsOnly && width >= 720) {
        result.playback = { webgpu: [], webgl2: [] };
        for (const id of [0,1,1,0]) {
          const api = id === 0 ? 'webgpu' : 'webgl2';
          const trial = await playback(backends[id], width, height);
          result.playback[api].push(trial);
          await log({ size:[width,height], api, canvasFps:trial.canvasFps, callbackHz:trial.callbackHz, busySkips:trial.busySkips, byPhase:trial.byPhase });
        }
      }
      const error = await device.popErrorScope();
      if (error) throw Error(error.message);
      await log({ size: [width,height], summary: result.summary });
      results.push(result);
    } finally { backends.forEach(b => b.free()); }
  }
  device.destroy();
  return { gpu, userAgent: navigator.userAgent, source: 'demo/test_720p.mp4', sourceSize: [1280,720],
    frameIndices: starts.map(t => [t,t+frameGap]), additionalPairs: ['demo/I0_{0,1}.png','3px crop pan of demo/I0_0.png before scaling'], phases, units: 'milliseconds from CPU submission to GPU queue completion',
    order: ['WebGPU/WebGL','WebGL/WebGPU','WebGPU/WebGL','WebGL/WebGPU'], results };
}
