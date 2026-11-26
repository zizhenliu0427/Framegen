import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Profiles } from '../extension/src/profiles.js';
import { WebGLFlowStream } from '../extension/src/webgl-player.js';

globalThis.chrome = {runtime:{getURL:path => path}};
const { Player } = await import('../extension/src/player.js');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('both menus select the same persisted WebGL mode and use the WebGL pipeline', () => {
  for (const file of ['../extension/options.html', '../extension/src/ui/controls.js']) {
    assert.match(read(file), /value="flowWebGL" data-i18n="flow_webgl"/);
  }
  const cfg = Profiles.sanitizeSettings({fgMethod:'flowWebGL'});
  const player = new Player({settings:{cfg}, hooks:{}});
  assert.equal(player.wantsWebGL, true);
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

test('GL estimates once per input pair and renders the requested phase using its own slots', () => {
  const stream = Object.create(WebGLFlowStream.prototype);
  const calls = [];
  Object.assign(stream, {inputs:['a','b','c'], outputs:['mid'], generated:0, flow:{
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
