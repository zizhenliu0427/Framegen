import assert from 'node:assert/strict';
import test from 'node:test';
import { Profiles } from '../extension/src/profiles.js';

globalThis.chrome = { runtime: { getURL: path => path } };
const { Player } = await import('../extension/src/player.js');

function fixture(duplicateFrames = 'auto', anime = true) {
  const frames = [];
  const pushed = [];
  const streamPts = [];
  const slots = [];
  const overlay = { fitSupported: true, visible: true, sourceWidth: 320, sourceHeight: 180 };
  const player = new Player({ settings: { cfg: { fg: true, duplicateFrames, anime } }, overlay });
  Object.assign(player, {
    video: { videoWidth: 320, videoHeight: 180 }, backend: { nudge: { wrap: promise => promise } },
    running: true, interpolationReady: true, spec: { filterDuplicates: duplicateFrames !== 'off', anime },
    armVideoFrames() {}, ensureStream() {}, poolDimsNow: () => [320, 180],
    pacer: { sourceFrame: (_, frame) => { frames.push({ ...frame, value: slots[frame.id] }); return []; }, delayMs: () => 40 },
    stream: {
      nextInput: () => slots.length,
      classify(prev, slot) {
        const diff = Math.abs(slots[prev] - slots[slot]);
        return { kind: diff > 50 ? 'cut' : 'motion', mean: diff / 255, max: diff / 255 };
      },
    },
    source: { write(slot, video) { slots[slot] = video.value; } },
    costs: { push(_, slot, pts) { pushed.push(slots[slot]); streamPts.push(pts); return {}; } },
  });
  const feed = async (ordinal, value, hz = 60, mediaTime = (ordinal - 1) / hz) => {
    player.video.value = value;
    await player.onVideoFrame({ presentedFrames: ordinal, mediaTime }, player.epoch);
  };
  return { frames, pushed, streamPts, feed, player };
}

test('duplicated 59.94 and 60 fps video supplies the stream and pacer with moving pairs at the original PTS', async () => {
  for (const hz of [60, 60000 / 1001]) {
    for (const anime of [true, false]) {
      const { feed, frames, pushed } = fixture('auto', anime);
      for (let i = 1; i <= 50; i++) await feed(i, Math.floor((i - 1) / 2), hz);
      assert.deepEqual(frames.map(f => f.value), pushed);
      assert.deepEqual(pushed.slice(-12), Array.from({ length: 12 }, (_, i) => i + 13));
      for (const [i, frame] of frames.entries()) {
        if (frame.value < 13) continue;
        assert.ok(Math.abs(frame.ptsMs - frames[i - 1].ptsMs - 2000 / hz) < 1e-8);
        assert.equal(frame.kind, 'motion');
        assert.equal(frame.skipped, 0);
      }
      await feed(51, 150, hz);
      assert.equal(frames.at(-1).kind, 'cut');
      for (let i = 52; i <= 70; i++) await feed(i, i + 99, hz);
      assert.deepEqual(pushed.slice(-19), Array.from({ length: 19 }, (_, i) => i + 151));
    }
  }
});

test('static scenes, native motion and disabled detection keep their original timing', async () => {
  for (const [mode, hz, value] of [
    ['auto', 60, () => 1], ['auto', 60, i => i], ['auto', 30, i => i],
    ['off', 60, i => i >> 1], ['first', 30, i => i], ['second', 24, i => i],
  ]) {
    const { feed, frames } = fixture(mode);
    for (let i = 1; i <= 32; i++) await feed(i, value(i), hz);
    assert.equal(frames.length, 32);
  }
});

test('forced phases retain opposite frames across missed callbacks and count only lost original frames', async () => {
  for (const [mode, parity] of [['first', 1], ['second', 0]]) {
    const { feed, frames } = fixture(mode);
    for (const i of [1, 2, 3, 4, 5, 8, 9, 10, 11]) await feed(i, i);
    const kept = frames.slice(1);
    assert.ok(kept.every(f => f.value % 2 === parity));
    assert.equal(kept.reduce((n, f) => n + f.skipped, 0), 1);
  }
});

test('auto mode needs fresh evidence after a seek or callback gap', async () => {
  const { feed, frames, player } = fixture();
  for (let i = 1; i <= 32; i++) await feed(i, Math.floor((i - 1) / 2));
  await feed(35, 17);
  await feed(36, 17);
  assert.deepEqual(frames.slice(-2).map(f => f.value), [17, 17]);
  assert.equal(frames.at(-2).skipped, 2);
  player.resetSlots();
  await feed(100, 9);
  await feed(101, 9);
  assert.deepEqual(frames.slice(-2).map(f => f.value), [9, 9]);
  assert.equal(Profiles.sanitizeSettings({}).duplicateFrames, 'auto');
});

test('auto recovers evenly timed source frames at integer and fractional repetition ratios', async () => {
  for (const [content, encoded] of [[20, 60], [24, 60], [40, 60], [48, 60], [50, 60],
    [20, 40], [24, 48], [24, 50], [48, 50], [40, 120], [50, 120], [24000 / 1001, 60000 / 1001]]) {
    const { feed, frames, streamPts } = fixture();
    for (let i = 0; i < 420; i++) await feed(i + 1, Math.floor(i * content / encoded + 1e-9), encoded);
    assert.deepEqual(streamPts, frames.map(f => f.ptsMs));
    const tail = frames.slice(-40);
    for (let i = 1; i < tail.length; i++) {
      const label = content + ' in ' + encoded;
      assert.equal(tail[i].value, tail[i - 1].value + 1, label);
      assert.ok(Math.abs(tail[i].ptsMs - tail[i - 1].ptsMs - 1000 / content) < 1e-7, label);
      assert.ok(Math.abs(tail[i].ptsMs - tail[i].value * 1000 / content) <= 1000 / encoded + 1e-7, label);
    }
  }
});

test('native VFR passes every original frame and timestamp through 20/24/40/48/50/30/60/30 transitions', async () => {
  const { feed, frames, streamPts } = fixture();
  const times = [];
  let time = 0;
  for (const rate of [20, 24, 40, 48, 50, 30, 60, 30]) {
    for (let i = 0; i < rate; i++) {
      times.push(time * 1000);
      await feed(times.length, times.length, rate, time);
      time += 1 / rate;
    }
  }
  assert.deepEqual(streamPts, times);
  assert.deepEqual(frames.map(f => f.ptsMs), times);
});

test('one 60 fps clip can switch from 24 to 60 to 30 to 50 without dropping a new picture', async () => {
  const { feed, frames } = fixture();
  let ordinal = 0, value = 0;
  for (const content of [24, 60, 30, 50]) {
    const first = frames.length;
    for (let i = 0; i < 120; i++) await feed(++ordinal, value + Math.floor(i * content / 60));
    const segment = frames.slice(first);
    assert.equal(new Set(segment.map(f => f.value)).size, 2 * content);
    if (content === 60) assert.equal(segment.length, 120);
    const last = segment.slice(-15);
    for (let i = 1; i < last.length; i++) assert.ok(Math.abs(last[i].ptsMs - last[i - 1].ptsMs - 1000 / content) < 1e-7);
    value += 2 * content;
  }
  assert.ok(frames.every((f, i) => i === 0 || f.ptsMs > frames[i - 1].ptsMs));
});
