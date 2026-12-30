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
    ['off', 60, i => i >> 1],
  ]) {
    const { feed, frames } = fixture(mode);
    for (let i = 1; i <= 32; i++) await feed(i, value(i), hz);
    assert.equal(frames.length, 32);
  }
});

test('old manual duplicate modes load as auto and an explicit off stays off', () => {
  for (const mode of ['first', 'second', 'auto', 'off']) {
    const settings = Profiles.sanitizeSettings({ duplicateFrames: mode });
    assert.equal(settings.duplicateFrames, mode === 'off' ? 'off' : 'auto');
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

test('a frame that arrives while the last one waits on the GPU is taken after it, and a newer one replaces it', async () => {
  const { player, frames, pushed } = fixture('off', false);
  const frame = (ordinal, value) => {
    player.video.value = value;
    return player.onVideoFrame({ presentedFrames: ordinal, mediaTime: (ordinal - 1) / 30 }, player.epoch);
  };
  await frame(1, 0);
  const classify = player.stream.classify;
  let release;
  player.stream.classify = (...args) => new Promise(resolve => { release = () => resolve(classify(...args)); });
  const second = frame(2, 1);
  await frame(3, 2);
  await frame(4, 3);
  assert.deepEqual(pushed, [0]);
  player.stream.classify = classify;
  release();
  await second;
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pushed, [0, 1, 3]);
  assert.deepEqual(frames.map(f => f.ptsMs), [0, 1000 / 30, 3000 / 30]);
  assert.equal(player.busyEpoch, null);
  assert.equal(player.waitingFrame, null);
});

test('a dark 30 fps recording doubled to 60 fps keeps its new pictures and drops their noisy repeats', async () => {
  for (const anime of [true, false]) {
    const { feed, frames } = fixture('auto', anime);
    // new pictures differ by 1.2 of 765, repeats by 0.05: both are under the fixed limits
    for (let i = 0; i < 200; i++) await feed(i + 1, (i >> 1) * 0.4 + (i & 1) * 0.0167);
    const tail = frames.slice(-60);
    for (let i = 1; i < tail.length; i++) {
      assert.ok(Math.abs(tail[i].ptsMs - tail[i - 1].ptsMs - 1000 / 30) < 1e-7);
      assert.equal(tail[i].kind, 'motion');
    }
  }
});

test('one missed callback keeps a known pattern, and the repeat stands in for a missed picture', async () => {
  for (const missed of [101, 102]) {
    const { feed, frames } = fixture();
    for (let i = 1; i <= 140; i++) if (i !== missed) await feed(i, (i - 1) >> 1);
    const tail = frames.slice(-50);
    for (let i = 1; i < tail.length; i++) {
      assert.equal(tail[i].value, tail[i - 1].value + 1);
      assert.ok(Math.abs(tail[i].ptsMs - tail[i - 1].ptsMs - 1000 / 30) < 1e-7);
      assert.equal(tail[i].skipped, 0);
    }
  }
});

test('a pattern that slips by one frame is found again within six frames without losing a picture', async () => {
  const { feed, frames } = fixture();
  for (let i = 0; i < 100; i++) await feed(i + 1, i >> 1);
  const slip = 100;
  for (let i = 0; i < 60; i++) await feed(slip + i + 1, 50 + ((i + 1) >> 1));
  assert.deepEqual([...new Set(frames.map(f => f.value))], Array.from({ length: 81 }, (_, i) => i));
  const late = frames.filter(f => f.ptsMs > (slip + 6) * 1000 / 60 - 1);
  for (let i = 1; i < late.length; i++) assert.ok(Math.abs(late[i].ptsMs - late[i - 1].ptsMs - 1000 / 30) < 1e-7);
});

test('a flash does not turn the slow pictures after it into repeats', async () => {
  const { feed, frames } = fixture();
  let value = 0;
  for (let i = 0; i < 200; i++) {
    if (!(i & 1)) value += i === 100 ? 40 : 0.4;
    await feed(i + 1, value);
  }
  const tail = frames.filter(f => f.ptsMs > 1000);
  for (let i = 1; i < tail.length; i++) assert.ok(Math.abs(tail[i].ptsMs - tail[i - 1].ptsMs - 1000 / 30) < 1e-7);
});

test('losing the pattern of a doubled 60 fps recording does not turn its pictures into cuts', async () => {
  const { feed, frames, player } = fixture();
  for (let i = 0; i < 100; i++) await feed(i + 1, i >> 1);
  assert.equal(player.slowSource, true);
  for (let i = 0; i < 60; i++) await feed(101 + i, 50 + ((i + 1) >> 1));
  assert.deepEqual(frames.slice(20).filter(f => f.kind !== 'motion'), []);
});
