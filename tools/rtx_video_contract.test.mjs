import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const content = await readFile(new URL('../extension/src/rtx-video.js', import.meta.url), 'utf8');

function functionSource(name) {
  const start = content.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const signatureEnd = content.indexOf(') {', start);
  assert.notEqual(signatureEnd, -1, `missing function body ${name}`);
  const body = signatureEnd + 2;
  let depth = 0;
  for (let index = body; index < content.length; index++) {
    if (content[index] === '{') depth++;
    if (content[index] === '}' && --depth === 0) return content.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

function rtxEligible({ windows = true, generator = true, vendor = 'nvidia', architecture = 'lovelace', description = '' }) {
  const context = { navigator: { platform: windows ? 'Win32' : 'MacIntel' }, VideoFrame: class {}, info: { vendor, architecture, description } };
  if (generator) context.MediaStreamTrackGenerator = class {};
  return vm.runInNewContext(`${functionSource('rtxSupported')}
rtxSupported(info)`, context);
}

test('RTX Video is only offered on Windows with an NVIDIA RTX-class adapter', () => {
  assert.equal(rtxEligible({}), true);
  assert.equal(rtxEligible({ architecture: 'turing' }), true);
  assert.equal(rtxEligible({ architecture: 'blackwell' }), true);
  assert.equal(rtxEligible({ architecture: '' }), true, 'unknown NVIDIA architecture is a newer one');
  assert.equal(rtxEligible({ vendor: '', architecture: '', description: 'NVIDIA GeForce RTX 4060 Ti' }), true);
  assert.equal(rtxEligible({ architecture: 'pascal' }), false, 'GTX 10 series has no RTX Video');
  assert.equal(rtxEligible({ vendor: 'amd', architecture: 'rdna-3' }), false);
  assert.equal(rtxEligible({ vendor: 'intel', architecture: 'xe-lpg' }), false);
  assert.equal(rtxEligible({ vendor: 'apple', architecture: 'metal-3' }), false);
  assert.equal(rtxEligible({ windows: false }), false, 'no RTX Video outside Windows (macOS, Linux)');
  assert.equal(rtxEligible({ generator: false }), false, 'browsers without MediaStreamTrackGenerator');
});

test('RTX frames respect backpressure and release the track and original video on close', async () => {
  const { createRtxOutput } = await import('../extension/src/rtx-video.js');
  const writes = [];
  const writer = { write(frame) { return new Promise(resolve => writes.push({ frame, resolve })); }, releaseLock() {} };
  let stopped = false, hidden = false;
  const source = fakeVideo('0.9', 'important');
  globalThis.MediaStreamTrackGenerator = class { writable = { getWriter: () => writer }; stop() { stopped = true; } };
  globalThis.MediaStream = class {};
  globalThis.VideoFrame = class { close() { this.closed = true; } };
  globalThis.document = { createElement: () => ({ readyState: 2, style: {}, remove() {},
    attachShadow({ mode }) { hidden = mode === 'closed'; return { appendChild() {} }; } }) };
  const sink = createRtxOutput({ style: {} }, () => {}, () => {});
  sink.setSource(source);
  sink.present(); sink.present(); sink.present();
  assert.equal(hidden, true);
  assert.deepEqual(source.inline(), ['0', 'important']);
  assert.equal(writes.length, 2);
  writes.forEach(w => w.resolve());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(writes.every(w => w.frame.closed));
  sink.close();
  assert.ok(stopped);
  assert.deepEqual(source.inline(), ['0.9', 'important']);
});

test('HDR rate excludes dropped frames and repeated submissions of the same held picture', async t => {
  const { createRtxOutput } = await import('../extension/src/rtx-video.js');
  const quality = {totalVideoFrames:400, droppedVideoFrames:10};
  let writes = 0;
  const globals = {
    MediaStreamTrackGenerator:class {
      writable = {getWriter:() => ({write:async () => { writes++; }, releaseLock() {}})};
      stop() {}
    },
    MediaStream:class {},
    VideoFrame:class { close() {} },
    document:{createElement:() => ({style:{}, readyState:2, remove() {},
      getVideoPlaybackQuality:() => quality, attachShadow:() => ({appendChild() {}})})},
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, writable:true, value});
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
  }
  const sink = createRtxOutput({style:{}}, () => {}, () => {}, true);
  sink.host.style.opacity = '1';
  try {
    const frame = new VideoFrame();
    assert.equal(sink.present(frame), true);
    await Promise.resolve();
    assert.equal(sink.present(frame), false);
    assert.equal(writes, 1);
    assert.equal(sink.frameRate(100), null);
    quality.totalVideoFrames += 120;
    quality.droppedVideoFrames += 22;
    assert.equal(sink.frameRate(1100), 98);
    assert.equal(sink.frameRate(2100), 0);
    assert.equal(sink.frameRate(5000), null);
  } finally { sink.close(); }
});

test('RTX yields native HDR rendering to the extended-range presenter and bypasses TinySR for SDR', async () => {
  globalThis.chrome = { runtime: { getURL: p => p } };
  const { Player } = await import('../extension/src/player.js');
  const cfg = { fg: false, rtxVideo: 'auto', nativeHdr: 'real', sr: true, hdr: true, pictureMode: 'original' };
  const player = new Player({ settings: { cfg } });
  player.backend = { f16: true };
  player.sys.rtxOk = player.sys.hdrOk = true;
  assert.ok(!player.wantsUpscale());
  assert.ok(!player.needsCanvas());
  cfg.fg = true;
  assert.ok(player.needsCanvas());
  player.nativeSource = 'pq';
  assert.ok(!player.rtxActive);
  assert.ok(!player.needsCanvas());
  player.nativeCurve = new Float32Array(256);
  assert.ok(player.needsCanvas());
  cfg.nativeHdr = 'original';
  assert.ok(!player.needsCanvas());
});

function fakeNode(tag, [left, top, width, height], style = {}, parentElement = null) {
  const props = new Map();
  return {
    tag, parentElement, isConnected: true, computed: { position: 'static', transform: 'none',
      overflowX: 'visible', overflowY: 'visible', backdropFilter: 'none', ...style },
    rect: [left, top, width, height],
    getBoundingClientRect() {
      const [l, t, w, h] = this.rect;
      return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h };
    },
    style: {
      getPropertyValue: k => props.get(k)?.[0] ?? '',
      getPropertyPriority: k => props.get(k)?.[1] ?? '',
      setProperty: (k, v, p = '') => props.set(k, [v, p]),
      removeProperty: k => props.delete(k),
    },
    inline: k => props.get(k) ?? null,
  };
}

test('invisible overlay blockers are cleared while RTX Video is on, and handed back', () => {
  // yifan.tv at 2552x1308 CSS px: Chromium kept the video off the overlay path for
  // a 1x1 autoplay-unlock <video> and an episode drawer parked outside the player
  const html = fakeNode('html', [0, 0, 2552, 1308]);
  const body = fakeNode('body', [0, 0, 2537, 5089], { overflowX: 'auto', overflowY: 'auto' }, html);
  const player = fakeNode('div', [386.5, 64, 1223, 688],
    { position: 'relative', overflowX: 'hidden', overflowY: 'hidden' }, body);
  const video = fakeNode('video', [386.5, 64, 1223, 688], {}, player);
  const host = fakeNode('app-player-media-list', [1609.5, 64, 0, 688], {}, player);
  const drawer = fakeNode('div', [1609.5, 64, 420, 688],
    { position: 'absolute', backdropFilter: 'blur(16px)' }, host);
  const frostedBar = fakeNode('div', [386.5, 673, 1223, 80],
    { position: 'absolute', backdropFilter: 'blur(8px)' }, player);
  const sidebar = fakeNode('div', [1609.5, 64, 420, 688], { backdropFilter: 'blur(16px)' }, body);
  const unlock = fakeNode('video', [0, 1307, 1, 1], { position: 'absolute' }, body);
  const all = [body, player, video, host, drawer, frostedBar, sidebar, unlock];
  const context = {
    running: true, sys: { rtxOn: true }, videoEl: video, innerWidth: 2552, innerHeight: 1308, devicePixelRatio: 1.5,
    performance: { now: () => 10000 },
    document: { body, documentElement: html,
      getElementsByTagName: tag => all.filter(n => tag === '*' || n.tag === tag) },
    getComputedStyle: n => ({ ...n.computed, backdropFilter: n.style.getPropertyValue('backdrop-filter') || n.computed.backdropFilter }),
  };
  const state = content.match(/const hiddenStrayVideos = [^\n]*\n\s*let backdropCandidates = [^\n]*\n/);
  assert.ok(state, 'blocker state declarations');
  vm.runInNewContext(`${state[0]}${['saveInline', 'restoreInline', 'visibleBox', 'unseenOverPicture',
    'clearOverlayBlockers', 'restoreOverlayBlockers'].map(functionSource).join('\n')}
    this.clear = clearOverlayBlockers; this.restore = restoreOverlayBlockers;`, context);

  context.clear();
  assert.deepEqual(unlock.inline('visibility'), ['hidden', 'important']);
  assert.deepEqual(drawer.inline('backdrop-filter'), ['none', 'important'], 'clipped-away drawer drops its blur');
  assert.equal(frostedBar.inline('backdrop-filter'), null, 'a visible bar over the picture is the site\'s call');
  assert.equal(sidebar.inline('backdrop-filter'), null, 'a visible neighbour keeps its blur');
  assert.equal(video.inline('visibility'), null);

  drawer.rect = [1189.5, 64, 420, 688]; // the user opens the episode list
  context.clear();
  assert.equal(drawer.inline('backdrop-filter'), null, 'blur back the moment it shows');
  drawer.rect = [1609.5, 64, 420, 688];
  context.clear();
  assert.deepEqual(drawer.inline('backdrop-filter'), ['none', 'important'], 'and dropped again once it is parked');

  context.restore();
  assert.equal(drawer.inline('backdrop-filter'), null);
  assert.equal(unlock.inline('visibility'), null);
});

function fakeVideo(opacity = '', priority = '') {
  const props = new Map(opacity ? [['opacity', [opacity, priority]]] : []);
  return {
    style: {
      getPropertyValue: k => props.get(k)?.[0] ?? '',
      getPropertyPriority: k => props.get(k)?.[1] ?? '',
      setProperty: (k, v, p = '') => props.set(k, [v, p]),
      removeProperty: k => props.delete(k),
    },
    inline: () => props.get('opacity') ?? null,
  };
}

test('the site video goes transparent under the RTX output and comes back intact', () => {
  const context = { sys: { rtxOn: true }, videoEl: fakeVideo('0.9', 'important'), sourceVeil: null };
  vm.runInNewContext(`${functionSource('veilSource')}\nthis.veil = veilSource;`, context);
  const first = context.videoEl;
  context.veil(true);
  assert.deepEqual(first.inline(), ['0', 'important']);
  context.veil(true); // every presented frame re-asserts it, no state churn
  context.videoEl = fakeVideo();
  context.veil(true); // a new source: the old one gets its own opacity back first
  assert.deepEqual(first.inline(), ['0.9', 'important']);
  assert.deepEqual(context.videoEl.inline(), ['0', 'important']);
  context.veil(false);
  assert.equal(context.videoEl.inline(), null, 'no inline opacity left behind');
});
