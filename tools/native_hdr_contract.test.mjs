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
  assert.deepEqual(['flyhigh', 'flow', 'flowLegacy', 'flowWebGL', 'videoToolbox'].map(isEngineHdrMethod), [true, true, false, true, false]);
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

test('WebGL Flow HDR applies the SDR trajectory weights to the 10-bit planes', async () => {
  const shaders = await import('../extension/src/legacy-flow-webgl-shaders.js');
  const warp = code => code.slice(code.indexOf('vec4 warpedColor('), code.indexOf('vec4 stationaryColor('));
  const sdrVia = 'vec3 viaA = mix(colorA, matchedB, phase), viaB = mix(matchedA, colorB, phase);';
  const hdrVia = 'vec3 viaA = mix(planes(a, false), planes(endA, true), phase), viaB = mix(planes(endB, false), planes(b, true), phase);';
  for (const guided of [false, true]) {
    const sdr = shaders.interpolate(false, guided);
    assert.ok(sdr.includes(sdrVia));
    assert.doesNotMatch(sdr + shaders.interpolate4x(false, guided), /planes\(|lowPlane/);
    for (const chroma of [false, true]) {
      const hdr = shaders.interpolateHdr(guided, chroma);
      assert.equal(warp(hdr), warp(sdr).replace(sdrVia, hdrVia), 'the same vectors, costs and weights');
      assert.match(hdr, /return mix\(planes\(pos, false\), planes\(pos, true\), phase\);/);
      assert.equal(hdr.includes('highPlane'), chroma);
      assert.equal(hdr.includes('lastV'), chroma);
    }
  }
});

test('WebGL Flow HDR serves the estimated pair and shares one snapshot per pair', async () => {
  const { WebGLHdrStream } = await import('../extension/src/webgl-hdr.js');
  const calls = [];
  let id = 0;
  const gl = new Proxy({}, {get:(_, key) => {
    if (/^[A-Z][A-Z0-9_]*$/.test(key)) return key;
    if (key === 'checkFramebufferStatus') return () => 'FRAMEBUFFER_COMPLETE';
    if (key.startsWith('create')) return () => ({id:++id});
    return (...args) => { calls.push([key, ...args]); };
  }});
  const count = name => calls.filter(([call]) => call === name).length;
  const formats = () => calls.filter(([call]) => call === 'texStorage2D').map(([, , , format]) => format);
  const guided = {size:[8, 4], framebuffer:{id:'guided'}}, clean = {size:[2, 1], framebuffer:{id:'clean'}};
  const open = field => Object.assign(Object.create(WebGLHdrStream.prototype), {gl, textures:[], framebuffers:[], snapshots:[],
    pushes:1, generation:0, reading:new Set(), flow:{previous:0, latest:1, flow:{guided:field === guided ? guided : undefined}}});
  const stream = open(guided);
  const input = {pending:Promise.resolve(), description:{colorSpace:{fullRange:false}}};
  stream.inputs = [input, input, input];
  assert.equal(await stream.midpoint({previous:1, current:2, t:0.5}, 0), false, 'a pair the flow has not estimated');
  const first = stream.snapshot(guided), again = stream.snapshot(guided);
  assert.equal(first, again);
  assert.equal(first.users, 2);
  assert.equal(count('blitFramebuffer'), 1, 'one copy of the field per pair');
  assert.deepEqual(formats(), ['RGBA16F']);
  assert.ok(calls.some(([call, , key, value]) => call === 'texParameteri' && key === 'TEXTURE_MAG_FILTER' && value === 'LINEAR'));
  stream.pushes = 2;
  assert.notEqual(stream.snapshot(guided), first, 'a snapshot in use is never overwritten');
  first.users = 0;
  stream.pushes = 3;
  assert.equal(stream.snapshot(guided), first, 'a released snapshot is reused');
  assert.equal(first.key, 3);
  assert.equal(stream.snapshots.length, 2);
  assert.equal(count('blitFramebuffer'), 3);
  calls.length = 0;
  open(clean).snapshot(clean);
  assert.deepEqual(formats(), ['RGBA32UI'], 'the integer field keeps its bits');
  assert.ok(!calls.some(([call, , , value]) => call === 'texParameteri' && value === 'LINEAR'));
});

test('HDR references count as missed when skipped, unfinished or later than the pacer delay', async t => {
  const { HdrStream, HDR_DELAY_MS } = await import('../extension/src/hdr-stream.js');
  const colorSpace = {primaries:'bt2020', matrix:'bt2020-ncl', transfer:'pq', fullRange:false, toJSON() { return this; }};
  class Frame { constructor() { Object.assign(this, {colorSpace, displayWidth:8, displayHeight:4, timestamp:0}); } close() {} }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'VideoFrame');
  Object.defineProperty(globalThis, 'VideoFrame', {configurable:true, value:Frame});
  t.after(() => original ? Object.defineProperty(globalThis, 'VideoFrame', original) : delete globalThis.VideoFrame);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const stream = new HdrStream(null, {write() {}}, {width:8, height:4, hdrTransfer:'pq'});
  const finish = [];
  stream.readReference = () => new Promise(resolve => finish.push(resolve));
  const pending = [0, 1, 2].map(slot => stream.write(slot, {}));
  assert.equal(stream.write(3, {}), undefined, 'a fourth reference in flight is skipped');
  assert.deepEqual(stream.referenceStats, {written:4, ready:0, missed:1, deadlineMs:HDR_DELAY_MS});
  finish[0](true);
  await pending[0];
  clock = HDR_DELAY_MS + 1;
  finish[1](true);
  finish[2](undefined);
  await Promise.all(pending);
  assert.deepEqual(stream.referenceStats, {written:4, ready:2, missed:3, deadlineMs:HDR_DELAY_MS});
  stream.referenceStats.deadlineMs = 150;
  stream.write(0, {});
  finish[3](true);
  await stream.inputs[0].pending;
  assert.equal(stream.referenceStats.missed, 3, 'a longer pacer delay still has room for the reference');
});

test('HDR playback hands back to the original when the 10-bit references keep missing', async () => {
  globalThis.chrome ??= {runtime:{getURL:path => path}};
  const { Player } = await import('../extension/src/player.js');
  const { HDR_DELAY_MS } = await import('../extension/src/hdr-stream.js');
  let delay = HDR_DELAY_MS, gaveUp = 0;
  const player = Object.assign(Object.create(Player.prototype), {running:true, epoch:1, pacer:{delayMs:() => delay}});
  player.showSlowHdr = () => gaveUp++;
  const open = () => { player.stream = {referenceStats:{written:0, ready:0, missed:0}}; player.resetSlots(); };
  const play = async (from, seconds, miss, fps = 30) => {
    const references = player.stream.referenceStats;
    for (let i = 0; i < seconds * fps; i++) {
      references.written++;
      if (miss(i)) references.missed++;
      else references.ready++;
      player.checkHdrReferences(from + i * 1000 / fps);
    }
    await new Promise(queueMicrotask);
  };
  open();
  delay = 140;
  await play(0, 5, () => true);
  assert.equal(player.stream.referenceStats.deadlineMs, 140, 'lateness is judged against the live pacer delay');
  await play(5000, 8, () => false);
  await play(13000, 4, i => i % 10 === 0);
  await play(17000, 6, i => i % 2 === 0);
  assert.equal(gaveUp, 0, 'a slow start, healthy playback and an overloaded rate that drops half keep the stream');
  await play(23000, 20, () => true, 5);
  assert.equal(gaveUp, 0, 'too few frames to judge (paused or stalled)');
  open();
  await play(40000, 0.1, () => false);
  await play(40100, 4.2, i => i % 20 !== 0);
  assert.equal(gaveUp, 1, 'two windows that miss nearly every reference show the original');
  open();
  await play(50000, 0.1, () => false);
  const references = player.stream.referenceStats;
  for (let i = 1; i <= 140; i++) {
    references.written++; references.missed++;
    player.checkHdrReferences(50100 + i * 33);
  }
  player.epoch++;
  await new Promise(queueMicrotask);
  assert.equal(gaveUp, 1, 'a stream restarted in the meantime is left alone');
});
