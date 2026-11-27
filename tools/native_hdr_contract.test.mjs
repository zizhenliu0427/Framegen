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
