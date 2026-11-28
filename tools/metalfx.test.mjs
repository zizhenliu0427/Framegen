import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { initSync } from '../extension/engine/flyhigh_web.js';
import { bridgeSize, nativeDisplayLimit, NativeAutoRate, NativeStream, openNativePlayer } from '../extension/src/metalfx-player.js';
import { Profiles } from '../extension/src/profiles.js';

globalThis.chrome = {runtime:{getURL: value => value}};
const { Player } = await import('../extension/src/player.js');
delete globalThis.chrome;

test('Windows native methods use the shared presenter and enforce provider rate limits', () => {
  const cfg = {fg:true, fgMethod:'winFSR', factor:4, limitToDisplay:false};
  const player = Object.create(Player.prototype);
  player.settings = {cfg};
  for (const method of ['winFSR', 'winDLSS', 'winVFG']) {
    cfg.fgMethod = method;
    assert.equal(Profiles.sanitizeSettings(cfg).fgMethod, method);
    assert.equal(player.requestedBackend, method);
    assert.equal(player.nativeFactor(), method === 'winFSR' ? 2 : 4);
  }
  cfg.fgMethod = 'winFSR';
  cfg.factor = 'auto';
  player.metalAutoFactor = 4;
  assert.equal(player.nativeFactor(), 2);
});

test('MetalFX caps only the native bridge dimensions and keeps the aspect ratio in both orientations', () => {
  assert.deepEqual(bridgeSize(3840, 2160, 1080), [1280, 720]);
  assert.deepEqual(bridgeSize(2160, 3840, 360), [360, 640]);
  assert.deepEqual(bridgeSize(3840, 2160, 480), [853, 480]);
  assert.deepEqual(bridgeSize(320, 240, 720), [320, 240]);
  for (const [method, backend] of [['metalFX', 'metalfx'], ['videoToolbox', 'videoToolbox']]) {
    const player = Object.create(Player.prototype);
    player.settings = {cfg:{fg:true, fgMethod:method, factor:4, limitToDisplay:false}};
    assert.equal(Profiles.sanitizeSettings(player.cfg).fgMethod, method);
    assert.equal(player.requestedBackend, backend);
    assert.equal(player.nativeFactor(), 4);
  }
});

test('Windows full-resolution bridge negotiates 1080p and adapts independently of the canvas', () => {
  assert.deepEqual(bridgeSize(2160,3840,1080,1080), [1080,1920]);
  const policy = new NativeAutoRate(1080);
  let now = 0, late = 0;
  function sample(misses) {
    now += 1600;
    late += misses;
    policy.update(now, 4, {sources:now/40, requests:now/40, late_fallbacks:late}, 0, 1080);
  }
  sample(0); sample(12);
  assert.equal(policy.qualityLimit, 720);
  assert.equal(policy.loadLimit, 4);
  for (let i=0; i<=policy.requiredWindows; i++) sample(0);
  assert.equal(policy.qualityLimit, 1080);
});

test('the GPU VFG bridge steps through 1440p on its way between 4K and 1080p', () => {
  assert.deepEqual(bridgeSize(3840,2160,2160,2160), [3840,2160]);
  assert.deepEqual(bridgeSize(3840,2160,1440,2160), [2560,1440]);
  const policy = new NativeAutoRate(2160);
  let now = 0, late = 0;
  function sample(misses) {
    now += 1600;
    late += misses;
    policy.update(now, 8, {sources:now/40, requests:now/40, late_fallbacks:late}, 0, 2160);
  }
  sample(0);
  const lowered = [];
  for (let i = 0; i < 3; i++) { sample(12); lowered.push(policy.qualityLimit); sample(0); }
  assert.deepEqual(lowered, [1440, 1080, 720]);
  assert.equal(policy.loadLimit, 4);
  const raised = [];
  for (let i = 0; i < 60 && policy.qualityLimit < 2160; i++) {
    const before = policy.qualityLimit;
    sample(0);
    if (policy.qualityLimit !== before) raised.push(policy.qualityLimit);
  }
  assert.deepEqual(raised, [1080, 1440, 2160]);
});

test('a native reply from before a seek cannot mark an output ready on the new timeline', async () => {
  const player = Object.create(Player.prototype);
  player.settings = {cfg:{factor:2}};
  let deliver;
  player.stream = { report: () => ({outputs:1}), midpoint: () => new Promise(resolve => { deliver = resolve; }) };
  const completed = [], skipped = [];
  player.pacer = { generated: (...args) => completed.push(args), skipped: id => skipped.push(id) };
  player.resetSlots();
  const request = {t:0.5, id:5, due_ms:100};
  const pending = player.generateNative(50, request);
  player.resetSlots();
  deliver(true);
  await pending;
  await player.generateNative(60, {...request, t:0.25, id:6});
  assert.deepEqual(completed, []);
  assert.deepEqual(skipped, [6]);
  assert.deepEqual(player.outputSlots, []);
});

test('resizing the native stream serializes access to the host and ignores the old reply', async () => {
  let complete, notified;
  const started = new Promise(resolve => { notified = resolve; });
  const requests = [];
  const host = {queue:Promise.resolve(), send(message) {
    requests.push(message);
    notified();
    return new Promise(resolve => { complete = resolve; });
  }};
  function makeStream(prefix) {
    const stream = Object.create(NativeStream.prototype);
    Object.assign(stream, {connection:host, inputs:[{id:prefix+'0'}, {id:prefix+'1'}], raw:false,
      width:160, height:90, generation:1, inFlight:0, encode:async input => input.id});
    return stream;
  }
  const old = makeStream('old');
  old.preparePair(0, 1, 1/30, 4);
  await started;
  const stale = old.inputs[1].mid.ready;
  old.free();
  const resized = makeStream('new');
  resized.preparePair(0, 1, 1/30);
  const next = resized.inputs[1].mid.ready;
  assert.equal(requests.length, 1);
  const second = new Promise(resolve => { notified = resolve; });
  complete({phases:[]});
  await second;
  assert.equal(await stale, false);
  assert.equal(requests[1].previous, 'new0');
  resized.free();
  complete({});
  assert.equal(await next, false);
});


test('native display matching uses realizable factors across 60 Hz and 120 Hz clocks', () => {
  assert.equal(nativeDisplayLimit(60, 30), 2);
  assert.equal(nativeDisplayLimit(90, 30), 2);
  assert.equal(nativeDisplayLimit(119.88, 30), 4);
  assert.equal(nativeDisplayLimit(59.94, 15), 4);
  assert.equal(nativeDisplayLimit(60, 60), 1);
  assert.equal(nativeDisplayLimit(240, 30), 8);
  assert.equal(nativeDisplayLimit(239.76, 30, 8), 8);
  assert.equal(nativeDisplayLimit(165, 30), 4);
});

function measureAuto(maxQuality) {
  const policy = new NativeAutoRate();
  const counters = {sources:0, requests:0, late_fallbacks:0};
  let now = 0, busy = 0;
  function sample({sources = 30, requests = 30, late = 0, skipped = 0, ms = 1600} = {}) {
    now += ms;
    counters.sources += sources;
    counters.requests += requests;
    counters.late_fallbacks += late;
    busy += skipped;
    return policy.update(now, 4, counters, busy, maxQuality);
  }
  sample({ms:0});
  return {policy, sample};
}

test('native Auto lowers working resolution before factor when deadlines or bridge capacity are exceeded', () => {
  const {policy, sample} = measureAuto(720);
  assert.equal(sample({late:9, ms:400}), 4);
  assert.equal(policy.qualityLimit, 720);
  assert.equal(sample({skipped:15, ms:1200}), 4);
  assert.equal(policy.qualityLimit, 480);
  sample();
  assert.equal(sample({late:9}), 4);
  assert.equal(policy.qualityLimit, 360);
  sample();
  assert.equal(sample({skipped:10}), 2);
  sample();
  assert.equal(sample({late:9}), 1);
});

test('native Auto recovers from bypass on new source frames and observes the quality ceiling', () => {
  const {policy, sample} = measureAuto(288);
  assert.equal(sample({late:10}), 2);
  sample();
  assert.equal(sample({late:10}), 1);
  for (let i = 0; i < 12; i++) assert.equal(sample({sources:0, requests:0}), 1);
  for (let i = 1; i < policy.requiredWindows; i++) assert.equal(sample({requests:0}), 1);
  assert.equal(sample({requests:0}), 2);
  sample();
  for (let i = 1; i < policy.requiredWindows; i++) assert.equal(sample(), 2);
  assert.equal(sample(), 4);
  assert.equal(policy.qualityLimit, 720);
});

test('native Auto ignores held frames, counter resets, and samples spanning a long pause', () => {
  const {policy, sample} = measureAuto(720);
  sample({requests:0, skipped:20});
  sample({late:30, ms:10000});
  sample({late:-30, skipped:20});
  sample();
  assert.equal(policy.qualityLimit, 720);
  assert.equal(policy.loadLimit, 4);
});

test('the player applies automatic display and FPS caps to the native scheduler while preserving fixed modes', () => {
  const player = Object.create(Player.prototype);
  const cfg = {factor:'auto', res:720, limitToDisplay:true, fpsLimit:null};
  player.settings = {cfg};
  player.backend = {kind:'metalfx'};
  player.stream = {busyPairs:0};
  player.wantedPoolDims = () => [1920, 1080];
  const state = {source_ready:true, source_hz:30, display:{measured:true, display_hz:120},
    counters:{sources:100, requests:100, late_fallbacks:0}};
  player.report = () => state;
  const options = [];
  player.ensurePacer = () => options.push(player.pacerOptions().mode.factor);
  player.updateNativeRate(0);
  cfg.fpsLimit = 60;
  player.updateNativeRate(400);
  state.source_hz = 60;
  player.updateNativeRate(800);
  assert.deepEqual(options, [4, 2, 1]);
  player.metalAutoRate.qualityLimit = 360;
  player.resetSlots(true);
  assert.deepEqual(player.poolDimsNow(), [640, 360]);
  cfg.factor = 4;
  cfg.limitToDisplay = false;
  assert.deepEqual(player.poolDimsNow(), [1280, 720]);
  assert.deepEqual(player.pacerOptions().mode, {factor:4});
});

test('Windows VFG and DLSS move a stream with another geometry to a fresh host unless it resizes in place', async t => {
  initSync({ module: readFileSync(new URL('../extension/engine/flyhigh_web_bg.wasm', import.meta.url)) });
  const ports = [];
  let resizable = false;
  const connect = ({name}) => {
    const listeners = [];
    const port = {name, sent:[], disconnected:false, onMessage:{addListener: listener => listeners.push(listener)},
      onDisconnect:{addListener() {}}, disconnect() { port.disconnected = true; },
      postMessage(message) {
        port.sent.push(message);
        if (message.op === 'probe') queueMicrotask(() => listeners.forEach(listener => listener(resizable
          ? {version:2, factors:[2, 4, 8], device:'Test', maxShortSide:2160, resizable:true} : {version:2, factors:[2, 4], device:'Test'})));
      }};
    ports.push(port);
    return port;
  };
  for (const [key, value] of Object.entries({chrome:{runtime:{connect}}, OffscreenCanvas:class { getContext() { return {}; } }})) {
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => { delete globalThis[key]; });
  }
  const dlss = await openNativePlayer('winDLSS');
  const first = dlss.openStream({width:1280, height:720});
  assert.equal(dlss.openStream({width:1280, height:720}).connection, first.connection);
  const resized = dlss.openStream({width:1920, height:1080});
  assert.equal(ports.length, 2);
  assert.equal(ports[0].disconnected, true);
  assert.deepEqual(ports[1].sent, [{op:'probe', provider:'winDLSS'}]);
  assert.equal(resized.connection.maxFactor, 4);
  await resized.connection.queue;
  assert.equal(dlss.openStream({width:1920, height:1080, hdrTransfer:'pq'}).connection === resized.connection, false);
  dlss.free();
  const fsr = await openNativePlayer('winFSR');
  const before = ports.length;
  fsr.openStream({width:1280, height:720});
  fsr.openStream({width:1920, height:1080});
  assert.equal(ports.length, before);
  fsr.free();
  resizable = true;
  const vfg = await openNativePlayer('winVFG');
  assert.equal(vfg.maxQuality, 2160);
  const small = vfg.openStream({width:1280, height:720});
  const opened = ports.length;
  assert.equal(vfg.openStream({width:3840, height:2160}).connection, small.connection);
  assert.equal(vfg.openStream({width:3840, height:2160, hdrTransfer:'pq'}).connection, small.connection);
  assert.equal(ports.length, opened);
  vfg.free();
});

test('Windows VFG HDR sends AV1 keyframes and shows each decoded phase at the source display size', async t => {
  initSync({ module: readFileSync(new URL('../extension/engine/flyhigh_web_bg.wasm', import.meta.url)) });
  const { AV1_HDR } = await import('../extension/src/videotoolbox-hdr.js');
  const pq = {primaries:'bt2020', matrix:'bt2020-ncl', transfer:'pq', fullRange:false};
  const space = value => ({...value, toJSON:() => value});
  let port, decodedSpace = pq;
  const decoders = [], encoded = [];
  const connect = () => {
    const listeners = [];
    port = {sent:[], onMessage:{addListener: listener => listeners.push(listener)}, onDisconnect:{addListener() {}}, disconnect() {},
      reply: message => listeners.forEach(listener => listener(message)),
      postMessage(message) {
        port.sent.push(message);
        if (message.op === 'probe') queueMicrotask(() => port.reply({version:2, factors:[2, 4], device:'Test', jpegParts:true, hdrAv1:true}));
      }};
    return port;
  };
  class Frame {
    constructor(source, init = {}) {
      this.colorSpace = source.colorSpace;
      this.displayWidth = init.displayWidth ?? source.displayWidth;
      this.timestamp = init.timestamp ?? source.timestamp;
      this.source = source;
    }
    clone() { return new Frame(this); }
    close() { this.closed = true; }
  }
  class Encoder {
    static isConfigSupported(config) { return Promise.resolve({supported:config.hardwareAcceleration === 'prefer-hardware'}); }
    constructor({output}) { this.output = output; }
    configure(config) { encoded.push(config); this.state = 'configured'; }
    encode(frame, {keyFrame}) {
      queueMicrotask(() => this.output({type:keyFrame ? 'key' : 'delta', timestamp:frame.timestamp, byteLength:1, copyTo: bytes => { bytes[0] = 7; }},
        {decoderConfig:{codec:AV1_HDR, colorSpace:pq}}));
    }
    flush() { return new Promise(resolve => setTimeout(resolve)); }
    close() { this.state = 'closed'; }
  }
  class Decoder {
    static isConfigSupported() { return Promise.resolve({supported:true}); }
    constructor({output}) { this.output = output; this.chunks = []; decoders.push(this); }
    configure(config) { this.config = config; }
    decode(chunk) { this.chunks.push(chunk); queueMicrotask(() => this.output(new Frame({colorSpace:decodedSpace, displayWidth:1920, timestamp:chunk.timestamp}))); }
    flush() { return new Promise(resolve => setTimeout(resolve)); }
    close() { this.state = 'closed'; }
  }
  const canvas = class { getContext() { return {drawImage() {}, getImageData: () => ({data:new Uint8ClampedArray(16 * 9 * 4)})}; } };
  const globals = {chrome:{runtime:{connect}}, OffscreenCanvas:canvas, VideoFrame:Frame, VideoEncoder:Encoder, VideoDecoder:Decoder,
    EncodedVideoChunk:class { constructor(init) { Object.assign(this, init); } }, MediaStreamTrackGenerator:class {}};
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const base64 = {fromBase64:value => Uint8Array.from(Buffer.from(value, 'base64')), toBase64() { return Buffer.from(this).toString('base64'); }};
  for (const [target, key] of [[Uint8Array, 'fromBase64'], [Uint8Array.prototype, 'toBase64']]) {
    if (target[key]) continue;
    target[key] = base64[key];
    t.after(() => { delete target[key]; });
  }
  const player = await openNativePlayer('winVFG');
  assert.equal(player.hdrFrames, true);
  const stream = player.openStream({width:1920, height:1080, hdrTransfer:'pq'});
  const video = {colorSpace:space(pq), displayWidth:3840, timestamp:5};
  async function pair(first, last) {
    stream.write(first, video);
    stream.write(last, video);
    stream.preparePair(first, last, 1/30, 4);
    const pending = stream.inputs[last].mid;
    while (port.sent.length < 2 || port.sent.at(-1).to !== stream.inputs[last].id) await new Promise(resolve => setTimeout(resolve));
    for (let phase = 0; phase < 3; phase++) port.reply({phase, chunk:Buffer.from([phase]).toString('base64')});
    port.reply({parts:3});
    return pending;
  }
  const first = await pair(0, 1);
  const message = port.sent.at(-1);
  assert.equal(message.encoding, 'av1-hdr');
  assert.deepEqual([message.jpegParts, message.transfer, message.fullRange, typeof message.previous], [true, 'pq', false, 'string']);
  assert.deepEqual([encoded[0].codec, encoded[0].hardwareAcceleration], [AV1_HDR, 'prefer-hardware']);
  assert.equal(await first.ready, true);
  const decoder = decoders[0];
  assert.deepEqual([decoder.config.codec, decoder.config.hardwareAcceleration], [AV1_HDR, undefined]);
  assert.deepEqual(decoder.chunks.map(chunk => chunk.type), ['key', 'delta', 'delta']);
  assert.deepEqual(first.images.map(image => [image.displayWidth, image.timestamp, image.source.closed]), Array(3).fill([3840, 0, true]));
  assert.equal(await stream.midpoint({previous:0, current:1, t:0.5}, 0), true);
  assert.equal(stream.outputTexture(0).displayWidth, 3840);
  decodedSpace = {...pq, transfer:'hlg'};
  const changed = await pair(1, 0);
  await assert.rejects(changed.ready, /colour format/);
  assert.equal(stream.report().hdrCodec, AV1_HDR);
  player.free();
});
