import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const directory = resolve(process.argv[2] || '.bench/fsr31-reference');
const read = async file => JSON.parse(await readFile(file, 'utf8'));
const native = await read(join(directory, 'official', 'scores.json'));
const benchmark = await read(resolve(process.argv[3] || '.bench/flow-compare/results/scores.json'));
const nativePairs = new Map(native.map(row => [`${row.scene}/${row.frame}`, row]));
const cases = [];
const keys = new Set();

function add(row, official, suite) {
  const key = `${row.scene}/${row.frame}`;
  if (keys.has(key) || !official || !Number.isFinite(official.psnr) || !Number.isFinite(row.flow.psnr)) {
    throw Error(`Missing, duplicated or invalid reference for ${key}`);
  }
  keys.add(key);
  cases.push({ suite, scene: row.scene, frame: row.frame, fullGap: row.flow.psnr - official.psnr,
    motionGap: official.motionPsnr != null && row.flow.motionPsnr != null ? row.flow.motionPsnr - official.motionPsnr : null,
    direct: row.official?.flowToNative.psnr, temporal: row.official?.temporalFlow,
    nativeTemporal: row.official?.temporalNative, queueMs: row.flow.queueMs });
}

for (const row of benchmark.rows) add(row, nativePairs.get(`${row.scene}/${row.frame}`), 'Independent pairs');
if (benchmark.rows.length !== nativePairs.size) throw Error('Unmatched native pairs');
for (const suite of process.argv.slice(4)) {
  const folder = join(directory, suite);
  const [groups, report, sdk] = await Promise.all(['cases.json', 'results/scores.json', 'scores.json'].map(file => read(join(folder, file))));
  if (groups.length !== report.rows.length || groups.length !== sdk.length) throw Error(`Mismatched length in ${suite}`);
  for (const [index, row] of report.rows.entries()) {
    const group = groups[index];
    const ref = sdk[index];
    if (row.frame !== group.center || row.scene !== group.scene || ref.scene !== row.scene || ref.frame !== row.frame ||
        Math.abs(ref.psnr - row.official.target.psnr) > 0.02) throw Error(`Mismatched input or color at ${row.scene}/${row.frame}`);
    add(row, row.official.target, suite);
  }
}

function summarize(rows) {
  const values = key => rows.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
  const mean = key => {
    const series = values(key);
    return series.length ? series.reduce((total, value) => total + value, 0) / series.length : null;
  };
  const times = values('queueMs');
  const gaps = values('motionGap');
  return { frames: rows.length, motionFrames: gaps.length, fullGap: mean('fullGap'), motionGap: mean('motionGap'),
    worstMotionGap: gaps[0], motionWithinOneDbOrBetter: gaps.filter(value => value >= -1).length,
    direct: mean('direct'), temporal: mean('temporal'), nativeTemporal: mean('nativeTemporal'),
    temporalPairs: values('temporal').length, medianQueueMs: times[Math.floor(times.length / 2)],
    p95QueueMs: times[Math.floor(times.length * 0.95)] };
}

const scenes = [...new Set(cases.map(row => row.scene))];
console.log(JSON.stringify({ gpu: benchmark.gpu, total: summarize(cases),
  scenes: Object.fromEntries(scenes.map(scene => [scene, summarize(cases.filter(row => row.scene === scene))])) }, null, 2));
