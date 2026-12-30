import assert from 'node:assert/strict';
import test from 'node:test';

import { LOG_COLUMNS, LOG_PREFIX, PlaybackLog, expiredKeys, logCsv, logKeys } from '../extension/src/playback-log.js';

function rig() {
  const stored = {};
  let clock = 1_000_000;
  const storage = {
    get: async () => ({ ...stored }),
    set: async values => { Object.assign(stored, structuredClone(values)); },
    remove: async keys => { for (const key of keys) delete stored[key]; },
  };
  const log = new PlaybackLog({ storage, now: () => clock, session: 'test', allowed: true });
  return { stored, log, tick: ms => { clock += ms; } };
}
const entry = extra => ({ fps: 120, target_fps: 120, display_hz: 120, model: 'fg2', state: 'active', clamp: null, quality: 720, ...extra });
const rows = stored => logKeys(stored).flatMap(key => stored[key]);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('steady playback is sampled every five seconds; a model change, a clamp and a low rate are logged at once', async () => {
  const { stored, log, tick } = rig();
  for (let i = 0; i < 25; i++) { log.sample(entry()); tick(500); }
  log.sample(entry({ model: 'fg2s' })); tick(500);
  log.sample(entry({ model: 'fg2s', clamp: 'gpu', fps: 50 })); tick(500);
  log.sample(entry({ model: 'fg2s', clamp: 'gpu', fps: 50 })); tick(500);
  log.sample(entry({ model: 'fg2s' }));
  log.stop();
  await settle();
  assert.deepEqual(rows(stored).map(row => row.event), ['start', 'sample', 'sample', 'model', 'rate', 'low', 'rate+recovered', 'stop']);
});

test('chunks stay bounded, old ones go, and a second stop writes nothing', async () => {
  const { stored, log, tick } = rig();
  for (let i = 0; i < 300; i++) { log.sample(entry()); tick(5000); }
  log.stop();
  await settle();
  assert.equal(rows(stored).length, 301);
  assert.ok(Object.values(stored).every(chunk => chunk.length <= 120));
  const before = JSON.stringify(stored);
  log.stop();
  await settle();
  assert.equal(JSON.stringify(stored), before);
  const day = 24 * 3600 * 1000, keys = [1, ...Array.from({ length: 101 }, (_, i) => day + i)].map(t => `${LOG_PREFIX}${t}:a`);
  assert.deepEqual(expiredKeys(keys, day + 200), keys.slice(0, 2));
});

test('the export has one line per entry under the columns and leaves other stored values out', () => {
  const csv = logCsv({ fcTune: { secret: 1 }, [`${LOG_PREFIX}2:b`]: [{ time: 2000, event: 'stop', fps: 60 }], [`${LOG_PREFIX}1:a`]: [{ time: 1000, event: 'a,b', fps: 120 }] });
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], LOG_COLUMNS.join(','));
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,"a,b",120,/);
  assert.doesNotMatch(csv, /secret/);
});

test('a private window or failing storage logs nothing further', async () => {
  const calls = [];
  const storage = { get: async () => ({}), set: async () => { calls.push('set'); throw new Error('Extension context invalidated'); }, remove: async () => {} };
  const off = new PlaybackLog({ storage, allowed: false });
  off.sample(entry()); off.stop();
  assert.deepEqual(calls, []);
  const log = new PlaybackLog({ storage, allowed: true });
  log.sample(entry());
  await settle();
  log.stop();
  log.sample(entry()); log.stop();
  await settle();
  assert.deepEqual(calls, ['set']);
});
