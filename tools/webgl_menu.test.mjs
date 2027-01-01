import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Profiles } from '../extension/src/profiles.js';
import { LegacyFlowWebGL } from '../extension/src/legacy-flow-webgl.js';
import { isLinearDissolve, planarConversion, WebGLFlowStream, WebGLPresenter } from '../extension/src/webgl-player.js';
import { limitFactorOptions, limitQualityOptions, runnableMethod } from '../extension/src/native-methods.js';
import { t } from '../extension/src/i18n.js';

globalThis.chrome = {runtime:{getURL:path => path}};
const { Player, NO_WEBGPU_KEY } = await import('../extension/src/player.js');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('both menus select the same persisted WebGL mode and use the WebGL pipeline', () => {
  for (const file of ['../extension/options.html', '../extension/src/ui/controls.js']) {
    assert.match(read(file), /value="flowWebGL" data-i18n="flow_webgl"/);
  }
  const cfg = Profiles.sanitizeSettings({fgMethod:'flowWebGL', webglMotion720:true});
  const player = new Player({settings:{cfg}, hooks:{}});
  assert.equal(player.wantsWebGL, true);
  assert.equal(player.buildSpec(3840, 2160).webglMotion720, true);
  assert.equal(Profiles.sanitizeSettings({}).webglMotion720, false);
  assert.equal(player.buildSpec(1280, 720).fgMethod, 'flowWebGL');
  const calls = [];
  const stream = {write() {}, free() {}};
  player.backend = {kind:'webgl2', class:'WebGL 2', openStream(spec) { calls.push(spec.fgMethod); return stream; }};
  player.ensureStream(1280, 720);
  assert.equal(player.stream, stream);
  assert.equal(player.source, stream);
  assert.deepEqual(calls, ['flowWebGL']);
  player.ensureStream(1280, 720);
  assert.equal(calls.length, 1);
  assert.equal(Profiles.sanitizeSettings({}).fgMethod, 'flyhigh');
});

test('a browser without WebGPU runs WebGL Flow for the methods that need WebGPU', () => {
  for (const method of ['flyhigh', 'flow', 'flowLegacy']) {
    assert.equal(runnableMethod(method, false), 'flowWebGL');
    assert.equal(runnableMethod(method, true), method);
  }
  for (const method of ['flowWebGL', 'winVFG', 'metalFX']) assert.equal(runnableMethod(method, false), method);
  assert.equal(runnableMethod(Profiles.sanitizeSettings({}).fgMethod, false), 'flowWebGL');
});

test('the default method starts WebGL Flow without storing it where WebGPU has no adapter', async () => {
  const run = async adapter => {
    const cfg = Profiles.sanitizeSettings({}), sets = [];
    const settings = {cfg, ready:Promise.resolve(), set(values, options) { sets.push([values, options]); Object.assign(cfg, values); }};
    const player = new Player({settings, hooks:{}});
    player.webglAvailable = true;
    Object.defineProperty(globalThis.navigator, 'gpu', {value:{requestAdapter:async () => adapter}, configurable:true});
    try { await player.useRunnableMethod(); } finally { delete globalThis.navigator.gpu; }
    return {kind:player.requestedBackend, sets};
  };
  assert.deepEqual(await run(null), {kind:'webgl2', sets:[[{fgMethod:'flowWebGL'}, {persist:false}]]});
  assert.deepEqual(await run({}), {kind:'engine', sets:[]});
});

test('a browser version without a WebGPU adapter is asked once, and the popup reports WebGL', async () => {
  const stored = {}, requests = [];
  const storage = {
    get:async key => (key in stored ? {[key]:stored[key]} : {}),
    set:async values => { Object.assign(stored, values); },
    remove:async key => { delete stored[key]; },
  };
  const saved = globalThis.chrome;
  globalThis.chrome = {...saved, storage:{local:storage}};
  const open = async (adapter, fg) => {
    const cfg = Profiles.sanitizeSettings({fg}), settings = {cfg, ready:Promise.resolve(), set(values) { Object.assign(cfg, values); }};
    const player = new Player({settings, hooks:{}});
    player.webglAvailable = true;
    Object.defineProperty(globalThis.navigator, 'gpu', {value:{requestAdapter:async () => { requests.push(1); return adapter; }}, configurable:true});
    try { return {player, hasAdapter:await player.probeAdapter()}; } finally { delete globalThis.navigator.gpu; }
  };
  try {
    for (const fg of [true, false]) {
      const {player, hasAdapter} = await open(null, fg);
      assert.equal(hasAdapter, true);
      assert.equal(player.webgpuUsable, false);
    }
    assert.equal(requests.length, 1);
    assert.equal(stored[NO_WEBGPU_KEY], navigator.userAgent);
    stored[NO_WEBGPU_KEY] = 'an older browser';
    assert.equal((await open({info:{}, features:new Set()}, true)).player.webgpuUsable, true);
    assert.equal(NO_WEBGPU_KEY in stored, false);
  } finally { globalThis.chrome = saved; }
  assert.match(read('../extension/popup.js'), /status\.webgl \? 'WebGL 2' : 'WebGPU'/);
});

test('a failed WebGL 2 context is tried again, and without WebGPU the error names WebGL', async () => {
  const results = [null, {getExtension:() => null, getParameter:() => 'Maleoon 916', RENDERER:0}];
  const saved = globalThis.document;
  globalThis.document = {createElement:() => ({addEventListener() {}, getContext:() => results.shift()})};
  const cfg = Profiles.sanitizeSettings({});
  const player = new Player({settings:{cfg, ready:Promise.resolve(), set(values) { Object.assign(cfg, values); }}, hooks:{}});
  player.webgpuUsable = false;
  try {
    await assert.rejects(player.ensureBackend(), error => error.message === t('webgl_unavailable_help'));
    assert.equal(player.webglAvailable, false);
    assert.equal(player.hasWebGL2(), true);
    assert.equal(player.webglName, 'Maleoon 916');
  } finally { globalThis.document = saved; }
});

test('GL estimates once per input pair and renders the requested phase using its own slots', () => {
  const stream = Object.create(WebGLFlowStream.prototype);
  const calls = [];
  Object.assign(stream, {inputs:['a','b','c'], samples:[], outputs:['mid'], generated:0, flow:{
    estimate:(a,b) => calls.push([a,b]), generate:(t,out) => calls.push([t,out]),
  }});
  stream.reset();
  stream.push(0, 0);
  assert.equal(stream.generate(0.5, 0), false);
  stream.push(1, 33);
  assert.equal(stream.nextInput([]), 2);
  for (const phase of [0.25,0.5,0.75]) assert.equal(stream.generate(phase, 0), true);
  assert.deepEqual(calls, [['a','b'],[0.25,'mid'],[0.5,'mid'],[0.75,'mid']]);
  stream.reset();
  assert.equal(stream.generate(0.5, 0), false);
});

test('GL flushes each estimate pass after two timed pairs slower than a 120 Hz frame', async () => {
  const draws = [], flushes = [];
  const flow = Object.create(LegacyFlowWebGL.prototype);
  Object.assign(flow, {
    gl:{flush:() => flushes.push(draws.length)}, prepare:'prepare', down:'down', filter:'filter', clean:{texture:0},
    levels:[32,16].map(size => ({size:[size,size], luma:{texture:1}, vectors:{texture:2}})),
    draw(pass) { draws.push(pass); },
  });
  const stream = Object.create(WebGLFlowStream.prototype);
  const costs = [12, 3, 12, 12, 2];
  Object.assign(stream, {inputs:['a','b','c'], outputs:[], generated:0, samples:[], slowPairs:0, flow, measure(draw) { draw(); return Promise.resolve(costs.shift()); }});
  stream.reset();
  stream.push(0, 0);
  const on = [];
  for (let i = 0; i < 5; i++) {
    await stream.pushTimed((i + 1) % 3, 33 * (i + 1)).cost;
    on.push(!!flow.flushPasses);
  }
  assert.deepEqual(on, [false, false, false, true, true], 'one slow sample is not enough, and a fast one later does not undo it');
  draws.length = flushes.length = 0;
  stream.push(0, 200);
  assert.equal(flushes.length, draws.length);
  assert.deepEqual(flushes, draws.map((_, i) => i + 1));
  assert.equal(stream.report().flushPasses, true);
});

test('GL only reuses luminance for the same uninterrupted, unmodified source frame', () => {
  const stream = Object.create(WebGLFlowStream.prototype);
  const reuse = [];
  Object.assign(stream, {
    inputs:['a','b','c'], inputTargets:[{}, {}, {}], size:[16,9], samples:[],
    gl:{ bindTexture() {}, texImage2D() {} },
    requestSample() {},
    flow:{ estimate:(a,b,cached) => reuse.push([a,b,cached]) },
  });
  const video = {videoWidth:16, videoHeight:9};
  stream.reset();
  stream.push(0, 0);
  stream.push(1, 33);
  stream.write(2, video);
  stream.push(2, 67);
  stream.write(2, video);
  stream.push(0, 100);
  stream.reset();
  stream.push(0, 3000);
  stream.push(1, 3033);
  assert.deepEqual(reuse, [['a','b',false],['b','c',true],['c','a',false],['a','b',false]]);
});

test('GL preserves the cached bank at every pyramid level and keeps output vectors in time order', () => {
  const flow = Object.create(LegacyFlowWebGL.prototype);
  const calls = [];
  Object.assign(flow, {
    prepare:'prepare', down:'down', filter:'filter', clean:{texture:0},
    levels:[32,16,8].map(size => ({size:[size,size], luma:{texture:1}, vectors:{texture:2}})),
    draw(pass, target, textures, options) { calls.push({pass, textures, options}); },
  });
  for (const [a,b,reuse,bank,reversed] of [
    ['a','b',false,undefined,false], ['b','c',true,0,true], ['c','d',true,1,false],
    ['e','f',true,undefined,false], ['f','g',false,undefined,false],
  ]) {
    calls.length = 0;
    flow.estimate(a,b,reuse);
    assert.deepEqual(calls[0].textures, reversed ? [b,a] : [a,b]);
    const luma = calls.filter(call => call.pass === 'prepare' || call.pass === 'down');
    assert.deepEqual(luma.map(call => call.options.bank), [bank,bank,bank]);
    assert.equal(calls.find(call => call.pass === 'filter').options.reversed, reversed);
  }
});

function dissolveSample(step, activePixels = 16 * 9) {
  const sample = new Uint8ClampedArray(16 * 9 * 4);
  for (let i = 0; i < sample.length; i += 4) {
    const change = i / 4 < activePixels ? step : 0;
    sample.set([96 + change, 128 - change, 150 + change, 255], i);
  }
  return sample;
}

test('dissolves require broad, consistent RGB changes over adjacent input times', () => {
  const a = dissolveSample(0), b = dissolveSample(8), c = dissolveSample(24);
  assert.equal(isLinearDissolve(a,b,c,20,40), true);
  for (const [older,first,last,previousGap,gap] of [
    [null,b,c,20,40], [a,b,a,33,33], [a,b,b,33,33], [a,b,c,33,0], [a,b,c,33,300],
    [a,b,c,33,120], [a,dissolveSample(8,28),dissolveSample(16,28),33,33],
  ]) assert.equal(isLinearDissolve(older,first,last,previousGap,gap), false);
});

test('WebGL enters a dissolve, rebuilds the next motion pair and clears history on seek', () => {
  const calls = [];
  const stream = Object.create(WebGLFlowStream.prototype);
  Object.assign(stream, {inputs:['a','b'], samples:[], flow:{
    estimate:(a,b,reuse) => calls.push(['flow',a,b,reuse]),
    blendPair:(a,b) => calls.push(['blend',a,b]),
  }});
  stream.reset();
  const push = (slot, pts, value) => { stream.samples[slot] = dissolveSample(value); stream.push(slot,pts); };
  push(0,0,0); push(1,33,8); push(0,66,16); push(1,99,24);
  push(0,132,0); push(1,165,8);
  stream.reset(); push(1,3000,8); push(0,3033,16);
  assert.deepEqual(calls, [
    ['flow','a','b',false], ['blend','b','a'], ['blend','a','b'],
    ['flow','b','a',false], ['flow','a','b',true], ['flow','b','a',false],
  ]);
});

test('a fast fade crosses the cut threshold without suppressing its intermediate frames', () => {
  const stream = Object.create(WebGLFlowStream.prototype);
  Object.assign(stream, {inputs:['a','b','c'], samples:[-40,0,40].map(v => dissolveSample(v)), pending:[],
    flow:{ estimate() {} }});
  stream.reset();
  stream.push(0,0);
  assert.equal(stream.classify(0,1,33).kind, 'cut');
  stream.push(1,33);
  assert.equal(stream.classify(1,2,66).kind, 'motion');
  assert.equal(stream.classify(1,0,66).kind, 'cut');
  assert.equal(stream.classify(1,2,5000).kind, 'cut');
});

test('GL classifies a pair once both thumbnails are read back', async () => {
  const stream = Object.create(WebGLFlowStream.prototype);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  Object.assign(stream, {inputs:['a','b'], samples:[dissolveSample(0), null], pending:[null, pending], flow:{ estimate() {} }});
  stream.reset();
  const result = stream.classify(0, 1, 33);
  assert.ok(result instanceof Promise);
  stream.samples[1] = dissolveSample(60);
  stream.pending[1] = null;
  release();
  assert.equal((await result).kind, 'cut');
});

const convert = ({toRgb, offset}, yuv) => {
  const v = yuv.map((c, i) => c / 255 - offset[i]);
  return [0, 1, 2].map(row => Math.round(255 * Math.min(1, Math.max(0, toRgb[row] * v[0] + toRgb[3 + row] * v[1] + toRgb[6 + row] * v[2]))));
};

const near = (actual, expected) => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) <= 1), `${actual} vs ${expected}`);

test('I420 planes convert as Chromium does, with BT.601 limited range when the frame names no matrix', () => {
  const unnamed = planarConversion({matrix:null, fullRange:null});
  near(convert(unnamed, [235, 128, 128]), [255, 255, 255]);
  near(convert(unnamed, [16, 128, 128]), [0, 0, 0]);
  near(convert(unnamed, [81, 90, 240]), [255, 0, 0]);
  near(convert(planarConversion({matrix:'bt709', fullRange:false}), [63, 102, 240]), [255, 0, 0]);
  near(convert(planarConversion({matrix:'bt709', fullRange:true}), [255, 128, 128]), [255, 255, 255]);
  assert.equal(planarConversion({matrix:'rgb'}), null);
});

test('a software-decoded I420 frame is copied out as planes, and any other frame is uploaded as an image', async () => {
  const saved = {VideoFrame:globalThis.VideoFrame, HTMLVideoElement:globalThis.HTMLVideoElement};
  const frames = [], calls = [];
  let format = 'I420';
  globalThis.HTMLVideoElement = class { constructor(src) { Object.assign(this, {currentSrc:src, videoWidth:6, videoHeight:4}); } };
  globalThis.VideoFrame = class {
    constructor() { Object.assign(this, {format, visibleRect:{width:6, height:4}, colorSpace:{matrix:null, fullRange:null}}); frames.push(this); }
    async copyTo(bytes, {layout}) { calls.push(['copy', bytes.length, layout.map(plane => [plane.offset, plane.stride])]); }
    close() { this.closed = true; }
  };
  try {
    const gl = {TEXTURE_2D:1, R8:2, RED:3, UNSIGNED_BYTE:4, UNPACK_ALIGNMENT:5, TEXTURE_MIN_FILTER:6, TEXTURE_MAG_FILTER:7, LINEAR:8,
      TEXTURE_WRAP_S:9, TEXTURE_WRAP_T:10, CLAMP_TO_EDGE:11, RGBA:12,
      createTexture:() => ({}), deleteTexture() {}, bindTexture() {}, texStorage2D() {}, texParameteri() {}, pixelStorei() {},
      READ_FRAMEBUFFER:13, DRAW_FRAMEBUFFER:14, FRAMEBUFFER:15, COLOR_BUFFER_BIT:16, bindFramebuffer() {},
      blitFramebuffer(...args) { calls.push(['scale', args.slice(2, 4), args.slice(6, 8)]); },
      texImage2D() { calls.push(['image']); },
      texSubImage2D(...args) { calls.push(['plane', args[4], args[5], args[9]]); }};
    const target = {texture:'a', framebuffer:'fa'}, stream = Object.create(WebGLFlowStream.prototype);
    Object.assign(stream, {gl, size:[6, 4], inputs:['a'], inputTargets:[target], samples:[],
      requestSample(slot) { calls.push(['sample', slot]); },
      flow:{target:() => ({texture:'full', framebuffer:'ff'}),
        convertPlanes(planes, into, conversion) { calls.push(['convert', planes.length, into, conversion.offset[0] > 0]); }}});
    const video = new HTMLVideoElement('blob:av1');
    await stream.write(0, video);
    assert.deepEqual(calls, [['copy', 36, [[0, 6], [24, 3], [30, 3]]], ['plane', 6, 4, 0], ['plane', 3, 2, 24], ['plane', 3, 2, 30],
      ['convert', 3, target, true], ['sample', 0]]);
    assert.ok(frames[0].closed);
    assert.equal(stream.report.call({...stream, inputs:[], outputs:[], flow:{levels:[{size:[1, 1]}]}}).planar, true);
    calls.length = 0;
    format = 'RGBA';
    const hardware = new HTMLVideoElement('blob:hevc');
    assert.equal(stream.write(0, hardware), undefined);
    assert.equal(stream.write(0, hardware), undefined);
    assert.deepEqual(calls, [['image'], ['sample', 0], ['image'], ['sample', 0]]);
    assert.equal(frames.length, 2, 'a source whose frames are not I420 is not asked again');
    assert.ok(frames[1].closed);
    calls.length = 0;
    stream.writeImage(0, {videoWidth:12, videoHeight:8});
    assert.deepEqual(calls, [['image'], ['scale', [12, 8], [6, 4]], ['sample', 0]]);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test('GPU costs are scaled for a GPU that lowers its clock, and the flush check keeps the timed cost', async () => {
  const stream = Object.create(WebGLFlowStream.prototype), flow = {estimate() {}, generate() {}};
  const costs = [12, 12, 4, null];
  Object.assign(stream, {inputs:['a','b'], outputs:['o'], generated:0, samples:[], slowPairs:0, costScale:0.5, flow,
    measure(draw) { draw(); return Promise.resolve(costs.shift()); }});
  stream.reset();
  stream.push(0, 0);
  assert.equal(await stream.pushTimed(1, 16).cost, 6);
  assert.equal(await stream.pushTimed(0, 33).cost, 6);
  assert.equal(flow.flushPasses, true);
  assert.equal(await stream.generateTimed(0.5, 0).cost, 2);
  assert.equal(await stream.generateTimed(0.5, 0).cost, null);
});

function queuedGL() {
  const gl = {SYNC_GPU_COMMANDS_COMPLETE:1, SYNC_STATUS:2, SIGNALED:3, QUERY_RESULT_AVAILABLE:4, QUERY_RESULT:5,
    busyUntil:0, deletedQueries:0,
    isContextLost:() => false, getParameter:() => false, flush() {},
    createQuery:() => ({}), beginQuery() {}, endQuery() {}, getQueryParameter:() => false,
    deleteQuery() { gl.deletedQueries++; },
    fenceSync:() => ({at:Math.max(gl.busyUntil, performance.now())}), deleteSync() {},
    getSyncParameter:sync => performance.now() >= sync.at ? gl.SIGNALED : 0,
    work(ms) { gl.busyUntil = Math.max(gl.busyUntil, performance.now()) + ms; },
  };
  return gl;
}

test('a timer query that never completes hands GPU timing to fences', async () => {
  const gl = queuedGL(), stream = Object.create(WebGLFlowStream.prototype);
  Object.assign(stream, {gl, timer:{TIME_ELAPSED_EXT:1, GPU_DISJOINT_EXT:2}});
  assert.equal(await stream.measure(() => gl.work(1)), null);
  assert.equal(stream.timer, null);
  assert.equal(gl.deletedQueries, 1);
  const settle = async (busy, ms) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      gl.work(busy);
      const cost = await stream.measure(() => gl.work(ms));
      if (cost !== null) return cost;
    }
    return null;
  };
  const idle = await settle(0, 12);
  assert.ok(idle >= 12 && idle < 20, `idle GPU: ${idle} ms`);
  const queued = await settle(40, 6);
  assert.ok(queued >= 6 && queued < 14, `behind other work: ${queued} ms`);
  const blocked = stream.measure(() => gl.work(2));
  const until = performance.now() + 10;
  while (performance.now() < until);
  assert.equal(await blocked, null);
});

test('a paused WebGL picture is drawn again with its new sharpness', async () => {
  const draws = [], video = {paused:true, videoWidth:16, videoHeight:9};
  const presenter = new WebGLPresenter({isContextLost:() => false}, () => ({flow:{present:(...args) => draws.push(args)}}));
  const player = {
    epoch:1, running:true, video, cfg:{fg:true}, presenter, overlay:{fitSupported:true}, needsCanvas:() => true, inUse:() => [],
    stream:{nextInput:() => 2, inputTexture:slot => `slot ${slot}`}, source:{write() {}},
    present:texture => presenter.present(texture, {}),
  };
  presenter.configure({sharpness:3});
  await Player.prototype.redrawPaused.call(player);
  assert.deepEqual(draws, [['slot 2', 3]]);
});

test('WebGL sharpens the generated side only, and its menu keeps the sharpness buttons', () => {
  const draws = [], gl = {SCISSOR_TEST:1, isContextLost:() => false, enable() {}, disable() {}, scissor() {}};
  const presenter = new WebGLPresenter(gl, () => ({flow:{present:(texture, sharpness = 0) => draws.push([texture, sharpness])}}));
  const compare = {compare:'source', splitX:0.5, width:16, height:9};
  presenter.present('mid', {});
  assert.equal(presenter.configure({sharpness:2, pictureMode:'vivid'}), false);
  presenter.present('mid', compare);
  presenter.configure({sharpness:0});
  presenter.present('mid', {});
  assert.deepEqual(draws, [['mid', 0], ['mid', 2], ['source', 0], ['mid', 0]]);
  const controls = read('../extension/src/ui/controls.js');
  assert.match(controls, /noSharpness = engineHdr \|\| \(cfg\.fg && isNativeMethod\(cfg\.fgMethod\)\)/);
  assert.match(controls, /option\.disabled = noSharpness/);
});

test('a quality menu lists 1440p and 4K for NVIDIA VFG only', () => {
  const select = {options:[288, 360, 480, 720, 1080, 1440, 2160].map(value => ({value:String(value)}))};
  const listed = (fg, method) => {
    const ceiling = limitQualityOptions(select, fg, method);
    for (const option of select.options) assert.equal(option.hidden, option.disabled);
    assert.equal(Number(select.options.findLast(option => !option.hidden).value), ceiling);
    return ceiling;
  };
  assert.equal(listed(true, 'winVFG'), 2160);
  for (const method of ['flyhigh', 'flow', 'flowLegacy', 'flowWebGL']) assert.equal(listed(true, method), 1080, method);
  for (const method of ['winDLSS', 'winFSR', 'metalFX', 'videoToolbox']) assert.equal(listed(true, method), 720, method);
  assert.equal(listed(true, 'winVFG'), 2160, 'they come back');
});

test('an output rate menu lists only the rates the method runs', () => {
  const select = {options:['auto', 'hz', 'target', '2', '3', '4', '5', '6', '8'].map(value => ({value}))};
  const listed = (fg, method, factor = 'auto') => {
    const shown = limitFactorOptions(select, fg, method, factor);
    for (const option of select.options) assert.equal(option.hidden, option.disabled);
    const values = select.options.filter(option => !option.hidden).map(option => option.value);
    assert.ok(values.includes(shown), `${method} shows ${shown}`);
    return [values.join(' '), shown];
  };
  const all = 'auto hz target 2 3 4 5 6';
  for (const method of ['flyhigh', 'flow', 'flowLegacy', 'flowWebGL']) assert.deepEqual(listed(true, method, 'hz'), [all, 'hz']);
  assert.deepEqual(listed(true, 'flyhigh', 8), [all, '6'], 'the rate an 8x from VFG runs at');
  assert.deepEqual(listed(true, 'winVFG', 8), ['auto 2 4 8', '8']);
  for (const method of ['winDLSS', 'metalFX', 'videoToolbox']) assert.deepEqual(listed(true, method, 'hz'), ['auto 2 4', '2']);
  assert.deepEqual(listed(true, 'winFSR', 4), ['auto 2', '2']);
  assert.deepEqual(listed(false, 'winVFG', 'hz'), [all, 'hz'], 'without frame generation');
});
