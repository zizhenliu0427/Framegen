import init, { FhPacer } from '../engine/flyhigh_web.js';
import { CostSampler, pacerDefaults } from '../engine/adapters.js';
import { isWindowsFG, WINDOWS_FG, maxNativeFactor } from './native-methods.js';
import { MotionSampler } from './motion-sampler.js';
import { nativeStaticDetail } from './native-static-detail.js';
import { AV1_HDR, HdrFrameEncoder, readHdrPhase, supportsHardwareAv1Hdr, supportsNativeHdrFrames } from './videotoolbox-hdr.js';
import { VfgVideoTransport, vfgCodec } from './vfg-video.js';

export function bridgeSize(w, h, quality = 480, maxQuality = 720) {
  const short = Math.min(maxQuality, quality), long = Math.round(short * 16 / 9);
  const scale = Math.min(1, long / Math.max(w, h), short / Math.min(w, h));
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export function nativeDisplayLimit(displayHz, sourceHz, previous = 2) {
  if (!(displayHz > 0 && sourceHz > 0)) return previous;
  for (const factor of [8, 4, 2]) {
    const tolerance = previous >= factor ? 0.95 : 0.98;
    if (displayHz >= sourceHz * factor * tolerance) return factor;
  }
  return 1;
}

const QUALITY_STEPS = [360, 480, 720, 1080, 1440];
const HOST_SIDES = [1080, 1440, 2160];

export class NativeAutoRate {
  constructor(maxQuality = 720) {
    this.loadLimit = 4;
    this.qualityLimit = maxQuality;
    this.recoveryWindows = 0;
    this.requiredWindows = 3;
    this.baseline = null;
  }

  update(now, ceiling, counters, busyPairs, maxQuality, presentedMids = null) {
    const factor = Math.min(ceiling, this.loadLimit);
    const current = {
      now, factor, sources:counters.sources, requests:counters.requests,
      late:counters.late_fallbacks, busy:busyPairs, presentedMids,
    };
    const last = this.baseline;
    if (!last || last.factor !== factor || now - last.now > 4000 || current.sources < last.sources ||
        current.requests < last.requests || current.busy < last.busy || current.late < last.late ||
        (presentedMids == null) !== (last.presentedMids == null) || presentedMids < last.presentedMids) {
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
    const missedMids = presentedMids != null && factor === 8 && requests > 0 ? 1 - (presentedMids - last.presentedMids) / requests : 0;
    const misses = Math.max((current.late - last.late) / Math.max(requests, 1), (current.busy - last.busy) / sources, missedMids);
    const quality = Math.min(maxQuality, this.qualityLimit);
    const needsHeadroom = presentedMids != null && ceiling === 8 && factor < ceiling && quality > QUALITY_STEPS[0] && misses >= 0.05;
    if (factor > 1 && (misses > 0.18 || needsHeadroom)) {
      if (quality > QUALITY_STEPS[0]) this.qualityLimit = QUALITY_STEPS.findLast(step => step < quality);
      else this.loadLimit = factor / 2;
      this.recoveryWindows = 0;
      this.baseline = null;
      this.requiredWindows = presentedMids != null && factor === 8 && quality > 1440
        ? Math.min(60, Math.max(20, this.requiredWindows * 2)) : Math.min(12, this.requiredWindows + 1);
    } else if ((factor < ceiling || quality < maxQuality) && misses < 0.05) {
      if (++this.recoveryWindows >= this.requiredWindows) {
        if (factor < ceiling) this.loadLimit = factor * 2;
        else this.qualityLimit = Math.min(maxQuality, QUALITY_STEPS.find(step => step > this.qualityLimit) ?? maxQuality);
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
  constructor(portName) {
    this.queue = Promise.resolve();
    this.replied = [];
    this.depth = 2;
    this.pending = [];
    this.port = chrome.runtime.connect({ name: portName });
    this.port.onMessage.addListener(reply => {
      const pending = this.pending[0];
      if (pending?.chunks) {
        const chunks = pending.chunks;
        if (typeof reply.chunk === 'string') {
          const phase = chunks[reply.phase];
          if (!Array.isArray(phase) || phase.length >= 12 || reply.chunk.length > 960000) {
            this.close(new Error('Invalid native image chunk'));
          } else phase.push(reply.chunk);
          return;
        }
        if (!reply.error && !reply.vfgAvcUnavailable) {
          if (reply.parts !== chunks.length) { this.close(new Error('Incomplete native image reply')); return; }
          const images = chunks.map(parts => parts.length ? parts.join('') : null);
          reply = pending.hdr ? {phases:images} : images.length === 1 ? {jpeg:images[0]} : {phases:images};
        }
      }
      if (reply.error) this.finish(new Error(reply.error));
      else this.finish(null, reply);
    });
    this.port.onDisconnect.addListener(() => {
      this.closed = true;
      this.fail(new Error(chrome.runtime.lastError?.message || 'Framegen host disconnected. Check the native host installation.'));
    });
  }
  finish(error, reply) {
    const pending = this.pending.shift();
    if (!pending) return;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve(reply);
  }
  fail(reason) {
    while (this.pending.length) this.finish(reason);
  }
  send(message, depth = 1) {
    if (this.closed || this.pending.length >= depth) return Promise.reject(new Error('Native host unavailable or busy'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('Native host timed out')), this.cold ? 30000 : 5000);
      const hdr = message.encoding === 'vp9-hdr' || message.encoding === 'av1-hdr';
      const chunks = message.jpegParts || hdr ? Array.from({length:message.factor-1}, () => []) : null;
      this.pending.push({ resolve, reject, timer, chunks, hdr });
      try { this.port.postMessage(message); } catch (e) { this.close(e); }
    });
  }
  close(reason = new Error('Native session closed')) {
    this.closed = true;
    this.fail(reason);
    this.port.disconnect();
  }
}

export class NativeStream {
  constructor(connection, {width, height, hdrTransfer}) {
    this.connection = connection;
    this.hdrTransfer = hdrTransfer;
    this.vfgTransport = connection.vfgAvc && !hdrTransfer && !(width % 2 || height % 2)
      ? new VfgVideoTransport(width, height) : null;
    const av1 = !!hdrTransfer && connection.hdrAv1 === true && !(width % 2 || height % 2);
    this.hdrEncoder = hdrTransfer ? new HdrFrameEncoder(width, height, av1 ? {codec:AV1_HDR, hardwareAcceleration:'prefer-hardware'} : {}) : null;
    // 10-bit phases cannot be copied out of the decoder pool like SDR 8x phases, and the phases waiting on screen
    // outnumber one pool. Pairs start with a key frame, so they rotate over decoders instead of flushing each one.
    this.hdrPhases = av1 ? new VfgVideoTransport(width, height, {codec:AV1_HDR, decoders:3}) : null;
    this.raw = !hdrTransfer && !connection.jpegParts && width * height <= 640 * 360 && Math.max(width, height) <= 640;
    this.width = width;
    this.height = height;
    this.detail = !hdrTransfer && connection.jpegParts && Math.max(width,height) > 1280 ? nativeStaticDetail(width,height) : null;
    this.openedAt = performance.now();
    // A tiny software canvas can read a whole 4K frame back on the main thread before scaling it.
    this.thumb = hdrTransfer || (connection.resizable && this.vfgTransport) ? new OffscreenCanvas(256, 144).getContext('2d')
      : new OffscreenCanvas(16, 9).getContext('2d', {willReadFrequently:true});
    this.sampler = !hdrTransfer && connection.resizable && this.vfgTransport ? MotionSampler.create(16, 9) : null;
    this.inputs = [];
    this.outputs = [];
    this.phases = [];
    this.presented = Array(Math.max(4, connection.maxFactor ?? 4) - 1).fill(0);
    this.session = crypto.randomUUID();
    this.serial = 0;
    this.returned = this.busyPairs = 0;
    this.heldPhases = 0;
    this.totalMs = 0;
    this.inFlight = 0;
    this.reset();
    this.addInput(); this.addInput(); this.addOutput();
  }
  reset() {
    this.latest = -1;
    this.acknowledged = null;
    this.generation = (this.generation || 0) + 1;
    this.hdrEncoder?.close();
    this.hdrPhases?.close();
    this.vfgTransport?.close();
    if (this.hdrTransfer) {
      for (const output of this.outputs) output?.close();
      this.outputs.fill(null);
    }
    for (const input of this.inputs) { input.frame?.close(); this.releasePair(input); input.frame = input.anchor = input.encoded = null; }
  }
  addInput() {
    if (this.hdrTransfer) return this.inputs.push({}) - 1;
    const canvas = new OffscreenCanvas(this.width, this.height);
    return this.inputs.push({canvas, ctx:canvas.getContext('2d', {alpha:false, willReadFrequently:this.raw})}) - 1;
  }
  addOutput() { return this.outputs.push(this.hdrTransfer ? null : new OffscreenCanvas(this.width, this.height)) - 1; }
  nextInput(inUse) { return this.inputs.findIndex((_, i) => i !== this.latest && !inUse.includes(i)); }
  inputTexture(i) { return this.inputs[i].anchor ?? this.inputs[i].frame ?? this.inputs[i].canvas; }
  outputTexture(i) { return this.outputs[i]; }
  write(i, video, copyAnchor = false) {
    if (video.mediaKeys) throw new Error('Native interpolation requires readable, unprotected video');
    const input = this.inputs[i];
    input.frame?.close();
    input.frame = new VideoFrame(video);
    const space = input.frame.colorSpace;
    if (this.hdrTransfer && space.transfer === this.hdrTransfer && space.matrix === 'bt2020-ncl' &&
        space.primaries === 'bt2020' && typeof space.fullRange === 'boolean') {
      input.color = space.toJSON();
    } else if (this.hdrTransfer || ['pq', 'hlg'].includes(space?.transfer)) {
      input.frame.close(); input.frame = null;
      throw new Error(this.hdrTransfer ? 'Native HDR requires a consistent BT.2020 PQ or HLG source'
        : 'This native interpolation mode requires SDR video');
    }
    if (!this.hdrTransfer) {
      input.ctx.drawImage(input.frame, 0, 0, this.width, this.height);
      const {displayWidth, displayHeight} = input.frame;
      const sameSize = displayWidth === this.width && displayHeight === this.height;
      if (copyAnchor && this.vfgTransport && !sameSize) {
        if (input.anchor?.width !== displayWidth || input.anchor.height !== displayHeight) {
          input.anchor = new OffscreenCanvas(displayWidth, displayHeight);
        }
        input.anchor.getContext('2d', {alpha:false}).drawImage(input.frame, 0, 0);
      } else input.anchor = null;
      if (sameSize || input.anchor) {
        input.frame.close();
        input.frame = null;
      }
    }
    if (this.sampler) {
      const {canvas} = input;
      input.sample = this.sampler.sample(canvas).then(data => data ?? (this.sampler = null, this.readSample(canvas)));
    } else input.sample = this.readSample(this.hdrTransfer ? input.frame : input.canvas);
    input.encoded = null;
    this.releasePair(input);
    input.sequence = ++this.serial;
    input.id = this.session + '/' + input.sequence;
  }
  discardSource(slot) {
    const input = this.inputs[slot];
    input.frame?.close();
    input.frame = null;
  }
  releasePresentedSources(slot) {
    if (!this.hdrPhases || !this.connection.resizable) return;
    const sequence = this.inputs[slot].sequence;
    for (const input of this.inputs) {
      if (input === this.inputs[this.latest] || !(input.sequence < sequence)) continue;
      input.frame?.close();
      input.frame = null;
      this.releasePair(input);
    }
  }
  readSample(image) {
    const hdrMotion = this.hdrTransfer && this.connection.resizable;
    const sampleWidth = hdrMotion ? 128 : 16, sampleHeight = hdrMotion ? 72 : 9;
    this.thumb.drawImage(image, 0, 0, sampleWidth, sampleHeight);
    return this.thumb.getImageData(0, 0, sampleWidth, sampleHeight).data;
  }
  classify(first, last) {
    const a = this.inputs[first].sample, b = this.inputs[last].sample;
    if (a instanceof Promise || b instanceof Promise) return Promise.all([a, b]).then(([a, b]) => this.compare(a, b));
    return this.compare(a, b);
  }
  compare(a, b) {
    const histogram = this.hdrTransfer && this.connection.resizable ? (this.motionHistogram ??= new Uint16Array(766)) : null;
    histogram?.fill(0);
    let total = 0, peak = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2]);
      total += d; peak = Math.max(peak, d);
      if (histogram) histogram[d]++;
    }
    const samples = a.length / 4;
    if (histogram) {
      let outliers = Math.floor(samples / 1000);
      while (peak > 0 && histogram[peak] <= outliers) {
        outliers -= histogram[peak];
        peak--;
      }
    }
    const mean = total / (samples * 765);
    return { kind: mean > 90/765 ? 'cut' : 'motion', mean, max:peak/765, motion:mean*255 };
  }
  push(i) { this.latest = i; return {}; }
  pushTimed(i) { return this.push(i); }
  releasePair(input) {
    for (const image of input.mid?.images || []) image?.close?.();
    input.mid = null;
  }
  encode(input, raw, video) {
    if (video) {
      if (input.vfgId !== input.id) {
        input.vfgId = input.id;
        input.vfgPacket = video.encode(input.canvas);
      }
      return input.vfgPacket;
    }
    if (input.encoded?.raw === raw) return input.encoded.data;
    let data;
    if (this.hdrEncoder) {
      data = this.hdrEncoder.encode(input.frame);
    } else if (raw) {
      const pixels = input.ctx.getImageData(0, 0, this.width, this.height).data;
      data = Promise.resolve(new Uint8Array(pixels.buffer).toBase64());
    } else {
      const quality = this.connection.jpegParts && Math.max(this.width, this.height) > 1280 ? 0.95 : 0.90;
      data = input.canvas.convertToBlob({type:'image/jpeg', quality})
        .then(blob => blob.arrayBuffer()).then(buffer => new Uint8Array(buffer).toBase64());
    }
    input.encoded = {raw, data};
    return data;
  }
  preparePair(first, last, seconds, factor = 2) {
    const video = this.vfgTransport, pipelined = !!(video || this.hdrPhases);
    if (!pipelined && this.connection.resizable && (factor > 4 || Math.max(this.width, this.height) > 1920 ||
        this.width * this.height > 1920 * 1080)) return;
    const depth = pipelined ? this.connection.depth : 1;
    // A 4K 8x pair takes about 70 ms from encoding its source to decoding its phases, so two or three are in flight
    // at once. The browser encoder and the host each hitch for 90 to 160 ms now and then; one slot beyond the host's
    // depth lets a pair wait out a hitch instead of being skipped, which Auto read as missing headroom.
    const limit = pipelined ? depth + 2 : factor > 2 && this.connection.jpegParts && Math.max(this.width, this.height) > 1280 ? 1 : 2;
    if (this.inFlight >= limit) {
      this.busyPairs++;
      return;
    }
    const from = this.inputs[first], to = this.inputs[last], fromId = from.id, toId = to.id;
    if (this.hdrTransfer && from.color.fullRange !== to.color.fullRange) return;
    const color = to.color;
    const displayWidth = to.frame?.displayWidth, displayHeight = to.frame?.displayHeight;
    const generation = this.generation, raw = this.raw && factor === 2, start = performance.now();
    const encoded = Promise.all([this.encode(from, raw, video), this.encode(to, raw, video)]);
    encoded.catch(() => {});
    const pair = {from:fromId, factor, images:[]};
    this.inFlight++;
    to.mid = pair;
    const prior = pipelined && this.connection.replied.at(1 - depth);
    const posted = this.connection.queue.then(async () => {
      let previous, current;
      try { [previous, current] = await encoded; }
      catch (error) {
        if (generation !== this.generation) return null;
        if (!video) throw error;
        this.disableVideo(video);
        return null;
      }
      if (generation !== this.generation || to.mid !== pair || (video && video !== this.vfgTransport)) return null;
      const message = {op:'mid', encoding:raw ? 'rgba' : 'jpeg', width:this.width, height:this.height,
        from:fromId, to:toId, current, seconds, factor};
      if (this.hdrTransfer) Object.assign(message, {encoding:this.hdrPhases ? 'av1-hdr' : 'vp9-hdr', transfer:this.hdrTransfer, fullRange:color.fullRange});
      if (this.hdrPhases) message.jpegParts = true;
      if (this.connection.jpegParts && Math.max(this.width, this.height) > 1280) message.jpegParts = true;
      if (video) {
        Object.assign(message, {encoding:'vfg-avc', jpegParts:true});
        if (typeof video.fullRange === 'boolean') message.fullRange = video.fullRange;
      }
      if (this.acknowledged !== fromId || this.acknowledgedFactor !== factor || this.acknowledgedEncoding !== message.encoding) message.previous = previous;
      const reply = this.connection.send(message, depth);
      reply.catch(() => {});
      this.acknowledged = toId;
      this.acknowledgedFactor = factor;
      this.acknowledgedEncoding = message.encoding;
      return {reply};
    });
    const transfer = posted.then(async sent => {
      if (!sent) return null;
      let reply;
      try { reply = await sent.reply; }
      catch (error) { this.acknowledged = null; throw error; }
      if (generation !== this.generation) return null;
      if (reply.vfgAvcUnavailable && video) {
        this.disableVideo(video);
        return null;
      }
      return reply;
    });
    // The host owns one temporal history and answers in order, so the video transport posts the next pair once
    // this one is sent and the pair depth - 1 before it has replied; the other transports wait for the reply.
    if (pipelined) this.connection.replied = [...this.connection.replied, transfer.then(() => {}, () => {})].slice(-2);
    this.connection.queue = (pipelined ? Promise.all([posted, prior]) : transfer).then(() => {}, () => { this.acknowledged = null; });
    pair.ready = transfer.then(async reply => {
      if (!reply || to.mid !== pair) return false;
      if (raw && reply.rgb === null) { this.heldPhases++; return false; }
      if (raw) {
        const rgb = Uint8Array.fromBase64(reply.rgb), image = new ImageData(this.width, this.height);
        if (rgb.length !== this.width * this.height * 3) throw new Error('Invalid native host reply');
        for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
          image.data[j] = rgb[i]; image.data[j+1] = rgb[i+1]; image.data[j+2] = rgb[i+2]; image.data[j+3] = 255;
        }
        pair.images = [image];
      } else {
        const phases = this.hdrTransfer || factor > 2 ? reply.phases : [reply.jpeg];
        if (phases?.length !== factor - 1) throw new Error('Invalid native phase count');
        let images;
        if (video) {
          // The phases of an 8x pair waiting out the presentation delay (about 35 at 160 ms) outnumber the 15 to 22
          // frames a hardware decoder lends out, and holding them stalls it, so those are copied out.
          try { images = await video.decode(phases, {copy:phases.length > 3}); }
          catch {
            if (generation !== this.generation) return false;
            this.disableVideo(video);
            return false;
          }
        } else if (this.hdrPhases) {
          images = hdrPhaseFrames(await this.hdrPhases.decode(phases), color, displayWidth, displayHeight);
        } else {
          const decoded = await Promise.allSettled(phases.map(async data => {
            if (data === null) return null;
            if (this.hdrTransfer) return readHdrPhase(data, this.width, this.height, color, displayWidth, displayHeight);
            const blob = new Blob([Uint8Array.fromBase64(data)], {type:'image/jpeg'});
            return createImageBitmap(blob);
          }));
          images = decoded.filter(r => r.status === 'fulfilled').map(r => r.value);
          const failed = decoded.find(r => r.status === 'rejected');
          if (failed) {
            for (const image of images) image?.close();
            throw failed.reason;
          }
        }
        if (generation !== this.generation || to.mid !== pair) {
          for (const image of images) image?.close();
          return false;
        }
        pair.images = images;
        this.heldPhases += pair.images.filter(image => !image).length;
        if (!pair.images.some(Boolean)) return false;
      }
      this.connection.cold = false;
      if (!this.returned) this.firstReplyAt = performance.now();
      this.returned++;
      this.totalMs += performance.now() - start;
      return true;
    }).finally(() => { this.inFlight--; });
    pair.ready.catch(error => { if (generation === this.generation) this.lastError = String(error.message || error); });
  }
  disableVideo(video) {
    if (video !== this.vfgTransport) return;
    this.vfgTransport = null;
    if (this.connection.resizable) this.connection.vfgAvc = false;
    this.acknowledged = null;
    video.close();
  }
  async midpoint(request, out) {
    const input = this.inputs[request.current], pair = input?.mid;
    if (!pair || pair.from !== this.inputs[request.previous]?.id) return false;
    const phase = request.t * pair.factor;
    if (!Number.isInteger(phase) || phase <= 0 || phase >= pair.factor) return false;
    if (!await pair.ready || input.mid !== pair) return false;
    const image = pair.images[phase - 1];
    if (!image) return false;
    if (this.hdrTransfer) {
      this.outputs[out]?.close();
      this.outputs[out] = image.clone();
      this.phases[out] = request.t;
      return true;
    }
    const ctx = this.outputs[out].getContext('2d');
    const first = this.inputs[request.previous];
    if (image instanceof ImageData) ctx.putImageData(image, 0, 0);
    else if (first?.id !== pair.from || !this.detail?.draw(ctx, first, input, image, request.t)) ctx.drawImage(image, 0, 0);
    this.phases[out] = request.t;
    return true;
  }
  didPresentOutput(out) { this.presented[this.phases[out] * (this.presented.length + 1) - 1]++; }
  releaseOutput(out) {
    if (!this.hdrPhases || !this.connection.resizable) return;
    this.outputs[out]?.close();
    this.outputs[out] = null;
  }
  report() {
    return {
      inputs:this.inputs.length, outputs:this.outputs.length, returned:this.returned, skippedBusy:this.busyPairs,
      heldPhases:this.heldPhases, lastError:this.lastError,
      staticDetail:!!this.detail, vfgAvc:!!this.vfgTransport, vfgQp:this.vfgTransport?.quantizer ? this.vfgTransport.qp : null,
      hdrTransfer:this.hdrTransfer || null, hdrCodec:this.hdrEncoder?.codec ?? null,
      presentedPhases:[...this.presented], meanRoundTripMs:this.returned ? this.totalMs / this.returned : null,
    };
  }
  free() { this.reset(); this.detail?.free(); this.sampler?.free(); }
}

function hdrPhaseFrames(frames, color, displayWidth, displayHeight) {
  const images = [];
  try {
    for (const frame of frames) {
      const space = frame?.colorSpace;
      if (frame && (space.transfer !== color.transfer || space.primaries !== 'bt2020' || space.matrix !== 'bt2020-ncl' ||
          space.fullRange !== color.fullRange)) throw new Error('Native HDR phase changed colour format');
      images.push(frame && new VideoFrame(frame, {timestamp:0, displayWidth, displayHeight}));
    }
    return images;
  } catch (error) {
    for (const image of images) image?.close();
    throw error;
  } finally {
    for (const frame of frames) frame?.close();
  }
}

function pacerAccepts(factor) {
  try { new FhPacer({mode:{factor}}).free(); return true; } catch { return false; }
}

export async function openNativePlayer(kind) {
  const windows = isWindowsFG(kind);
  const portName = windows ? 'framegen-windows' : kind === 'videoToolbox' ? 'framegen-vt' : 'framegen-metal';
  const probe = windows ? {op:'probe', provider:kind} : {op:'probe'};
  let connection = new Connection(portName), bound = null;
  connection.cold = windows;
  // vvfg and vdlssg keep one frame size (vdlssg also one pixel layout) per process, so a stream with another
  // geometry gets its own host unless the host reports that it rebuilds in place.
  const connect = ({width, height, hdrTransfer}) => {
    const geometry = `${width}x${height}${hdrTransfer ? ' hdr' : ''}`;
    if (windows && kind !== 'winFSR' && !connection.resizable && bound !== null && bound !== geometry) {
      const previous = connection;
      connection = Object.assign(new Connection(portName), {cold:true, maxFactor:previous.maxFactor,
        jpegParts:previous.jpegParts, vfgAvc:previous.vfgAvc, hdrAv1:previous.hdrAv1, depth:previous.depth});
      connection.queue = connection.send(probe).then(() => {}, () => {});
      previous.close();
    }
    bound = geometry;
    return connection;
  };
  try {
    const [reply] = await Promise.all([connection.send(probe), init()]);
    const maxFactor = [8, 4, 2].find(factor => factor <= maxNativeFactor(kind) && reply.factors?.includes(factor) && pacerAccepts(factor));
    if (reply.version !== 2 || !(maxFactor >= Math.min(4, maxNativeFactor(kind))) || !reply.device) throw new Error('Incompatible Framegen native host');
    connection.maxFactor = maxFactor;
    connection.resizable = windows && reply.resizable === true;
    connection.jpegParts = windows && reply.jpegParts === true;
    // The FSR host runs decode and motion, FSR and encode as three stages that each fit a source interval but
    // together take longer than two.
    connection.depth = kind === 'winFSR' ? 3 : 2;
    connection.vfgAvc = windows && reply.vfgAvc === true && typeof VideoDecoder === 'function' &&
      typeof VideoEncoder === 'function' && (await VideoDecoder.isConfigSupported({codec:vfgCodec, optimizeForLatency:true})).supported;
    connection.hdrAv1 = windows && kind !== 'winFSR' && reply.hdrAv1 === true && connection.jpegParts &&
      typeof MediaStreamTrackGenerator === 'function' && await supportsHardwareAv1Hdr(1920, 1080);
    const hdrFrames = connection.hdrAv1 || (kind === 'videoToolbox' && reply.hdrVP9 === true && await supportsNativeHdrFrames());
    return {
      kind, hdrFrames, maxFactor, maxQuality:windows && HOST_SIDES.includes(reply.maxShortSide) ? reply.maxShortSide : 720,
      get jpegOnly() { return kind === 'winVFG' && connection.resizable && !connection.vfgAvc; },
      class:windows ? WINDOWS_FG[kind] : kind === 'videoToolbox' ? 'VideoToolbox' : 'MetalFX', name:reply.device, f16:false, timestamps:false,
      adapters:{CostSampler}, nudge:{wrap:value => Promise.resolve(value)},
      createPacer:options => new FhPacer({...pacerDefaults(), ...options}),
      openStream:spec => new NativeStream(connect(spec), spec), report:() => ({backend:kind}),
      free:() => connection.close(),
    };
  } catch (e) { connection.close(); throw e; }
}

export class NativePresenter {
  constructor(canvas) { this.canvas = canvas; }
  present(frame, {width, height, compare, splitX}) {
    this.ctx ??= this.canvas.getContext('2d', {alpha:false});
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
