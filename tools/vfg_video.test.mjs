import assert from 'node:assert/strict';
import test from 'node:test';
import { VfgVideoTransport, avcCodec, vfgCodec } from '../extension/src/vfg-video.js';

function install(t, {hold = () => false, drop = () => false} = {}) {
  const decoders = [], encoders = [];
  class Frame {
    constructor(timestamp) { this.timestamp = timestamp; }
    close() { this.closed = true; }
  }
  class Decoder {
    constructor({output}) { this.output = output; this.chunks = []; this.frames = []; this.held = []; this.flushes = 0; decoders.push(this); }
    configure(config) { this.config = config; }
    decode(chunk) {
      this.chunks.push(chunk);
      const frame = new Frame(chunk.timestamp);
      this.frames.push(frame);
      if (drop(chunk)) this.dropped = frame;
      else if (hold(chunk)) this.held.push(frame);
      else queueMicrotask(() => this.output(frame));
    }
    async flush() { this.flushes++; for (const frame of this.held.splice(0)) this.output(frame); }
    close() { this.state = 'closed'; }
  }
  class Encoder {
    static isConfigSupported() { return Promise.resolve({supported:true}); }
    constructor({output}) { this.output = output; encoders.push(this); }
    configure(config) { this.config = config; }
    encode(frame, options) {
      this.options = options;
      queueMicrotask(() => this.output({type:'key', timestamp:frame.timestamp, byteLength:2, copyTo: bytes => bytes.set([1, 2])}, {}));
    }
    flush() { return Promise.resolve(); }
    close() { this.state = 'closed'; }
  }
  const globals = {VideoDecoder:Decoder, VideoEncoder:Encoder,
    VideoFrame:class { constructor(source, {timestamp}) { this.timestamp = timestamp; } close() {} },
    EncodedVideoChunk:class { constructor(init) { Object.assign(this, init); } },
    createImageBitmap:async frame => ({bitmap:frame.timestamp, close() { this.closed = true; }})};
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, writable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const base64 = {fromBase64:value => Uint8Array.from(Buffer.from(value, 'base64')), toBase64() { return Buffer.from(this).toString('base64'); }};
  for (const [target, key] of [[Uint8Array, 'fromBase64'], [Uint8Array.prototype, 'toBase64']]) {
    if (target[key]) continue;
    target[key] = base64[key];
    t.after(() => { delete target[key]; });
  }
  return {decoders, encoders};
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('VFG H.264 level follows the stream size', () => {
  assert.equal(avcCodec(1920, 1080), vfgCodec);
  assert.equal(avcCodec(2560, 1440), 'avc1.420032');
  assert.equal(avcCodec(3840, 2160), 'avc1.420033');
});

test('VFG encoder asks for 30 fps above 1080p so Windows keeps the hardware encoder', async t => {
  const {encoders} = install(t);
  for (const [width, height, framerate] of [[1920, 1080, 60], [3840, 2160, 30]]) {
    const video = new VfgVideoTransport(width, height);
    assert.equal(await video.encode({}), 'AQI=');
    const {config, options} = encoders.at(-1);
    assert.deepEqual([config.codec, config.framerate, config.bitrateMode], [avcCodec(width, height), framerate, 'quantizer']);
    assert.equal(options.avc.quantizer, 24);
    video.close();
  }
});

test('VFG decode returns phases in order without flushing a decoder that keeps up', async t => {
  const {decoders} = install(t);
  const video = new VfgVideoTransport(1920, 1080);
  const images = await video.decode(['AA==', null, 'AQ==']);
  const [decoder] = decoders;
  assert.equal(images[1], null);
  assert.deepEqual(images.filter(Boolean).map(image => image.timestamp), decoder.chunks.map(chunk => chunk.timestamp));
  assert.deepEqual(decoder.chunks.map(chunk => chunk.type), ['key', 'delta']);
  assert.equal(decoder.flushes, 0);
  assert.equal(video.decoding.size, 0);
});

test('VFG decode copies 8x phases out of the decoder pool', async t => {
  const {decoders} = install(t);
  const video = new VfgVideoTransport(1920, 1080);
  await video.decode(['AA==', 'AQ==', 'Ag==']);
  const sources = decoders[0].frames;
  const copied = await video.decode(Array(7).fill('AA=='), {copy:true});
  await settle();
  assert.deepEqual(copied.map(image => image.bitmap), sources.slice(3).map(frame => frame.timestamp));
  assert.ok(sources.slice(3).every(frame => frame.closed));
  assert.ok(sources.slice(0, 3).every(frame => !frame.closed));
  assert.equal(decoders[0].flushes, 0);
});

test('VFG decode flushes only a late batch until three in a row are late', async t => {
  let holding = true;
  const {decoders} = install(t, {hold: () => holding});
  const video = new VfgVideoTransport(1920, 1080);
  assert.equal((await video.decode(['AA==', 'AQ=='])).length, 2);
  assert.deepEqual([decoders[0].flushes, video.lateBatches], [1, 1]);
  holding = false;
  await video.decode(['AA==', 'AQ==']);
  assert.deepEqual([decoders[0].flushes, video.lateBatches], [1, 0]);
  holding = true;
  for (let batch = 0; batch < 3; batch++) await video.decode(['AA==', 'AQ==']);
  assert.deepEqual([decoders[0].flushes, video.lateBatches], [4, 3]);
  holding = false;
  await video.decode(['AA==', 'AQ==']);
  assert.equal(decoders[0].flushes, 5);
});

test('VFG decode rotates AV1 HDR pairs over decoders without flushing', async t => {
  const {decoders} = install(t);
  const video = new VfgVideoTransport(1920, 1080, {codec:'av01.0.08M.10.0.110.09.16.09.0', decoders:3});
  for (let pair = 0; pair < 4; pair++) await video.decode(['AA==', 'AQ==', 'Ag==']);
  assert.equal(decoders.length, 3);
  assert.deepEqual(decoders.map(decoder => decoder.chunks.map(chunk => chunk.type).join()),
    ['key,delta,delta,key,delta,delta', 'key,delta,delta', 'key,delta,delta']);
  assert.ok(decoders.every(decoder => decoder.flushes === 0 && decoder.config.codec === 'av01.0.08M.10.0.110.09.16.09.0'));
  video.close();
  assert.ok(decoders.every(decoder => decoder.state === 'closed'));
});

test('VFG decode rejects a missing phase and closes what it received', async t => {
  const {decoders} = install(t, {drop: chunk => chunk.type === 'delta'});
  const video = new VfgVideoTransport(1920, 1080);
  await assert.rejects(video.decode(['AA==', 'AQ==']), /Missing VFG phase/);
  assert.deepEqual(decoders[0].frames.map(frame => frame.closed), [true, undefined]);
  decoders[0].output(decoders[0].dropped);
  assert.equal(decoders[0].dropped.closed, true);
});
