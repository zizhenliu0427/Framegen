import init, { FhPacer } from '../engine/flyhigh_web.js';
import { CostSampler, pacerDefaults } from '../engine/adapters.js';
import { LegacyFlowWebGL } from './legacy-flow-webgl.js';

const attributes = { alpha:false, depth:false, stencil:false, antialias:false };
const sampleWidth = 16, sampleHeight = 9;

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
  constructor(gl, {width, height, webglMotion720}) {
    this.gl = gl;
    this.flow = new LegacyFlowWebGL(gl, width, height, {limitMotion720: webglMotion720});
    this.inputs = [];
    this.outputs = [];
    this.samples = [];
    this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.size = [width, height];
    this.thumbnail = new OffscreenCanvas(sampleWidth, sampleHeight).getContext('2d', {willReadFrequently:true});
    this.generated = 0;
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
    const {texture} = this.flow.target(this.size, gl.RGBA8);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return this.inputs.push(texture) - 1;
  }
  addOutput() { return this.outputs.push(this.flow.addOutput()) - 1; }
  inputTexture(i) { return this.inputs[i]; }
  outputTexture(i) { return this.outputs[i].texture; }

  write(slot, video) {
    if (slot === this.cachedLumaSlot) this.cachedLumaSlot = -1;
    const gl = this.gl, [width, height] = this.size;
    let source = video;
    if (width !== (video.videoWidth ?? video.displayWidth) || height !== (video.videoHeight ?? video.displayHeight)) {
      this.scaler ??= new OffscreenCanvas(width, height).getContext('2d', {alpha:false});
      this.scaler.drawImage(video, 0, 0, width, height);
      source = this.scaler.canvas;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.inputs[slot]);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.thumbnail.drawImage(source, 0, 0, sampleWidth, sampleHeight);
      this.samples[slot] = this.thumbnail.getImageData(0, 0, sampleWidth, sampleHeight).data;
    } catch (error) {
      this.scaler = null;
      this.thumbnail.canvas.width = sampleWidth;
      throw error;
    }
  }

  isDissolve(slot, pts) {
    return isLinearDissolve(this.olderSample, this.lastSample, this.samples[slot], this.lastGap, pts - this.lastPts);
  }

  classify(first, last, pts) {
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
    if (!ext) { draw(); return null; }
    const query = gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    try { draw(); } finally { gl.endQuery(ext.TIME_ELAPSED_EXT); }
    return new Promise(resolve => {
      const poll = () => {
        if (this.closed || gl.isContextLost() || gl.getParameter(ext.GPU_DISJOINT_EXT)) {
          gl.deleteQuery(query);
          resolve(null);
        } else if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
          const ns = gl.getQueryParameter(query, gl.QUERY_RESULT);
          gl.deleteQuery(query);
          resolve(ns / 1e6);
        } else setTimeout(poll, 5);
      };
      setTimeout(poll, 5);
    });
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
    if (timed) return {cost:this.measure(draw)};
    draw();
    return {};
  }
  pushTimed(slot, pts) { return this.push(slot, pts, true); }
  generate(t, slot) {
    if (this.previous < 0) return false;
    this.flow.generate(t, this.outputs[slot]);
    this.generated++;
    return true;
  }
  generateTimed(t, slot) {
    if (this.previous < 0) return {written:false};
    return {written:true, cost:this.measure(() => this.generate(t, slot))};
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
  report() { return {inputs:this.inputs.length, outputs:this.outputs.length, flowGenerated:this.generated, motionSize:this.flow.levels[0].size}; }
  free() { this.closed = true; this.flow.destroy(); }
}

export async function openWebGLPlayer(canvas) {
  await init();
  const gl = canvas.getContext('webgl2', attributes);
  if (!gl) throw Error('WebGL 2 is unavailable');
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    kind:'webgl2', class:'WebGL 2', gl, f16:false,
    name:debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    timestamps:!!gl.getExtension('EXT_disjoint_timer_query_webgl2'),
    adapters:{CostSampler}, nudge:{wrap:value => Promise.resolve(value)},
    createPacer:options => new FhPacer({...pacerDefaults(), ...options}),
    openStream:spec => new WebGLFlowStream(gl, spec),
    report:() => ({backend:'webgl2'}),
    free() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}

export class WebGLPresenter {
  constructor(gl, getStream) { this.gl = gl; this.getStream = getStream; }
  present(texture, {compare, splitX, width, height}) {
    const flow = this.getStream()?.flow;
    if (!flow || this.gl.isContextLost()) return false;
    flow.present(texture);
    if (compare) {
      const gl = this.gl;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, Math.round(splitX * width), height);
      try { flow.present(compare); } finally { gl.disable(gl.SCISSOR_TEST); }
    }
    return true;
  }
  configure() { return false; }
  invalidate() {}
  destroy() {}
}
