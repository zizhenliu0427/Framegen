import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FhPacer, initSync } from '../extension/engine/flyhigh_web.js';

initSync({ module: readFileSync(new URL('../extension/engine/flyhigh_web_bg.wasm', import.meta.url)) });

function displayPlan(hz, fillDisplay) {
  const pacer = new FhPacer({ mode: 'display_hz', fillDisplay, motionAdaptive: false });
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
    }
    return pacer.report().plan;
  } finally { pacer.free(); }
}

test('a 60 fps source on a 118.7 Hz ProMotion clock qualifies for interpolation', () => {
  const plan = displayPlan(118.7, false);
  assert.ok(plan.interpolation_allowed);
  assert.equal(plan.display.display_hz, 120);
  assert.ok(Math.abs(plan.output_hz - 118.7) < 0.1);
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
