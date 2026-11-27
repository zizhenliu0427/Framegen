import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FhPacer, initSync } from '../extension/engine/flyhigh_web.js';
import { HdrStream } from '../extension/src/hdr-stream.js';

globalThis.chrome = {runtime:{getURL:path => path}};
const { Player } = await import('../extension/src/player.js');
initSync({module:readFileSync(new URL('../extension/engine/flyhigh_web_bg.wasm', import.meta.url))});

test('the display pacer presents quantized 30 fps originals in order on a 240 Hz grid', () => {
  const player = new Player({settings:{cfg:{fg:true, factor:'hz'}}});
  player.spec = {fgMethod:'flyhigh'};
  const pacer = player.pacer = new FhPacer({mode:'display_hz', delayFloorMs:100, motionAdaptive:false});
  const outputPts = [], anchors = [];
  let prior = -Infinity, nextSource = 0, mids = 0;
  player.nextUiAt = player.hudAt = Infinity;
  player.stream = {report:() => ({outputs:20}), inputTexture:slot => player.sourceAnchors[slot].pts,
    outputTexture:slot => outputPts[slot]};
  player.costs = {generate(_, request, slot) {
    const pair = player.sourceAnchors[request.current];
    outputPts[slot] = pair.pts - (1 - request.t) * pair.span;
    return true;
  }};
  player.present = (pts, now, options) => {
    if (now >= 2000) {
      assert.ok(pts > prior, 'all submitted pictures move forward');
      if (options) anchors.push(pts);
      else mids++;
      prior = pts;
    }
    return true;
  };
  try {
    for (let tick = 0; tick < 2400; tick++) {
      const now = tick * 1000 / 240;
      for (const stage of ['pair', 'mid', 'present']) pacer.costSample(now, stage, 0.1);
      if (tick % 8 === 0) {
        const slot = nextSource++ % 32, pts = Math.round(now);
        const requests = pacer.sourceFrame(now, {id:slot, ptsMs:pts, kind:'motion', skipped:0});
        player.recordSourceAnchor(slot, pts);
        player.generate(now, requests);
        player.prev = slot;
      }
      player.tickBody(now);
    }
    assert.ok(Math.abs(pacer.report().plan.output_hz - 240) < 1e-6);
    assert.ok(anchors.length >= 239 && anchors.length <= 240);
    assert.ok(anchors.slice(1).every((pts, i) => pts - anchors[i] <= 67));
    assert.equal(anchors.length + mids, 1920);
  } finally { pacer.free(); }
});

test('only eligible display requests are resolved to their nearest original', () => {
  const player = new Player({settings:{cfg:{factor:'target'}}});
  const anchors = [], generated = [];
  player.spec = {fgMethod:'flyhigh'};
  player.stream = new HdrStream(null, null, {width:2, height:2, hdrTransfer:'pq'});
  player.generateNative = (_, request) => generated.push(request.id);
  let sourceHz = 30000 / 1001, outputHz = 240;
  player.pacer = {
    report:() => ({source_hz:sourceHz, plan:{output_hz:outputHz, interpolation_allowed:true}}),
    skipped:id => anchors.push(id),
  };
  function check(factor, method, span, rate = 1) {
    player.cfg.factor = factor;
    player.spec.fgMethod = method;
    player.video = {playbackRate:rate};
    player.recordSourceAnchor(0, 100);
    player.prev = 0;
    player.recordSourceAnchor(1, 100 + span);
    const requests = [{t:0.04}, {t:0.96}, {t:0.5}, {t:0.01, probe:true}, {t:0.99, retime:true},
      {t:0.04, previous:4}].map((r,id) => ({current:1, previous:0, id, ...r}));
    anchors.length = generated.length = 0;
    player.generate(0, requests);
    return anchors.slice();
  }
  assert.deepEqual(check('target', 'flyhigh', 34), [0, 1]);
  assert.deepEqual(generated, [2, 3, 4, 5]);
  assert.deepEqual(check('hz', 'flyhigh', 33), [0, 1]);
  assert.deepEqual(check('hz', 'flyhigh', 17), []);
  assert.deepEqual(check(4, 'flyhigh', 33), []);
  assert.deepEqual(check('auto', 'flyhigh', 33), []);
  assert.deepEqual(check('hz', 'flow', 33), []);
  sourceHz = 50;
  assert.deepEqual(check('hz', 'flyhigh', 20), []);
  sourceHz = 60;
  assert.deepEqual(check('hz', 'flyhigh', 33, 2), [0, 1]);
  player.resetSlots();
  assert.equal(player.sourceAnchors.length, 0);
  sourceHz = 31.25;
  outputHz = 250;
  player.video.playbackRate = 1;
  for (const slot of [0, 1, 2]) {
    player.recordSourceAnchor(slot, slot * 32);
    player.prev = slot;
  }
  anchors.length = 0;
  player.generate(0, [{id:10, previous:0, current:1, t:0.9375}, {id:11, previous:1, current:2, t:0.0625}]);
  assert.deepEqual(anchors, [10], 'equidistant ticks on either side must schedule the original only once');
});

test('HDR telemetry counts each submitted source picture once even if it is shown out of order', () => {
  const stream = new HdrStream(null, null, {width:2, height:2, hdrTransfer:'pq'});
  const a = {}, b = {};
  for (const picture of [a, b, a, b]) stream.didPresentSource(picture);
  stream.reset();
  stream.didPresentSource({});
  const report = stream.hdrReport();
  assert.equal(report.presentedHdrSources, 5);
  assert.equal(report.repeatedHdrSources, 2);
});
