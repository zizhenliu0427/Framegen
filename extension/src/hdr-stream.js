import { AV1_HDR, VP9_HDR, HdrFrameEncoder, supportsHardwareAv1Hdr } from './videotoolbox-hdr.js';

const MAX_PENDING_REFERENCES = 3;
// The engine HDR pacer holds each source at least this long; a 10-bit reference that takes longer than the
// pacer's delay misses its frame.
export const HDR_DELAY_MS = 100;

export class ReadableHdrFrames {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.pending = new Map();
  }
  get codec() { return this.encoder?.codec; }
  async encodeChunk(frame) {
    this.encoderReady ??= supportsHardwareAv1Hdr(this.width, this.height).then(av1 => {
      this.encoder ??= new HdrFrameEncoder(this.width, this.height,
        av1 ? {keyframesOnly:false, codec:AV1_HDR, hardwareAcceleration:'prefer-hardware'} : {keyframesOnly:false});
    });
    await this.encoderReady;
    if (this.closed) throw Error('HDR stream closed');
    const encoder = this.encoder;
    try { return await encoder.encodeChunk(frame); }
    catch (error) {
      if (this.closed || encoder.codec !== AV1_HDR) throw error;
      if (this.encoder === encoder) {
        encoder.close(error);
        this.encoder = new HdrFrameEncoder(this.width, this.height, {keyframesOnly:false});
      }
      return this.encoder.encodeChunk(frame);
    }
  }
  async read(frame) {
    const {width, height} = this;
    if (frame.format === 'I420P10' && frame.visibleRect.width === width && frame.visibleRect.height === height) return frame.clone();
    const {chunk, config} = await this.encodeChunk(frame);
    if (this.closed) throw Error('HDR stream closed');
    if (!chunk) return null;
    if (!this.decoder) {
      this.decoder = new VideoDecoder({
        output:frame => {
          const request = this.pending.get(frame.timestamp);
          if (!request) { frame.close(); return; }
          this.pending.delete(frame.timestamp);
          request.resolve(frame);
        },
        error:error => this.close(error),
      });
    }
    if (this.decoderConfig !== config) {
      this.decoder.configure({...config, hardwareAcceleration:'prefer-software', optimizeForLatency:true});
      this.decoderConfig = config;
    }
    const decoded = await new Promise((resolve, reject) => {
      this.pending.set(chunk.timestamp, {resolve, reject});
      try { this.decoder.decode(chunk); }
      catch (error) { this.pending.delete(chunk.timestamp); reject(error); }
    });
    if (!decoded || decoded.format !== 'I420P10' || decoded.timestamp !== chunk.timestamp ||
        decoded.visibleRect.width !== width || decoded.visibleRect.height !== height ||
        decoded.colorSpace.transfer !== frame.colorSpace.transfer || decoded.colorSpace.primaries !== 'bt2020' ||
        decoded.colorSpace.matrix !== 'bt2020-ncl' || decoded.colorSpace.fullRange !== frame.colorSpace.fullRange) {
      decoded?.close();
      throw Error('Unable to read a matching 10-bit HDR reference frame');
    }
    return decoded;
  }
  close(error = Error('HDR stream closed')) {
    this.closed = true;
    this.encoder?.close(error);
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}

export class HdrStream {
  constructor(device, guide, {width, height, hdrTransfer}) {
    this.device = device;
    this.guide = guide;
    this.width = width;
    this.height = height;
    this.hdrTransfer = hdrTransfer;
    this.byteSize = width * height * 3;
    this.generation = 0;
    this.presented = 0;
    this.presentedSources = 0;
    this.repeatedSources = 0;
    this.shownSources = new WeakSet();
    this.midTimes = [];
    this.reading = new Set();
    this.inputs = [];
    this.outputs = [];
    this.targets = [];
    this.referenceStats = {written:0, ready:0, missed:0, deadlineMs:HDR_DELAY_MS};
  }
  hdrReport() {
    const {written, ready, missed} = this.referenceStats;
    return {hdrTransfer:this.hdrTransfer, hdrCodec:this.reader?.codec ?? null, presentedHdrMids:this.presented,
      presentedHdrSources:this.presentedSources, repeatedHdrSources:this.repeatedSources, references:{written, ready, missed}};
  }
  referenceCodec() { return {[AV1_HDR]:'AV1', [VP9_HDR]:'VP9'}[this.reader?.codec] ?? '…'; }
  inputTexture(slot) { return this.inputs[slot]?.anchor; }
  outputTexture(slot) { return this.outputs[slot]; }
  didPresentSource(frame) {
    this.presentedSources++;
    if (this.shownSources.has(frame)) this.repeatedSources++;
    else this.shownSources.add(frame);
  }
  didPresentOutput() {
    this.presented++;
    const now = performance.now();
    this.midTimes.push(now);
    this.midsPerSecond(now);
  }
  midsPerSecond(now = performance.now()) {
    while (this.midTimes.length && this.midTimes[0] <= now-1000) this.midTimes.shift();
    return this.midTimes.length;
  }
  probe(slot, video) { this.guide.write(slot, video); }
  write(slot, video) {
    if (this.readError) throw this.readError;
    const frame = new VideoFrame(video);
    const space = frame.colorSpace;
    try {
      if (space.transfer !== this.hdrTransfer || space.primaries !== 'bt2020' || space.matrix !== 'bt2020-ncl' ||
          typeof space.fullRange !== 'boolean' || frame.rotation || frame.flip) throw Error('Unsupported 10-bit HDR source format');
      this.guide.write(slot, frame);
    } catch (error) {
      frame.close();
      throw error;
    }
    const input = this.inputs[slot] ??= {};
    input.anchor?.close();
    input.anchor = null;
    input.description = {format:'I420P10', codedWidth:this.width, codedHeight:this.height,
      displayWidth:frame.displayWidth, displayHeight:frame.displayHeight,
      timestamp:frame.timestamp, colorSpace:space.toJSON()};
    input.ready = false;
    input.pending = null;
    const stats = this.referenceStats;
    stats.written++;
    if (this.reading.size >= MAX_PENDING_REFERENCES) { stats.missed++; frame.close(); return; }
    this.reading.add(slot);
    const version = this.generation, start = performance.now();
    input.pending = this.readReference(input, frame).then(done => {
      if (done) stats.ready++;
      if (!done || performance.now()-start > stats.deadlineMs) stats.missed++;
    }).catch(error => {
      if (version === this.generation) this.readError = error;
    }).finally(() => {
      frame.close();
      if (version === this.generation) this.reading.delete(slot);
    });
    return input.pending;
  }
  async readReference(input, frame) {
    this.reader ??= new ReadableHdrFrames(this.width, this.height);
    const description = input.description;
    const decoded = await this.reader.read(frame);
    if (!decoded) return;
    try {
      if (input.description !== description) return;
      const area = this.width * this.height;
      const layout = [{offset:0,stride:this.width*2},{offset:area*2,stride:this.width},{offset:area*5/2,stride:this.width}];
      input.bytes ??= new Uint8Array(this.byteSize);
      await decoded.copyTo(input.bytes, {layout});
      if (input.description !== description) return;
      this.upload(input);
      input.anchor = new VideoFrame(input.bytes, description);
      input.ready = true;
      return true;
    } finally { decoded.close(); }
  }
  upload(input) {
    input.buffer ??= this.device.createBuffer({size:this.byteSize, usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
    this.device.queue.writeBuffer(input.buffer, 0, input.bytes);
  }
  releaseInput(input) { input.buffer?.destroy(); }
  releaseTarget(target) { for (const buffer of Object.values(target)) buffer.destroy(); }
  pair(request) {
    const a = this.inputs[request.previous], b = this.inputs[request.current];
    return a?.pending && b?.pending && a.description.colorSpace.fullRange === b.description.colorSpace.fullRange ? [a, b] : null;
  }
  target(slot) {
    const device = this.device, size = this.byteSize;
    return this.targets[slot] ??= {
      out:device.createBuffer({size, usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),
      read:device.createBuffer({size, usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),
      phase:device.createBuffer({size:4, usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),
    };
  }
  async references([a, b], version) {
    const first = a.description, second = b.description;
    await Promise.all([a.pending, b.pending]);
    return this.generation === version && a.description === first && b.description === second && a.ready && b.ready;
  }
  async readBack(cmd, target, version, description, slot) {
    cmd.copyBufferToBuffer(target.out, 0, target.read, 0, this.byteSize);
    this.device.queue.submit([cmd.finish()]);
    await target.read.mapAsync(GPUMapMode.READ);
    if (version !== this.generation) return false;
    try { return this.store(slot, target.read.getMappedRange(), description); }
    finally { target.read.unmap(); }
  }
  store(slot, data, description) {
    const frame = new VideoFrame(data, description);
    this.outputs[slot]?.close();
    this.outputs[slot] = frame;
    return true;
  }
  reset() {
    this.generation++;
    this.midTimes.length = 0;
    this.reader?.close(); this.reader = null;
    this.reading.clear(); this.readError = null;
    for (const input of this.inputs) if (input) {
      input.description = null; input.anchor?.close(); this.releaseInput(input);
    }
    for (const output of this.outputs) output?.close();
    for (const target of this.targets) if (target) this.releaseTarget(target);
    this.inputs = []; this.outputs = []; this.targets = [];
  }
}
