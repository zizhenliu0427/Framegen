import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
globalThis.chrome = { runtime: { getURL: path => path } };
const { Player, nearlyDoublesSource } = await import('../extension/src/player.js');
import { FhPacer, initSync } from '../extension/engine/flyhigh_web.js';

initSync({ module: readFileSync(new URL('../extension/engine/flyhigh_web_bg.wasm', import.meta.url)) });

function displayPlan(hz, fillDisplay, factor = 'hz') {
  const player = Object.assign(Object.create(Player.prototype), {
    settings: { cfg: { factor, targetFps: 120, fillDisplay, motionAdaptive: false } }, backend: { kind: 'webgl2' } });
  const pacer = new FhPacer(player.pacerOptions());
  let frame = 0, output = 0;
  try {
    for (let tick = 0; tick < 1500; tick++) {
      const now = tick * 1000 / hz;
      for (const stage of ['pair', 'mid', 'present']) pacer.costSample(now, stage, 0.05);
      if (now >= frame * 1000 / 60) {
        const requests = pacer.sourceFrame(now, { id: frame % 20, ptsMs: frame * 1000 / 60, kind: 'motion', motion: 1, skipped: 0 });
        for (const request of requests) pacer.generated(now, request.id, output++);
        frame++;
      }
      for (const request of pacer.tick(now).generate) pacer.generated(now, request.id, output++);
      if (!player.nearDouble && nearlyDoublesSource(pacer.report())) {
        player.nearDouble = true;
        pacer.setOptions(now, player.pacerOptions());
      }
    }
    return pacer.report().plan;
  } finally { pacer.free(); }
}

test('a 60 fps source on a 118.7 Hz ProMotion clock qualifies for interpolation', () => {
  for (const factor of ['hz', 'target']) {
    const plan = displayPlan(118.7, false, factor);
    assert.ok(plan.interpolation_allowed, factor);
    assert.ok(Math.abs(plan.output_hz - 118.7) < 0.1);
  }
  assert.equal(displayPlan(75, false).state, 'no_two_x_display');
});

test('full refresh can schedule 240 fps on a 240 Hz clock', () => {
  assert.equal(displayPlan(240, true).output_hz, 240);
});

test('the bundled pacer schedules every eighth of a native 30 fps pair', () => {
  const pacer = new FhPacer({mode:{factor:8}, delayFloorMs:160, queueCapacity:64, limitToDisplay:false});
  const phases = new Set();
  try {
    for (let tick = 0; tick < 240 * 4; tick++) {
      const now = tick * 1000 / 240;
      for (const stage of ['pair', 'mid', 'present']) pacer.costSample(now, stage, 0.05);
      const requests = tick % 8 === 0 ? pacer.sourceFrame(now, {
        id:(tick / 8) % 16, ptsMs:now, kind:'motion', motion:1, skipped:0,
      }) : [];
      for (const r of [...requests, ...pacer.tick(now).generate]) {
        if (tick >= 240) phases.add(r.t);
        pacer.generated(now, r.id, r.id);
      }
    }
    assert.equal(pacer.factor(), 8);
    assert.deepEqual([...phases].sort(), [1,2,3,4,5,6,7].map(k => k / 8));
  } finally { pacer.free(); }
});

test('the Mac HDR anchor shares the isolated control layer and disappears on stop', async t => {
  const element = () => ({
    style: { setProperty() {} },
    appendChild(child) { child.parentNode = this; this.last = child; },
    addEventListener() {},
    attachShadow({ mode }) { assert.equal(mode, 'closed'); return Object.assign(element(), { host: this }); },
    getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 }; },
  });
  const parent = element(), fullscreen = element();
  parent.insertBefore = child => { child.parentElement = parent; };
  const page = { createElement: element, body: parent, fullscreenElement: null };
  for (const [key, value] of Object.entries({ document: page, navigator: { platform: 'MacIntel' }, innerWidth: 640,
    innerHeight: 360, devicePixelRatio: 1, getComputedStyle: () => ({ objectFit: 'fill', transform: 'none', scale: 'none', rotate: 'none', translate: 'none' }) })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { delete globalThis[key]; });
  }
  const { Overlay } = await import('../extension/src/overlay.js');
  const { uiLayer } = await import('../extension/src/ui/layer.js');
  const overlay = new Overlay({ log() {} });
  const video = Object.assign(element(), { isConnected: true, parentElement: parent, videoWidth: 640, videoHeight: 360 });
  overlay.ensure();
  const layout = macHdr => overlay.position(video, null, { needsCanvas: true, macHdr });
  layout(true);
  overlay.reveal();
  layout(true);
  const layer = uiLayer(), anchor = layer.last;
  assert.match(anchor.style.cssText, /backdrop-filter:blur\(1px\)/);
  assert.equal(anchor.style.display, 'block');
  page.fullscreenElement = fullscreen;
  assert.equal(uiLayer().host.parentNode, fullscreen);
  layout(false);
  assert.equal(anchor.style.display, 'none');
  layout(true);
  overlay.hideInstant();
  assert.equal(anchor.style.display, 'none');
});

test('a restart that takes longer than the fade of the stopped canvas keeps its canvas', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Overlay } = await import('../extension/src/overlay.js');
  const overlay = new Overlay({ log() {} });
  overlay.canvas = { style: {} };
  overlay.fadeOut(() => true);
  overlay.canvas = { style: {} };
  overlay.show();
  t.mock.timers.tick(1000);
  assert.equal(overlay.canvas.style.display, 'block');
  overlay.fadeOut(() => true);
  t.mock.timers.tick(1000);
  assert.equal(overlay.canvas.style.display, 'none');
});

test('the first HDR frame on the video track ends the preparing state', () => {
  const player = Object.create(Player.prototype);
  let preparing = true, visible = false;
  Object.defineProperty(player, 'nativeHdrTrack', { value: true });
  Object.assign(player, { settings: { cfg: {} }, presenter: {}, stream: null, stats: { presents: 0, fpsWin: [] },
    hooks: { splitX: () => 0.5 }, wantsUpscale: () => false, preparing(on) { preparing = on; },
    overlay: { fitSupported: true, get visible() { return visible; }, reveal() { visible = true; return true; } } });
  assert.equal(player.present({}, 0), true);
  assert.equal(preparing, false);
});

test('holding the frame rate keeps 120 Hz where the default budget steps down', () => {
  const plan = holdRate => {
    const player = Object.assign(Object.create(Player.prototype), {
      settings: { cfg: { factor: 'hz', holdRate, motionAdaptive: false } }, backend: { kind: 'webgpu', timestamps: true, sessionOptions: () => ({}) } });
    const pacer = new FhPacer(player.pacerOptions());
    let frame = 0, output = 0;
    try {
      for (let tick = 0; tick < 1200; tick++) {
        const now = tick * 1000 / 120;
        for (const [stage, ms] of [['pair', 34], ['mid', 0.6], ['present', 0.5]]) pacer.costSample(now, stage, ms);
        if (now >= frame * 40) {
          const requests = pacer.sourceFrame(now, { id: frame % 20, ptsMs: frame * 40, kind: 'motion', motion: 1, skipped: 0 });
          for (const request of requests) pacer.generated(now, request.id, output++);
          for (const request of pacer.pairReady(now)) pacer.generated(now, request.id, output++);
          frame++;
        }
        for (const request of pacer.tick(now).generate) pacer.generated(now, request.id, output++);
      }
      return pacer.report().plan;
    } finally { pacer.free(); }
  };
  assert.ok(plan(false).output_hz < 60, `default ${plan(false).output_hz}`);
  assert.ok(plan(true).output_hz > 116, `held ${plan(true).output_hz}`);
  assert.notEqual(plan(true).clamp, 'gpu');
});
