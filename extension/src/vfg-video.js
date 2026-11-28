export const vfgCodec = 'avc1.42002a';
const vfgQuantizer = {start:24, min:16, max:36, low:100000, high:150000};

export class VfgVideoTransport {
  constructor(width, height, {codec = vfgCodec, hardwareAcceleration} = {}) {
    this.width = width;
    this.height = height;
    this.codec = codec;
    this.hardwareAcceleration = hardwareAcceleration;
    this.serial = 0;
    this.qp = vfgQuantizer.start;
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
            const step = chunk.byteLength > vfgQuantizer.high ? 1 : chunk.byteLength < vfgQuantizer.low ? -1 : 0;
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
      const config = {codec:vfgCodec, width:this.width, height:this.height, framerate:60, latencyMode:'realtime', avc:{format:'annexb'}};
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
  async decode(packets) {
    if (!this.decoder) {
      this.decoder = new VideoDecoder({
        output:frame => {
          const batch = this.decoding.get(frame.timestamp);
          if (batch) batch.set(frame.timestamp, frame);
          else frame.close();
        },
        error:() => {},
      });
      this.decoder.configure({codec:this.codec, optimizeForLatency:true,
        ...(this.hardwareAcceleration ? {hardwareAcceleration:this.hardwareAcceleration} : {})});
    }
    const received = new Map(), stamps = [];
    let key = true;
    try {
      for (const packet of packets) {
        if (!packet) { stamps.push(null); continue; }
        const timestamp = ++this.serial;
        stamps.push(timestamp);
        this.decoding.set(timestamp, received);
        this.decoder.decode(new EncodedVideoChunk({type:key ? 'key' : 'delta', timestamp, data:Uint8Array.fromBase64(packet)}));
        key = false;
      }
      if (!key) await this.decoder.flush();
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
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.encoder = this.decoder = this.configured = null;
  }
}
