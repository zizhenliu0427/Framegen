export const VP9_HDR = 'vp09.02.41.10';
export const AV1_HDR = 'av01.0.09M.10';
const config = (width, height, codec = VP9_HDR) => ({
  codec, width, height, framerate:30, bitrate:Math.max(2000000, width * height * 24),
  latencyMode:'realtime',
});

// A 10-bit hardware AV1 encoder (NVENC on RTX 40/50, Arc, RDNA 3) reads the decoder's GPU frame directly and
// is about six times faster than software VP9, and dav1d hands back I420P10 that copyTo can read.
const hardwareAv1 = new Map();
export function supportsHardwareAv1Hdr(width, height) {
  if (typeof VideoEncoder !== 'function' || typeof VideoDecoder !== 'function') return Promise.resolve(false);
  const key = `${width}x${height}`;
  if (!hardwareAv1.has(key)) hardwareAv1.set(key, Promise.all([
    VideoEncoder.isConfigSupported({...config(width, height, AV1_HDR), framerate:60, hardwareAcceleration:'prefer-hardware'}),
    VideoDecoder.isConfigSupported({codec:AV1_HDR, hardwareAcceleration:'prefer-software'}),
  ]).then(([encoder, decoder]) => !!(encoder.supported && decoder.supported), () => false));
  return hardwareAv1.get(key);
}

export async function supportsNativeHdrFrames() {
  if (typeof VideoEncoder !== 'function' || typeof MediaStreamTrackGenerator !== 'function' ||
      typeof DecompressionStream !== 'function') return false;
  try { return (await VideoEncoder.isConfigSupported(config(1280, 720))).supported; }
  catch { return false; }
}

export class HdrFrameEncoder {
  constructor(width, height, {keyframesOnly = true, codec = VP9_HDR, hardwareAcceleration} = {}) {
    this.width = width;
    this.height = height;
    this.keyframesOnly = keyframesOnly;
    this.codec = codec;
    this.hardwareAcceleration = hardwareAcceleration;
    this.pending = new Map();
    this.timestamp = 0;
  }
  async encode(frame) {
    const {chunk} = await this.encodeChunk(frame);
    if (chunk.byteLength > 1050000) throw Error('Oversized native HDR keyframe');
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    return bytes.toBase64();
  }
  encodeChunk(frame) {
    if (!this.encoder) {
      const encoder = new VideoEncoder({
        output:(chunk, meta) => {
          const request = this.pending.get(chunk.timestamp);
          if (!request) return;
          this.pending.delete(chunk.timestamp);
          if (meta.decoderConfig) this.decoderConfig = meta.decoderConfig;
          const color = this.decoderConfig?.colorSpace;
          if ((request.keyFrame && chunk.type !== 'key') || color?.transfer !== request.transfer ||
              color?.primaries !== 'bt2020' || color?.matrix !== 'bt2020-ncl' ||
              color?.fullRange !== request.fullRange) {
            request.reject(Error('Unable to preserve the HDR reference format'));
            return;
          }
          request.resolve({chunk, config:this.decoderConfig});
        },
        error:error => { if (this.encoder === encoder) this.close(error); },
      });
      this.encoder = encoder;
      const settings = config(this.width, this.height, this.codec);
      if (!this.keyframesOnly) settings.framerate = 60;
      if (this.hardwareAcceleration) settings.hardwareAcceleration = this.hardwareAcceleration;
      encoder.configure(settings);
    }
    const keyFrame = this.keyframesOnly || !this.timestamp || this.transfer !== frame.colorSpace.transfer ||
      this.fullRange !== frame.colorSpace.fullRange;
    this.transfer = frame.colorSpace.transfer;
    this.fullRange = frame.colorSpace.fullRange;
    this.timestamp += this.keyframesOnly ? 1 : 16667;
    const timestamp = this.timestamp;
    const source = new VideoFrame(frame, {timestamp});
    return new Promise((resolve, reject) => {
      this.pending.set(timestamp, {resolve, reject, keyFrame, transfer:this.transfer, fullRange:this.fullRange});
      try {
        this.encoder.encode(source, {keyFrame});
        this.encoder.flush().then(() => {
          if (!this.pending.delete(timestamp)) return;
          if (this.keyframesOnly) reject(Error('HDR encoder dropped keyframe'));
          else resolve({chunk:null});
        }, error => { if (this.pending.delete(timestamp)) reject(error); });
      } catch (error) {
        this.pending.delete(timestamp);
        reject(error);
      } finally { source.close(); }
    });
  }
  close(error = Error('HDR encoder closed')) {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = this.decoderConfig = null;
    this.transfer = null;
  }
}

export async function readHdrPhase(data, width, height, colorSpace, displayWidth, displayHeight) {
  const compressed = new Blob([Uint8Array.fromBase64(data)]);
  const reader = compressed.stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const pixels = new Uint8Array(width * height * 3);
  let offset = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      if (value.length > pixels.length - offset) throw Error('Oversized native HDR phase');
      pixels.set(value, offset);
      offset += value.length;
    }
  } finally {
    if (offset !== pixels.length) await reader.cancel();
    reader.releaseLock();
  }
  if (offset !== pixels.length) throw Error('Incomplete native HDR phase');
  return new VideoFrame(pixels, {format:'I420P10', codedWidth:width, codedHeight:height,
    timestamp:0, colorSpace, displayWidth, displayHeight, transfer:[pixels.buffer]});
}
