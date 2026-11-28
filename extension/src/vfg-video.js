export const vfgCodec = 'avc1.42002a';
const vfgQuantizer = {start:24, min:16, max:36, low:100000, high:150000};

export function avcCodec(width, height) {
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return macroblocks <= 8704 ? vfgCodec : macroblocks <= 22080 ? 'avc1.420032' : 'avc1.420033';
}

export class VfgVideoTransport {
  constructor(width, height, {codec = avcCodec(width, height), hardwareAcceleration, decoders = 1} = {}) {
    this.width = width;
    this.height = height;
    this.codec = codec;
    this.hardwareAcceleration = hardwareAcceleration;
    this.decoders = Array(decoders).fill(null);
    this.nextDecoder = 0;
    this.serial = 0;
    this.qp = vfgQuantizer.start;
    this.budget = Math.max(1, width * height / (1920 * 1080));
    this.encoding = new Map();
    this.decoding = new Map();
  }
  encode(canvas) {
    if (!this.encoder) {
      this.encoder = new VideoEncoder({
        output:(chunk, metadata) => {
          const fullRange = metadata?.decoderConfig?.colorSpace?.fullRange;
          if (typeof fullRange === 'boolean') this.fullRange = fullRange;
          if (this.quantizer) {
            const bytes = chunk.byteLength / this.budget;
            const step = bytes > vfgQuantizer.high ? 1 : bytes < vfgQuantizer.low ? -1 : 0;
            this.qp = Math.min(vfgQuantizer.max, Math.max(vfgQuantizer.min, this.qp + step));
          }
          const pending = this.encoding.get(chunk.timestamp);
          if (!pending) return;
          this.encoding.delete(chunk.timestamp);
          if (chunk.type !== 'key') { pending.reject(Error('Expected independent VFG input')); return; }
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          pending.resolve(bytes.toBase64());
        },
        error:error => this.close(error),
      });
      const encoder = this.encoder;
      // Windows reports its hardware H.264 encoder at 30 fps above 1080p, and asking for more falls back to
      // OpenH264, about fifteen times slower at 4K.
      const framerate = this.width * this.height > 1920 * 1080 ? 30 : 60;
      const config = {codec:avcCodec(this.width, this.height), width:this.width, height:this.height, framerate, latencyMode:'realtime', avc:{format:'annexb'}};
      const quantizer = {...config, bitrateMode:'quantizer'};
      this.configured = VideoEncoder.isConfigSupported(quantizer).then(({supported}) => {
        if (encoder !== this.encoder) throw new DOMException('VFG stream reset', 'AbortError');
        this.quantizer = supported;
        encoder.configure(supported ? quantizer : {...config, bitrate:this.width*this.height*28});
      });
    }
    const encoder = this.encoder, timestamp = ++this.serial * 16667;
    const frame = new VideoFrame(canvas, {timestamp});
    return new Promise((resolve, reject) => {
      this.encoding.set(timestamp,{resolve,reject});
      this.configured.then(() => {
        if (encoder !== this.encoder) throw new DOMException('VFG stream reset', 'AbortError');
        encoder.encode(frame,{keyFrame:true, ...(this.quantizer ? {avc:{quantizer:this.qp}} : {})});
        return encoder.flush();
      }).then(() => {
        if (this.encoding.delete(timestamp)) reject(Error('VFG input dropped'));
      }, error => { this.encoding.delete(timestamp); reject(error); })
        .finally(() => frame.close());
    });
  }
  decoder() {
    const index = this.nextDecoder;
    this.nextDecoder = (index + 1) % this.decoders.length;
    if (!this.decoders[index]) {
      this.decoders[index] = new VideoDecoder({
        output:frame => {
          const timestamp = frame.timestamp, batch = this.decoding.get(timestamp);
          if (!batch) { frame.close(); return; }
          const keep = image => {
            if (this.decoding.get(timestamp) !== batch) { image.close(); return; }
            batch.received.set(timestamp, image);
            if (batch.received.size === batch.expected) batch.complete();
          };
          if (!batch.copy) { keep(frame); return; }
          batch.copies.push(createImageBitmap(frame).then(keep, () => {}).finally(() => frame.close()));
        },
        error:() => {},
      });
      this.decoders[index].configure({codec:this.codec, optimizeForLatency:true,
        ...(this.hardwareAcceleration ? {hardwareAcceleration:this.hardwareAcceleration} : {})});
    }
    return this.decoders[index];
  }
  async decode(packets, {copy = false} = {}) {
    const decoder = this.decoder();
    const received = new Map(), stamps = [];
    const batch = {received, expected:packets.filter(Boolean).length, copy, copies:[]};
    const complete = new Promise(resolve => { batch.complete = () => resolve(true); });
    let key = true;
    try {
      for (const packet of packets) {
        if (!packet) { stamps.push(null); continue; }
        const timestamp = ++this.serial;
        stamps.push(timestamp);
        this.decoding.set(timestamp, batch);
        decoder.decode(new EncodedVideoChunk({type:key ? 'key' : 'delta', timestamp, data:Uint8Array.fromBase64(packet)}));
        key = false;
      }
      // A flush drains the hardware decoder and costs about as long as decoding the three 4K phases, and Edge
      // rebuilds the decoder and its picture pool after it. It is left for a batch that is late, and for every batch
      // once three in a row are (a decoder that holds frames back). One late batch is usually the decoder starting up.
      if (!key) {
        const late = this.lateBatches >= 3 ||
          !await Promise.race([complete, new Promise(resolve => setTimeout(resolve, 100, false))]);
        this.lateBatches = late ? Math.min(3, (this.lateBatches ?? 0) + 1) : 0;
        if (late) {
          await decoder.flush();
          await Promise.all(batch.copies);
        }
      }
      if (stamps.some(stamp => stamp !== null && !received.has(stamp))) throw Error('Missing VFG phase');
      return stamps.map(stamp => received.get(stamp) ?? null);
    } catch (error) {
      for (const frame of received.values()) frame.close();
      throw error;
    } finally {
      for (const stamp of stamps) this.decoding.delete(stamp);
    }
  }
  close(reason = new DOMException('VFG stream reset', 'AbortError')) {
    for (const pending of this.encoding.values()) pending.reject(reason);
    this.encoding.clear();
    this.decoding.clear();
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    for (const decoder of this.decoders) if (decoder && decoder.state !== 'closed') decoder.close();
    this.decoders.fill(null);
    this.encoder = this.configured = null;
  }
}
