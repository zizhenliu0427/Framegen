import init, { FhPacer } from '../engine/flyhigh_web.js';
import { CostSampler, pacerDefaults } from '../engine/adapters.js';
import { LegacyFlowWebGL } from './legacy-flow-webgl.js';

const attributes = { alpha:false, depth:false, stencil:false, antialias:false };
const sampleWidth = 16, sampleHeight = 9, sampleBytes = sampleWidth * sampleHeight * 4;
// Some ArkWeb and Haitai pages never complete a timer query, and Chromium completes queries and fences in order, so one
// stuck query stalls every later fence. Past this the stream stops timing with queries and times with fences.
const queryDeadlineMs = 300;
const fenceDeadlineMs = 1000;
const fenceSlackMs = 3;
// Two timed pairs in a row slower than a 120 Hz frame turn on flushing each pass of the estimate (LegacyFlowWebGL).
const slowPairMs = 8;
// A Maleoon 916 runs at the lowest clock that keeps up: 60 pairs a second took 13 ms each, and 4 ms each back to back.
// At the timed cost, 2x of a 60 fps video did not fit and the rate kept falling back; at half of it, it held 120 fps.
const maleoonCostScale = 0.5;

const signaled = (gl, sync) => gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED;

// Chromium converts a frame without a matrix as BT.601 limited range: drawImage of such an AV1 frame matched it within
// one level, and BT.709 was off by up to 21.
const lumaWeights = {bt709:[0.2126, 0.0722], bt470bg:[0.299, 0.114], smpte170m:[0.299, 0.114], 'bt2020-ncl':[0.2627, 0.0593]};

export function planarConversion({matrix, fullRange} = {}) {
  const weights = matrix == null ? lumaWeights.smpte170m : lumaWeights[matrix];
  if (!weights) return null;
  const [kr, kb] = weights, kg = 1 - kr - kb, luma = fullRange ? 1 : 255 / 219, chroma = fullRange ? 1 : 255 / 224;
  return {
    toRgb:[luma, luma, luma, 0, -2 * kb * (1 - kb) / kg * chroma, 2 * (1 - kb) * chroma, 2 * (1 - kr) * chroma, -2 * kr * (1 - kr) / kg * chroma, 0],
    offset:[fullRange ? 0 : 16 / 255, 128 / 255, 128 / 255],
  };
}

// Chained timers are clamped to 4 ms after five levels. Starting each timer from a message task keeps polls about 1 ms
// apart.
function pollUntil(step) {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => setTimeout(() => {
    if (step()) channel.port1.close();
    else channel.port2.postMessage(null);
  }, 1);
  channel.port2.postMessage(null);
}

// In a dissolve, the RGB changes at fixed positions share one positive rate across the picture.
export function isLinearDissolve(older, first, last, previousGap, gap) {
  if (!older || !first || !last || !(gap > 0 && gap <= 250 && previousGap > 0 && previousGap <= 250)) return false;
  const timeRatio = gap / previousGap;
  if (timeRatio < 0.5 || timeRatio > 2) return false;
  let dot = 0, energyA = 0, energyB = 0, active = 0;
  for (let i = 0; i < last.length; i += 4) {
    let localA = 0, localB = 0;
    for (let c = i; c < i + 3; c++) {
      const a = first[c] - older[c], b = last[c] - first[c];
      localA += a * a;
      localB += b * b;
      dot += a * b;
    }
    energyA += localA;
    energyB += localB;
    if (Math.min(localA, localB) >= 48) active++;
  }
  if (active < sampleWidth * sampleHeight / 2 || dot <= 0 || dot * dot < 0.99 * energyA * energyB) return false;
  const rate = dot / energyA / timeRatio;
  return rate >= 0.5 && rate <= 2;
}

export class WebGLFlowStream {
  constructor(gl, {width, height, webglMotion720}, costScale = 1) {
    this.gl = gl;
    this.flow = new LegacyFlowWebGL(gl, width, height, {limitMotion720: webglMotion720});
    this.inputs = [];
    this.inputTargets = [];
    this.outputs = [];
    this.samples = [];
    this.pending = [];
    this.sampler = null;
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.size = [width, height];
    this.generated = 0;
    this.slowPairs = 0;
    this.costScale = costScale;
    this.reset();
    this.addInput();
    this.addInput();
    this.addOutput();
  }

  reset() {
    this.previous = this.latest = this.cachedLumaSlot = -1;
    this.olderSample = this.lastSample = null;
    this.lastPts = this.lastGap = NaN;
  }
  nextInput(inUse) {
    return this.inputs.findIndex((_, i) => i !== this.previous && i !== this.latest && !inUse.includes(i));
  }
  addInput() {
    const gl = this.gl;
    const target = this.uploadTarget();
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.inputTargets.push(target);
    return this.inputs.push(target.texture) - 1;
  }
  uploadTarget() { return this.flow.target(this.size, this.gl.RGBA8, false, false); }
  addOutput() { return this.outputs.push(this.flow.addOutput()) - 1; }
  inputTexture(i) { return this.inputs[i]; }
  outputTexture(i) { return this.outputs[i].texture; }

  // Returns a promise while the planes of a software-decoded frame are copied out (see planarFrame).
  write(slot, video) {
    if (slot === this.cachedLumaSlot) this.cachedLumaSlot = -1;
    const planar = this.planarFrame(video);
    if (planar) return this.writePlanes(slot, video, planar);
    this.writeImage(slot, video);
  }

  // A software-decoded frame (AV1 in Haitai) is I420 in memory, and the browser converts it on the CPU or in the GPU
  // process. On a Maleoon 916 a 4K frame took 45 ms of main thread drawn to the scaling canvas, and 27 ms of GPU process
  // as texSubImage2D of the video; copying its planes out and converting them in a pass took 3 ms and 6 ms.
  planarFrame(video) {
    if (typeof VideoFrame !== 'function') return null;
    if (!video.frame && (typeof HTMLVideoElement !== 'function' || !(video instanceof HTMLVideoElement))) return null;
    const key = `${video.currentSrc} ${video.videoWidth}x${video.videoHeight} ${video.frame?.format}`;
    if (this.planarKey !== key) {
      this.planarKey = key;
      this.planar = undefined;
    }
    if (this.planar === false) return null;
    let frame;
    try { frame = video.frame ? video.frame.clone() : new VideoFrame(video); } catch { return null; }
    const conversion = frame.format === 'I420' && !frame.rotation && !frame.flip ? planarConversion(frame.colorSpace) : null;
    if (!conversion) {
      frame.close();
      this.planar = false;
      return null;
    }
    this.planar = true;
    return {frame, conversion};
  }

  async writePlanes(slot, video, {frame, conversion}) {
    const previous = this.planeWrite;
    let finished;
    this.planeWrite = new Promise(resolve => { finished = resolve; });
    try {
      await previous;
      const {width, height} = frame.visibleRect, planes = this.planeTextures(width, height);
      await frame.copyTo(planes.bytes, {layout:planes.layout});
      if (this.closed) return;
      const gl = this.gl;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      planes.textures.forEach((texture, i) => {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ...planes.sizes[i], gl.RED, gl.UNSIGNED_BYTE, planes.bytes, planes.layout[i].offset);
      });
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      this.flow.convertPlanes(planes.textures, this.inputTargets[slot], conversion);
    } catch {
      if (this.closed) return;
      this.planar = false;
      this.writeImage(slot, video);
      return;
    } finally {
      frame.close();
      finished();
    }
    this.requestSample(slot);
  }

  planeTextures(width, height) {
    if (this.planes?.width === width && this.planes.height === height) return this.planes;
    this.freePlanes();
    const gl = this.gl, chroma = [(width + 1) >> 1, (height + 1) >> 1];
    const lumaBytes = width * height, chromaBytes = chroma[0] * chroma[1], sizes = [[width, height], chroma, chroma];
    const textures = sizes.map(size => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, ...size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    });
    return this.planes = {width, height, sizes, textures, bytes:new Uint8Array(lumaBytes + 2 * chromaBytes),
      layout:[{offset:0, stride:width}, {offset:lumaBytes, stride:chroma[0]}, {offset:lumaBytes + chromaBytes, stride:chroma[0]}]};
  }

  freePlanes() {
    for (const texture of this.planes?.textures ?? []) this.gl.deleteTexture(texture);
    this.planes = null;
  }

  // Chromium copies a video to a texture on the GPU for texImage2D only: with texSubImage2D of a 1080p60 video, a
  // Maleoon 916 finished an upload after 38 ms instead of 3.
  // In a worker the source holds the frame the page took from its video.
  writeImage(slot, video) {
    const gl = this.gl, [width, height] = this.size, input = this.inputTargets[slot], image = video.frame ?? video;
    const sourceWidth = image.videoWidth ?? image.displayWidth, sourceHeight = image.videoHeight ?? image.displayHeight;
    const scaled = width !== sourceWidth || height !== sourceHeight;
    const target = scaled ? this.fullSize ??= this.uploadTarget() : input;
    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    if (scaled) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, input.framebuffer);
      gl.blitFramebuffer(0, 0, sourceWidth, sourceHeight, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    this.requestSample(slot);
  }

  createSampler() {
    const gl = this.gl, texture = gl.createTexture(), read = gl.createFramebuffer(), draw = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, sampleWidth, sampleHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, draw);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return {texture, read, draw, idle:[]};
  }

  // The thumbnail is scaled on the GPU and read back through a fence: a synchronous read waits for the upload, which
  // took 13 to 36 ms a frame on the main thread in Haitai.
  requestSample(slot) {
    const gl = this.gl, [width, height] = this.size, sampler = this.sampler ??= this.createSampler();
    this.samples[slot] = null;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sampler.read);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.inputs[slot], 0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sampler.draw);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, sampleWidth, sampleHeight, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sampler.draw);
    let buffer = sampler.idle.pop();
    if (!buffer) {
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, sampleBytes, gl.STREAM_READ);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(0, 0, sampleWidth, sampleHeight, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const issued = performance.now();
    const pending = new Promise(resolve => pollUntil(() => {
      const live = !this.closed && !gl.isContextLost();
      if (live && !signaled(gl, sync) && performance.now() - issued < fenceDeadlineMs) return false;
      const data = new Uint8ClampedArray(sampleBytes);
      if (live) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        sampler.idle.push(buffer);
      } else gl.deleteBuffer(buffer);
      gl.deleteSync(sync);
      if (this.pending[slot] === pending) {
        this.samples[slot] = data;
        this.pending[slot] = null;
      }
      resolve();
      return true;
    }));
    this.pending[slot] = pending;
  }

  isDissolve(slot, pts) {
    return isLinearDissolve(this.olderSample, this.lastSample, this.samples[slot], this.lastGap, pts - this.lastPts);
  }

  classify(first, last, pts) {
    const waiting = [this.pending[first], this.pending[last]].filter(Boolean);
    if (waiting.length) return Promise.all(waiting).then(() => this.compare(first, last, pts));
    return this.compare(first, last, pts);
  }

  compare(first, last, pts) {
    const a = this.samples[first], b = this.samples[last];
    let sum = 0, peak = 0;
    for (let i = 0; i < a.length; i += 4) {
      const diff = Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2]);
      sum += diff;
      peak = Math.max(peak, diff);
    }
    const mean = sum / (sampleWidth * sampleHeight * 765);
    const cut = mean > 90/765 && !(first === this.latest && this.isDissolve(last, pts));
    return { kind:cut ? 'cut' : 'motion', mean, max:peak/765, motion:mean*255 };
  }

  measure(draw) {
    const gl = this.gl, ext = this.timer;
    if (!ext) return this.fenceCost(draw);
    const query = gl.createQuery(), issued = performance.now();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    try { draw(); } finally { gl.endQuery(ext.TIME_ELAPSED_EXT); }
    return new Promise(resolve => {
      const poll = () => {
        if (this.closed || gl.isContextLost() || this.timer !== ext || gl.getParameter(ext.GPU_DISJOINT_EXT)) {
          gl.deleteQuery(query);
          resolve(null);
        } else if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
          const ns = gl.getQueryParameter(query, gl.QUERY_RESULT);
          gl.deleteQuery(query);
          resolve(ns / 1e6);
        } else if (performance.now() - issued > queryDeadlineMs) {
          this.timer = null;
          gl.deleteQuery(query);
          resolve(null);
        } else setTimeout(poll, 5);
      };
      setTimeout(poll, 5);
    });
  }

  // Without timer queries, the cost runs from the last poll before the fence ahead of the work signaled to the poll that
  // sees the fence after it. If either poll ran late, a task such as a video upload held the main thread. That sample
  // would be inflated, so it is dropped.
  fenceCost(draw) {
    const gl = this.gl, before = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    try { draw(); } catch (error) {
      gl.deleteSync(before);
      throw error;
    }
    const after = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const issued = performance.now();
    let start = NaN, last = issued;
    return new Promise(resolve => pollUntil(() => {
      const now = performance.now(), sharp = now - last <= fenceSlackMs;
      const done = ms => { gl.deleteSync(before); gl.deleteSync(after); resolve(ms); return true; };
      if (this.closed || gl.isContextLost() || now - issued > fenceDeadlineMs) return done(null);
      if (Number.isNaN(start) && signaled(gl, before)) {
        if (!sharp) return done(null);
        start = last;
      }
      if (!Number.isNaN(start) && signaled(gl, after)) return done(sharp ? now - start : null);
      last = now;
      return false;
    }));
  }

  push(slot, pts, timed = false) {
    const sample = this.samples[slot], gap = pts - this.lastPts;
    const dissolve = this.isDissolve(slot, pts);
    this.olderSample = this.lastSample;
    this.lastSample = sample;
    this.lastPts = pts;
    this.lastGap = gap;
    this.previous = this.latest;
    this.latest = slot;
    if (this.previous < 0) return {};
    const draw = () => {
      const first = this.inputs[this.previous], last = this.inputs[slot];
      if (dissolve) {
        this.flow.blendPair(first, last);
        this.cachedLumaSlot = -1;
      } else {
        this.flow.estimate(first, last, this.cachedLumaSlot === this.previous);
        this.cachedLumaSlot = slot;
      }
    };
    if (!timed) {
      draw();
      return {};
    }
    const cost = this.measure(draw);
    if (!this.flow.flushPasses) cost.then(ms => {
      this.slowPairs = ms > slowPairMs ? this.slowPairs + 1 : 0;
      if (this.slowPairs >= 2) this.flow.flushPasses = true;
    });
    return {cost:this.fullClockCost(cost)};
  }
  fullClockCost(cost) { return cost.then(ms => ms === null ? null : ms * this.costScale); }
  pushTimed(slot, pts) { return this.push(slot, pts, true); }
  generate(t, slot) {
    if (this.previous < 0) return false;
    this.flow.generate(t, this.outputs[slot]);
    this.generated++;
    return true;
  }
  generateTimed(t, slot) {
    if (this.previous < 0) return {written:false};
    return {written:true, cost:this.fullClockCost(this.measure(() => this.generate(t, slot)))};
  }
  generate4x(slots) {
    if (this.previous < 0) return false;
    const targets = slots.map(i => this.outputs[i]);
    const gl = this.gl;
    if (!this.group) this.group = this.flow.add4xOutput(targets);
    else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.group.framebuffer);
      targets.forEach(({texture}, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0+i, gl.TEXTURE_2D, texture, 0));
    }
    this.flow.generate4x(this.group);
    this.generated += 3;
    return true;
  }
  report() { return {inputs:this.inputs.length, outputs:this.outputs.length, flowGenerated:this.generated, motionSize:this.flow.levels[0].size, flushPasses:!!this.flow.flushPasses, planar:this.planar === true}; }
  free() {
    this.closed = true;
    this.freePlanes();
    const gl = this.gl, sampler = this.sampler;
    if (sampler) {
      for (const buffer of sampler.idle) gl.deleteBuffer(buffer);
      gl.deleteFramebuffer(sampler.read);
      gl.deleteFramebuffer(sampler.draw);
      gl.deleteTexture(sampler.texture);
    }
    this.flow.destroy();
  }
}

export async function openWebGLPlayer(canvas) {
  await init();
  const gl = canvas.getContext('webgl2', attributes);
  if (!gl) throw Error('WebGL 2 is unavailable');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const name = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const costScale = /maleoon/i.test(name) ? maleoonCostScale : 1;
  return {
    kind:'webgl2', class:'WebGL 2', gl, f16:false, name,
    timestamps:!!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
    adapters:{CostSampler}, nudge:{wrap:value => Promise.resolve(value)},
    createPacer:options => new FhPacer({...pacerDefaults(), ...options}),
    openStream:spec => new WebGLFlowStream(gl, spec, costScale),
    report:() => ({backend:'webgl2'}),
    free() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}

export class WebGLPresenter {
  // redrawPaused waits for ready, which is how a paused picture takes a new sharpness.
  constructor(gl, getStream) { this.gl = gl; this.getStream = getStream; this.sharpness = 0; this.ready = Promise.resolve(); }
  present(texture, {compare, splitX, width, height}) {
    const flow = this.getStream()?.flow;
    if (!flow || this.gl.isContextLost()) return false;
    flow.present(texture, this.sharpness);
    if (compare) {
      const gl = this.gl;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, Math.round(splitX * width), height);
      try { flow.present(compare); } finally { gl.disable(gl.SCISSOR_TEST); }
    }
    return true;
  }
  // Sharpening is the only picture option here, and there is no HDR output.
  configure({sharpness = 0} = {}) {
    this.sharpness = sharpness;
    return false;
  }
  invalidate() {}
  destroy() {}
}
