import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const extension = fileURLToPath(new URL('../extension', import.meta.url));
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));

function modules(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...modules(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('every relative import in src resolves to a file', () => {
  for (const file of modules(join(extension, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:from\s+|import\()'(\.[^']+)'/g)) {
      assert.ok(existsSync(join(dirname(file), match[1])), `${file} imports a missing ${match[1]}`);
    }
  }
});

test('the content script loads the modules from web-accessible paths', () => {
  const resources = manifest.web_accessible_resources.flatMap(r => r.resources);
  for (const prefix of ['src/*', 'engine/*', 'engine-hdr/*', 'rt/*', 'assets/*']) assert.ok(resources.includes(prefix), prefix);
  const content = readFileSync(join(extension, 'content.js'), 'utf8');
  assert.match(content, /import\(chrome\.runtime\.getURL\('src\/main\.js'\)\)/);
  for (const url of readFileSync(join(extension, 'src/player.js'), 'utf8').matchAll(/url\('([^']+)'\)/g)) {
    assert.ok(existsSync(join(extension, url[1])), `player.js refers to a missing ${url[1]}`);
  }
});

test('the engine payload is the module, its adapters and two models', () => {
  const names = readdirSync(join(extension, 'engine')).sort();
  assert.deepEqual(names, ['WEIGHTS_LICENSE.md', 'adapters.js', 'flyhigh_web.js', 'flyhigh_web_bg.wasm', 'flyhighfg2.bin',
    'flyhighfg2.json', 'flyhighfg2s.bin', 'flyhighfg2s.json', 'graph2.json', 'graph2s.json']);
  const wasm = readFileSync(join(extension, 'engine/flyhigh_web_bg.wasm'));
  assert.deepEqual([...wasm.subarray(0, 4)], [0, 0x61, 0x73, 0x6d]);
  for (const [stem, model, format] of [['flyhighfg2', 'FlyHighFG2', 3], ['flyhighfg2s', 'FlyHighFG2s', 2]]) {
    const manifestJson = JSON.parse(readFileSync(join(extension, `engine/${stem}.json`), 'utf8'));
    assert.equal(manifestJson.meta.model, model);
    assert.equal(manifestJson.meta.format_version ?? 1, format);
    let end = 0;
    for (const t of Object.values(manifestJson.tensors)) end = Math.max(end, t.offset + t.shape.reduce((a, b) => a * b, 1));
    assert.equal(statSync(join(extension, `engine/${stem}.bin`)).size, end * 2);
  }
  assert.match(readFileSync(join(extension, 'engine/flyhigh_web.js'), 'utf8'), /class FhPacer|FhPacer/);
});

test('the HDR engine payload is the patched module and its model', () => {
  const dir = join(extension, 'engine-hdr');
  assert.deepEqual(readdirSync(dir).sort(), ['WEIGHTS_LICENSE.md', 'flyhigh_web.js', 'flyhigh_web_bg.wasm', 'flyhighfg.bin',
    'flyhighfg.json', 'graph.json']);
  const module = readFileSync(join(dir, 'flyhigh_web.js'), 'utf8');
  for (const name of ['motionMaps', 'prepareMotionMaps', 'enableStratifiedSampling']) assert.match(module, new RegExp(`${name}\\(`));
  const { tensors } = JSON.parse(readFileSync(join(dir, 'flyhighfg.json'), 'utf8'));
  let end = 0;
  for (const t of Object.values(tensors)) end = Math.max(end, t.offset + t.shape.reduce((a, b) => a * b, 1));
  assert.equal(statSync(join(dir, 'flyhighfg.bin')).size, end * 2);
});

test('the upscaler is self-contained: sr.js, its conv kernels and its weights', () => {
  assert.deepEqual(readdirSync(join(extension, 'rt')).sort(), ['conv.js', 'sr.js']);
  assert.match(readFileSync(join(extension, 'rt/sr.js'), 'utf8'), /from '\.\/conv\.js'/);
  assert.deepEqual(readdirSync(join(extension, 'assets')).sort(), ['hlg_ramp.mp4', 'pq_ramp.mp4', 'rt_sr.bin', 'rt_sr.json']);
});
