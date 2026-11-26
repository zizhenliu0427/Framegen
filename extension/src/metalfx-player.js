import init, { FhPacer } from '../engine/flyhigh_web.js';
import { CostSampler, pacerDefaults } from '../engine/adapters.js';

export function bridgeSize(w, h, quality = 480) {
  const short = Math.min(720, quality), long = Math.round(short * 16 / 9);
  const scale = Math.min(1, long / Math.max(w, h), short / Math.min(w, h));
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export function nativeDisplayLimit(displayHz, sourceHz, previous = 2) {
  if (!(displayHz > 0 && sourceHz > 0)) return previous;
  for (const factor of [4, 2]) {
    const tolerance = previous >= factor ? 0.95 : 0.98;
    if (displayHz >= sourceHz * factor * tolerance) return factor;
  }
  return 1;
}

export class NativeAutoRate {
  constructor() {
    this.loadLimit = 4;
    this.qualityLimit = 720;
    this.recoveryWindows = 0;
    this.requiredWindows = 3;
    this.baseline = null;
  }

  update(now, ceiling, counters, busyPairs, maxQuality) {
    const factor = Math.min(ceiling, this.loadLimit);
    const current = {
      now, factor, sources:counters.sources, requests:counters.requests,
      late:counters.late_fallbacks, busy:busyPairs,
    };
    const last = this.baseline;
    if (!last || last.factor !== factor || now - last.now > 4000 || current.sources < last.sources ||
        current.requests < last.requests || current.busy < last.busy || current.late < last.late) {
      this.baseline = current;
      this.recoveryWindows = 0;
      return factor;
    }
    if (now - last.now < 1600) return factor;
    this.baseline = current;
    const sources = current.sources - last.sources, requests = current.requests - last.requests;
    if (sources < 6 || (factor > 1 && requests < 6)) {
      this.recoveryWindows = 0;
      return factor;
    }
    const misses = Math.max((current.late - last.late) / Math.max(requests, 1), (current.busy - last.busy) / sources);
    const quality = Math.min(maxQuality, this.qualityLimit);
    if (factor > 1 && misses > 0.18) {
      if (quality > 480) this.qualityLimit = 480;
      else if (quality > 360) this.qualityLimit = 360;
      else this.loadLimit = factor / 2;
      this.recoveryWindows = 0;
      this.baseline = null;
      this.requiredWindows = Math.min(12, this.requiredWindows + 1);
    } else if ((factor < ceiling || quality < maxQuality) && misses < 0.05) {
      if (++this.recoveryWindows >= this.requiredWindows) {
        if (factor < ceiling) this.loadLimit = factor * 2;
        else this.qualityLimit = this.qualityLimit < 480 ? 480 : 720;
        this.recoveryWindows = 0;
        this.baseline = null;
      }
    } else {
      this.recoveryWindows = 0;
    }
    return Math.min(ceiling, this.loadLimit);
  }
}

class Connection {
  constructor() {
    this.queue = Promise.resolve();
    this.port = chrome.runtime.connect({ name: 'framegen-metal' });
    this.port.onMessage.addListener(reply => {
      if (reply.error) this.finish(new Error(reply.error));
      else this.finish(null, reply);
    });
    this.port.onDisconnect.addListener(() => {
      this.closed = true;
      this.finish(new Error(chrome.runtime.lastError?.message || 'Framegen MetalFX host disconnected. Check the native host installation.'));
    });
  }
  finish(error, reply) {
    if (!this.pending) return;
    const { resolve, reject, timer } = this.pending;
    this.pending = null;
    clearTimeout(timer);
    if (error) reject(error); else resolve(reply);
  }
  send(message) {
    if (this.closed || this.pending) return Promise.reject(new Error('MetalFX host unavailable or busy'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('MetalFX host timed out')), 5000);
      this.pending = { resolve, reject, timer };
      try { this.port.postMessage(message); } catch (e) { this.close(e); }
    });
  }
  close(reason = new Error('MetalFX session closed')) {
    this.closed = true;
    this.finish(reason);
    this.port.disconnect();
  }
}

export class NativeStream {
  constructor(connection, {width, height}) {
    this.connection = connection;
    this.raw = width * height <= 640 * 360 && Math.max(width, height) <= 640;
    this.width = width;
    this.height = height;
    this.thumb = new OffscreenCanvas(16, 9).getContext('2d', {willReadFrequently:true});
    this.inputs = [];
    this.outputs = [];
    this.phases = [];
    this.presented = [0, 0, 0];
    this.session = crypto.randomUUID();
    this.serial = 0;
    this.returned = this.busyPairs = 0;
    this.totalMs = 0;
    this.inFlight = 0;
    this.reset();
    this.addInput(); this.addInput(); this.addOutput();
  }
  reset() {
    this.latest = -1;
    this.acknowledged = null;
    this.generation = (this.generation || 0) + 1;
    for (const input of this.inputs) { input.frame?.close(); this.releasePair(input); input.frame = input.encoded = null; }
  }
  addInput() {
    const canvas = new OffscreenCanvas(this.width, this.height);
    return this.inputs.push({canvas, ctx:canvas.getContext('2d', {alpha:false, willReadFrequently:this.raw})}) - 1;
  }
  addOutput() { return this.outputs.push(new OffscreenCanvas(this.width, this.height)) - 1; }
  nextInput(inUse) { return this.inputs.findIndex((_, i) => i !== this.latest && !inUse.includes(i)); }
  inputTexture(i) { return this.inputs[i].frame ?? this.inputs[i].canvas; }
  outputTexture(i) { return this.outputs[i]; }
  write(i, video) {
    if (video.mediaKeys) throw new Error('MetalFX requires readable, unprotected video');
    const input = this.inputs[i];
    input.frame?.close();
    input.frame = new VideoFrame(video);
    if (['pq', 'hlg'].includes(input.frame.colorSpace?.transfer)) {
      input.frame.close(); input.frame = null;
      throw new Error('MetalFX preview currently supports SDR video');
    }
    input.ctx.drawImage(input.frame, 0, 0, this.width, this.height);
    this.thumb.drawImage(input.canvas, 0, 0, 16, 9);
    input.sample = this.thumb.getImageData(0, 0, 16, 9).data;
    input.encoded = null;
    this.releasePair(input);
    input.id = this.session + '/' + ++this.serial;
  }
  classify(first, last) {
    const a = this.inputs[first].sample, b = this.inputs[last].sample;
    let total = 0, peak = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2]);
      total += d; peak = Math.max(peak, d);
    }
    const mean = total / (16 * 9 * 765);
    return { kind: mean > 90/765 ? 'cut' : 'motion', mean, max:peak/765, motion:mean*255 };
  }
  push(i) { this.latest = i; return {}; }
  pushTimed(i) { return this.push(i); }
  releasePair(input) {
    for (const image of input.mid?.images || []) image.close?.();
    input.mid = null;
  }
  encode(input, raw) {
    if (input.encoded?.raw === raw) return input.encoded.data;
    let data;
    if (raw) {
      const pixels = input.ctx.getImageData(0, 0, this.width, this.height).data;
      data = Promise.resolve(new Uint8Array(pixels.buffer).toBase64());
    } else {
      data = input.canvas.convertToBlob({type:'image/jpeg', quality:0.90})
        .then(blob => blob.arrayBuffer()).then(buffer => new Uint8Array(buffer).toBase64());
    }
    input.encoded = {raw, data};
    return data;
  }
  preparePair(first, last, seconds, factor = 2) {
    if (this.inFlight >= 2) {
      this.busyPairs++;
      return;
    }
    const from = this.inputs[first], to = this.inputs[last], fromId = from.id, toId = to.id;
    const generation = this.generation, raw = this.raw && factor === 2, start = performance.now();
    const encoded = Promise.all([this.encode(from, raw), this.encode(to, raw)]);
    encoded.catch(() => {});
    const pair = {from:fromId, factor, images:[]};
    this.inFlight++;
    to.mid = pair;
    const transfer = this.connection.queue.then(async () => {
      const [previous, current] = await encoded;
      if (generation !== this.generation || to.mid !== pair) return null;
      const message = {op:'mid', encoding:raw ? 'rgba' : 'jpeg', width:this.width, height:this.height,
        from:fromId, to:toId, current, seconds, factor};
      if (this.acknowledged !== fromId) message.previous = previous;
      const reply = await this.connection.send(message);
      if (generation !== this.generation) return null;
      this.acknowledged = toId;
      return reply;
    });
    // The host owns one temporal history. Decode the reply while the next pair uses that history.
    this.connection.queue = transfer.then(() => {}, () => {});
    pair.ready = transfer.then(async reply => {
      if (!reply || to.mid !== pair) return false;
      if (raw) {
        const rgb = Uint8Array.fromBase64(reply.rgb), image = new ImageData(this.width, this.height);
        if (rgb.length !== this.width * this.height * 3) throw new Error('Invalid MetalFX reply');
        for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
          image.data[j] = rgb[i]; image.data[j+1] = rgb[i+1]; image.data[j+2] = rgb[i+2]; image.data[j+3] = 255;
        }
        pair.images = [image];
      } else {
        const phases = factor === 2 ? [reply.jpeg] : reply.phases;
        if (phases?.length !== factor - 1) throw new Error('Invalid MetalFX phase count');
        const decoded = await Promise.allSettled(phases.map(async data => {
          const blob = new Blob([Uint8Array.fromBase64(data)], {type:'image/jpeg'});
          return createImageBitmap(blob);
        }));
        const failed = decoded.find(r => r.status === 'rejected');
        const images = decoded.filter(r => r.status === 'fulfilled').map(r => r.value);
        if (failed || generation !== this.generation || to.mid !== pair) {
          for (const image of images) image.close();
          if (failed) throw failed.reason;
          return false;
        }
        pair.images = images;
      }
      this.returned++;
      this.totalMs += performance.now() - start;
      return true;
    }).finally(() => { this.inFlight--; });
    pair.ready.catch(() => {});
  }
  async midpoint(request, out) {
    const input = this.inputs[request.current], pair = input?.mid;
    if (!pair || pair.from !== this.inputs[request.previous]?.id) return false;
    const phase = request.t * pair.factor;
    if (!Number.isInteger(phase) || phase <= 0 || phase >= pair.factor) return false;
    if (!await pair.ready || input.mid !== pair) return false;
    const image = pair.images[phase - 1], ctx = this.outputs[out].getContext('2d');
    if (image instanceof ImageData) ctx.putImageData(image, 0, 0);
    else ctx.drawImage(image, 0, 0);
    this.phases[out] = request.t;
    return true;
  }
  didPresentOutput(out) { this.presented[this.phases[out] * 4 - 1]++; }
  report() {
    return {
      inputs:this.inputs.length, outputs:this.outputs.length, returned:this.returned, skippedBusy:this.busyPairs,
      presentedPhases:[...this.presented], meanRoundTripMs:this.returned ? this.totalMs / this.returned : null,
    };
  }
  free() { this.reset(); }
}

export async function openMetalFXPlayer() {
  const connection = new Connection();
  try {
    const [reply] = await Promise.all([connection.send({op:'probe'}), init()]);
    if (reply.version !== 2 || !reply.factors?.includes(4) || !reply.device) throw new Error('Rebuild the Framegen MetalFX native host to enable this version');
    return {
      kind:'metalfx', class:'MetalFX', name:reply.device, f16:false, timestamps:false,
      adapters:{CostSampler}, nudge:{wrap:value => Promise.resolve(value)},
      createPacer:options => new FhPacer({...pacerDefaults(), ...options}),
      openStream:spec => new NativeStream(connection, spec), report:() => ({backend:'metalfx'}),
      free:() => connection.close(),
    };
  } catch (e) { connection.close(); throw e; }
}

export class NativePresenter {
  constructor(canvas) { this.ctx = canvas.getContext('2d', {alpha:false}); }
  present(frame, {width, height, compare, splitX}) {
    this.ctx.drawImage(frame, 0, 0, width, height);
    if (compare && splitX > 0) {
      this.ctx.save(); this.ctx.beginPath(); this.ctx.rect(0, 0, width * splitX, height); this.ctx.clip();
      this.ctx.drawImage(compare, 0, 0, width, height); this.ctx.restore();
    }
    return true;
  }
  ready = Promise.resolve();
  configure() { return false; }
  invalidate() {}
  destroy() {}
}
