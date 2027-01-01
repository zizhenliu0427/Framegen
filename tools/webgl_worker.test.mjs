import assert from 'node:assert/strict';
import test from 'node:test';
import { Profiles } from '../extension/src/profiles.js';
import { FlowWorker } from '../extension/src/flow-worker-client.js';
import { WebGLFlowStream } from '../extension/src/webgl-player.js';

globalThis.chrome = {runtime:{getURL:path => path}};
const { Player } = await import('../extension/src/player.js');
const { FrameSource, WorkerView } = await import('../extension/src/flow-worker.js');

const frame = name => ({name, closed:0, close() { this.closed++; }});
const port = () => ({sent:[], terminated:0, postMessage(message) { this.sent.push(message); }, terminate() { this.terminated++; }});

async function withGlobals(values, run) {
  const before = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, {value, configurable:true, writable:true});
  try { return await run(); } finally {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

const supported = {
  Worker:class {}, VideoFrame:class {}, OffscreenCanvas:class {},
  HTMLCanvasElement:class { transferControlToOffscreen() {} },
};
const player = (cfg = {}, options = {}) => new Player({settings:{cfg:Profiles.sanitizeSettings({fgMethod:'flowWebGL', ...cfg})}, hooks:{splitX:() => 0.5}, ...options});

test('the worker closes each frame when the next one replaces it', () => {
  const source = new FrameSource(), first = frame('a'), second = frame('b'), seen = [];
  source.requestVideoFrameCallback((now, metadata) => seen.push([source.frame.name, metadata.mediaTime]));
  source.deliver(first, {mediaTime:1});
  source.deliver(second, {mediaTime:2});
  assert.deepEqual(seen, [['a', 1]]);
  assert.deepEqual([first.closed, second.closed], [1, 0]);
  source.hold(null);
  assert.equal(second.closed, 1);
});

test('the page stops handing over frames while the worker takes none', () => {
  const worker = port(), client = new FlowWorker(worker), frames = Array.from({length:8}, (_, i) => frame(i));
  assert.deepEqual(frames.map(f => client.sendFrame(f, {mediaTime:0})), [true, true, true, true, true, true, false, false]);
  assert.deepEqual(frames.map(f => f.closed), [0, 0, 0, 0, 0, 0, 1, 1]);
  client.receive({type:'taken'});
  assert.equal(client.sendFrame(frame(9), {mediaTime:0}), true);
});

test('a picture shown before the canvas was hidden again does not bring it back', async () => {
  const worker = port(), client = new FlowWorker(worker), shown = [], posts = [];
  client.on = {shown:() => shown.push(client.hideId)};
  await withGlobals({requestAnimationFrame:callback => callback()}, () => {
    const view = new WorkerView({width:300, height:150}, new FrameSource(), message => posts.push(message));
    client.hide();
    view.hide(worker.sent.at(-1).id);
    view.reveal();
    view.reveal();
    assert.equal(posts.length, 1);
    client.hide();
    client.receive(posts[0]);
    assert.deepEqual(shown, []);
    view.hide(worker.sent.at(-1).id);
    view.reveal();
    client.receive(posts[1]);
    assert.deepEqual(shown, [2]);
  });
});

test('a new canvas size waits for the next picture', () => {
  const canvas = {width:300, height:150}, view = new WorkerView(canvas, new FrameSource(), () => {});
  view.layout({width:1920, height:1080, fitSupported:true});
  assert.deepEqual([view.width, canvas.width], [1920, 300]);
  view.fitCanvas();
  assert.deepEqual([canvas.width, canvas.height], [1920, 1080]);
});

test('unchanged video state, layout and split are sent once', () => {
  const worker = port(), client = new FlowWorker(worker);
  const video = {currentSrc:'a', videoWidth:1280, videoHeight:720, playbackRate:1, paused:false};
  for (let i = 0; i < 3; i++) {
    client.syncVideo(video);
    client.syncLayout({width:10, height:10, fitSupported:true});
    client.syncSplit(0.5);
  }
  client.syncVideo({...video, paused:true});
  assert.deepEqual(worker.sent.map(m => m.type), ['video', 'layout', 'split', 'video']);
});

test('source times from the worker move to the page clock', () => {
  const client = new FlowWorker(port());
  client.receive({type:'state', timeOrigin:performance.timeOrigin + 500, at:100, stats:{sourceWin:[{at:60, skipped:0}]}});
  assert.equal(client.state.at, 600);
  assert.equal(client.state.stats.sourceWin[0].at, 560);
});

test('a frame from the page is copied out as planes without a video element', async () => {
  const format = {format:'I420', closed:0, close() { this.closed++; }};
  await withGlobals({VideoFrame:class {}}, () => {
    const planar = WebGLFlowStream.prototype.planarFrame;
    const source = {currentSrc:'a', videoWidth:4, videoHeight:4, frame:{format:'I420', clone:() => format}};
    assert.equal(planar.call({planar:{}}, {currentSrc:'a', videoWidth:4, videoHeight:4}), null);
    assert.doesNotThrow(() => planar.call({planar:{}, gl:{}}, source));
  });
});

test('WebGL Flow uses a worker except for the bench, an HDR track, Firefox and after a failure', async () => {
  await withGlobals(supported, () => {
    assert.equal(player().wantsWorker, true);
    assert.equal(player({}, {benchMode:true}).wantsWorker, false);
    assert.equal(Object.assign(player(), {workerFailed:true}).wantsWorker, false);
    assert.equal(Object.assign(player({nativeHdr:'real'}), {nativeSource:'pq'}).wantsWorker, false);
    assert.equal(Object.assign(player(), {nativeSource:'pq'}).wantsWorker, true);
  });
  await withGlobals({...supported, navigator:{userAgent:'Mozilla/5.0 Firefox/140.0'}}, () => assert.equal(player().wantsWorker, false));
  await withGlobals({...supported, HTMLCanvasElement:class {}}, () => assert.equal(player().wantsWorker, false));
});

test('a page that refuses the worker keeps its canvas and goes on with its own thread', async () => {
  const p = player();
  let handedOver = 0;
  p.overlay = {ensure() { throw Error('page thread'); }, handOver() { handedOver++; }, dropCanvas() { handedOver++; }};
  await withGlobals({...supported, Worker:class { constructor() { throw Error('refused by the page'); } }}, () => assert.rejects(p.openWebGL(), /page thread/));
  assert.equal(p.workerFailed, true);
  assert.equal(handedOver, 0);
});

test('a worker that fails restarts on the page thread, and leaving it for HDR does not rule it out', () => {
  for (const [reason, failed] of [['crash', true], ['HDR track', false]]) {
    const p = player(), video = {}, calls = [];
    Object.assign(p, {running:true, video, stop() { calls.push('stop'); this.running = false; }, releaseBackend() { calls.push('release'); }, async start(v) { calls.push(v === video ? 'start' : 'wrong video'); }});
    p.leaveWorker(reason, failed);
    assert.deepEqual(calls, ['stop', 'release', 'start']);
    assert.equal(p.workerFailed, failed);
  }
});

test('a rotated video stays on the page thread', async () => {
  const p = player(), left = [];
  Object.assign(p, {running:true, video:{}, backend:{kind:'webgl2', worker:{}}, frameWanted:() => true, leaveWorker:reason => left.push(reason)});
  let closed = 0;
  await withGlobals({VideoFrame:class { rotation = 90; close() { closed++; } }}, () => p.sendFrame({}));
  assert.deepEqual([left, closed], [['rotated video'], 1]);
});

test('without WebGPU a picture without frame generation stays on WebGL', async () => {
  const p = player({fg:false});
  let probes = 0;
  p.settings.ready = Promise.resolve();
  p.hasWebGL2 = () => (p.webglAvailable = true);
  await withGlobals({navigator:{userAgent:'', gpu:{requestAdapter:async () => { probes++; return null; }}}}, () => p.useRunnableMethod());
  assert.deepEqual([probes, p.requestedBackend], [1, 'webgl2']);
  p.backend = {kind:'webgl2'};
  assert.equal(p.needsCanvas(), false);
  Object.assign(p.cfg, {pictureMode:'noir', hdr:true});
  assert.equal(p.needsCanvas(), false);
  p.cfg.sharpness = 2;
  assert.equal(p.needsCanvas(), true);
  assert.equal(Object.assign(player({fg:false}), {webgpuUsable:true, webglAvailable:true}).requestedBackend, 'engine');
  assert.equal(Object.assign(player({fg:false}), {webgpuUsable:false, webglAvailable:false}).requestedBackend, 'engine');
});

test('the WebGL picture path keeps one stream per size and frees it', () => {
  const p = player({fg:false, sharpness:2}), opened = [], writes = [];
  p.poolDimsNow = () => p.dims;
  p.buildSpec = (width, height) => ({width, height});
  p.backend = {kind:'webgl2', openStream(spec) {
    const stream = {spec, freed:0, writeImage:(slot, video) => writes.push([slot, video]), inputTexture:slot => `${spec.width}/${slot}`, free() { this.freed++; }};
    opened.push(stream);
    return stream;
  }};
  p.dims = [1280, 720];
  assert.equal(p.pictureFrame('a'), '1280/0');
  assert.equal(p.pictureFrame('b'), '1280/0');
  p.dims = [1920, 1080];
  assert.equal(p.pictureFrame('c'), '1920/0');
  assert.deepEqual([opened.length, opened[0].freed, opened[1].freed], [2, 1, 0]);
  assert.deepEqual(writes, [[0, 'a'], [0, 'b'], [0, 'c']]);
  p.freePictureInput();
  assert.deepEqual([opened[1].freed, p.pictureInput], [1, null]);
});

test('settings, seeks and fullscreen changes reach the worker', () => {
  const p = player(), calls = [];
  const remote = Object.fromEntries(['settings', 'reset', 'hide', 'modeChange', 'syncVideo', 'syncLayout', 'syncSplit'].map(name => [name, (...args) => calls.push([name, ...args])]));
  Object.assign(p, {running:false, video:{}, backend:{kind:'webgl2', worker:remote}, overlay:{hideInstant() {}, resetGeometry() {}, visible:false}, resetSlots() {}, configurePresenter() {}, ensureUpscaler() {}});
  p.resetPipeline('source change', true, true);
  assert.deepEqual(calls.filter(c => c[0] === 'reset' || c[0] === 'hide'), [['reset', 'source change', true, true], ['hide']]);
  p.onFullscreenChange();
  assert.equal(calls.at(-1)[0], 'modeChange');
  p.redrawPaused = () => {};
  p.applySettings(new Set(['sharpness']));
  const [, cfg, changed] = calls.find(c => c[0] === 'settings');
  assert.deepEqual([cfg.fgMethod, [...changed]], ['flowWebGL', ['sharpness']]);
});
