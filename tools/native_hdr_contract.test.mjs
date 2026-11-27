import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { HDR_SIGNAL_TO_NITS } from '../extension/src/native-hdr.js';
import { HdrFrameEncoder } from '../extension/src/videotoolbox-hdr.js';
import { Profiles } from '../extension/src/profiles.js';
const content = await readFile(new URL('../extension/src/native-hdr.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));

test('PQ and HLG signal-to-nits helpers match BT.2100 / BT.2408 reference points', () => {
  const { pq, hlg } = HDR_SIGNAL_TO_NITS;
  assert.equal(pq(0), 0);
  assert.ok(Math.abs(pq(1) - 10000) < 1e-6);
  assert.ok(Math.abs(pq(0.5081) - 100) < 1, `PQ 0.5081 should be ~100 nits, got ${pq(0.5081)}`);
  assert.ok(Math.abs(pq(0.5806) - 203) < 2, `PQ 0.5806 should be ~203 nits, got ${pq(0.5806)}`);
  assert.equal(hlg(0), 0);
  assert.ok(Math.abs(hlg(0.75) - 203) < 1, `HLG 75% should be ~203 nits, got ${hlg(0.75)}`);
  assert.ok(Math.abs(hlg(1) - 1000) < 1, `HLG 100% should be ~1000 nits, got ${hlg(1)}`);
  for (const f of [pq, hlg]) {
    let previous = -1;
    for (let i = 0; i <= 100; i++) {
      const nits = f(i / 100);
      assert.ok(nits >= previous, 'signal-to-nits must be monotonic');
      previous = nits;
    }
  }
});

test('calibration ramps ship with the extension and are web accessible', async () => {
  for (const name of ['pq_ramp.mp4', 'hlg_ramp.mp4']) {
    const info = await stat(new URL(`../extension/assets/${name}`, import.meta.url));
    assert.ok(info.size > 0 && info.size < 64 * 1024, `${name} should be a small clip`);
    assert.match(content, new RegExp(`assets/${name.replace('.', '\\.')}`));
  }
  const exposed = manifest.web_accessible_resources.flatMap(entry => entry.resources);
  assert.ok(exposed.includes('assets/*'), 'ramps are fetched via chrome.runtime.getURL');
});

test('native HDR defaults to the original video and the experimental modes are labelled', () => {
  assert.equal(Profiles.DEFAULT_SETTINGS.nativeHdr, 'original');
  for (const mode of ['fix', 'real']) assert.equal(Profiles.sanitizeSettings({ nativeHdr: mode }).nativeHdr, mode);
});

test('concurrent HDR references keep their timestamps across drops and resets', async t => {
  const encoders = [];
  class Encoder {
    constructor({output}) { this.output = output; this.frames = []; encoders.push(this); }
    configure() { this.state = 'configured'; }
    encode(frame, {keyFrame}) { this.frames.push({timestamp:frame.timestamp, keyFrame}); }
    flush() { return new Promise(resolve => { this.frames.at(-1).finish = resolve; }); }
    close() { this.state = 'closed'; }
  }
  class Frame {
    constructor(source, {timestamp}) { this.colorSpace = source.colorSpace; this.timestamp = timestamp; }
    close() {}
  }
  for (const [key, value] of Object.entries({VideoEncoder:Encoder, VideoFrame:Frame})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const colorSpace = {primaries:'bt2020', matrix:'bt2020-ncl', transfer:'pq', fullRange:false};
  const source = {colorSpace};
  const encoder = new HdrFrameEncoder(1280, 720, {keyframesOnly:false});
  const first = encoder.encodeChunk(source), dropped = encoder.encodeChunk(source);
  const old = encoders[0], [key, delta] = old.frames;
  assert.equal(key.keyFrame, true);
  assert.equal(delta.keyFrame, false);
  delta.finish();
  assert.equal((await dropped).chunk, null);
  const rejected = assert.rejects(first, /closed/);
  encoder.close();
  const restarted = encoder.encodeChunk(source);
  const fresh = encoders[1], [next] = fresh.frames;
  assert.ok(next.keyFrame && next.timestamp > delta.timestamp);
  old.output({type:'key', timestamp:key.timestamp}, {decoderConfig:{colorSpace}});
  key.finish();
  await rejected;
  fresh.output({type:'key', timestamp:next.timestamp}, {decoderConfig:{colorSpace}});
  next.finish();
  assert.equal((await restarted).chunk.timestamp, next.timestamp);
  encoder.close();
});

test('FlyHigh HDR references use a hardware AV1 encoder when there is one and fall back to VP9', async t => {
  const { ReadableHdrFrames } = await import('../extension/src/hdr-stream.js');
  const { AV1_HDR, VP9_HDR } = await import('../extension/src/videotoolbox-hdr.js');
  const colorSpace = {primaries:'bt2020', matrix:'bt2020-ncl', transfer:'pq', fullRange:false};
  const configured = [];
  let hardwareAv1 = true, av1Fails = false;
  class Encoder {
    static isConfigSupported(c) { return Promise.resolve({supported:c.codec !== AV1_HDR || (hardwareAv1 && c.hardwareAcceleration === 'prefer-hardware')}); }
    constructor({output, error}) { Object.assign(this, {output, error}); }
    configure(c) { this.codec = c.codec; this.state = 'configured'; configured.push(c); }
    encode(frame) {
      queueMicrotask(() => av1Fails && this.codec === AV1_HDR ? this.error(Error('NVENC session limit'))
        : this.output({type:'key', timestamp:frame.timestamp}, {decoderConfig:{codec:this.codec, colorSpace}}));
    }
    flush() { return Promise.resolve(); }
    close() { this.state = 'closed'; }
  }
  class Decoder { static isConfigSupported() { return Promise.resolve({supported:true}); } }
  class Frame { constructor(source, {timestamp}) { this.colorSpace = source.colorSpace; this.timestamp = timestamp; } close() {} }
  for (const [key, value] of Object.entries({VideoEncoder:Encoder, VideoDecoder:Decoder, VideoFrame:Frame})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const source = {colorSpace};
  const av1 = new ReadableHdrFrames(1920, 1080);
  assert.equal((await av1.encodeChunk(source)).config.codec, AV1_HDR);
  assert.equal(configured.at(-1).hardwareAcceleration, 'prefer-hardware');
  av1.close();

  av1Fails = true;
  const failing = new ReadableHdrFrames(1920, 1080);
  const both = await Promise.all([failing.encodeChunk(source), failing.encodeChunk(source)]);
  assert.deepEqual(both.map(r => r.config.codec), [VP9_HDR, VP9_HDR], 'a failed AV1 encoder hands over to VP9 once');
  assert.equal(configured.filter(c => c.codec === VP9_HDR).length, 1);
  assert.equal(configured.at(-1).hardwareAcceleration, undefined, 'VP9 keeps the browser default');
  failing.close();

  hardwareAv1 = false;
  const software = new ReadableHdrFrames(1280, 720);
  assert.equal((await software.encodeChunk(source)).config.codec, VP9_HDR, 'no hardware AV1 (Apple silicon) keeps VP9');
  software.close();
});

test('Flow HDR makes the SDR decisions and applies them to the 10-bit planes', async () => {
  const { flowShader, flowHdrShader } = await import('../extension/src/flow-shader.js');
  const { isEngineHdrMethod } = await import('../extension/src/native-methods.js');
  const body = (code, start) => code.slice(code.indexOf(start), code.indexOf('\n}\n', code.indexOf(start)));
  const count = (text, call) => text.split(call).length - 1;
  const sdr = body(flowShader, 'fn interpolate('), hdr = body(flowHdrShader, 'fn synthesize(');
  for (const call of ['trajectoryError(', 'lookupProjection(', 'projectedAt(', 'foregroundConfidence(', 'cleanFlow[', 'mix(rgb'])
    assert.equal(count(hdr, call), count(sdr, call), call);
  assert.equal(count(hdr, 'trajectoryPlanes('), count(sdr, 'trajectoryColor('));
  assert.doesNotMatch(flowShader, /planes\(|interpolateHdr|packHdr/);
  assert.match(flowHdrShader, /fn interpolateHdr\(/);
  assert.match(flowHdrShader, /fn packHdr\(/);
  assert.deepEqual(['flyhigh', 'flow', 'flowLegacy', 'flowWebGL', 'videoToolbox'].map(isEngineHdrMethod), [true, true, false, false, false]);
});

test('Flow HDR serves the estimated pair and shares one snapshot per pair', async t => {
  const { FlowHdrStream } = await import('../extension/src/flow-hdr.js');
  for (const [key, value] of Object.entries({GPUBufferUsage:{STORAGE:1, COPY_DST:2}, GPUTextureUsage:{TEXTURE_BINDING:1, COPY_DST:2}})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const copies = [];
  const stream = Object.create(FlowHdrStream.prototype);
  Object.assign(stream, {snapshots:[], pushes:1, generation:0, flow:{previous:0, latest:1}, device:{
    createBuffer:({size}) => ({size}),
    createTexture:({size, format}) => ({width:size[0], height:size[1], format, createView:() => ({})}),
    createCommandEncoder:() => ({copyTextureToTexture:() => copies.push('field'), copyBufferToBuffer:() => copies.push('buffer'), finish:() => ({})}),
    queue:{submit() {}},
  }});
  const input = {pending:Promise.resolve(), description:{colorSpace:{fullRange:false}}};
  stream.inputs = [input, input, input];
  assert.equal(await stream.midpoint({previous:1, current:2, t:0.5}, 0), false, 'a pair the flow has not estimated');
  const state = {fieldTexture:{width:8, height:4, format:'rgba16float'}, cleanFlow:{size:64}, exposure:{size:16}};
  const first = stream.snapshot(state), again = stream.snapshot(state);
  assert.equal(first, again);
  assert.equal(first.users, 2);
  assert.equal(copies.length, 3, 'one copy of the field, the vectors and the exposure');
  stream.pushes = 2;
  const busy = stream.snapshot(state);
  assert.notEqual(busy, first, 'a snapshot in use is never overwritten');
  first.users = 0;
  stream.pushes = 3;
  assert.equal(stream.snapshot(state), first, 'a released snapshot is reused');
  assert.equal(first.key, 3);
  assert.equal(stream.snapshots.length, 2);
});
