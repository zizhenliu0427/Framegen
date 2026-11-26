import { glBackend, gpuBackend, hardwareWebGL } from './legacy-api-compare.mjs';

const scenes = ['park', 'ped', 'town', 'tree', 'rush'];
const phases = [0.25, 0.5, 0.75];

async function frame(context, scene, index) {
  const response = await fetch(`/frames/${scene}-${String(index).padStart(2, '0')}.png`);
  if (!response.ok) throw Error(`Missing ${scene} frame ${index}`);
  const image = await createImageBitmap(await response.blob());
  const { width, height } = context.canvas;
  try {
    context.drawImage(image, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  } finally { image.close(); }
}

async function syntheticScenes(context) {
  const {width, height} = context.canvas;
  const stills = await Promise.all(['town', 'ped'].map(async name => {
    const response = await fetch(`/frames/${name}-00.png`);
    if (!response.ok) throw Error(`Missing ${name} still`);
    return createImageBitmap(await response.blob());
  }));
  function read(scene, index) {
    const dx = scene === 'fade' ? 0 : 2 * index;
    const dy = scene === 'fade' ? 0 : index;
    context.drawImage(stills[0], 28 + dx, 18 + dy, width - 80, height - 56, 0, 0, width, height);
    context.save();
    if (scene === 'fade') {
      context.globalAlpha = index / 12;
      context.drawImage(stills[1], 0, 0, width, height);
    } else if (scene === 'layers') {
      const x = width / 3 + 9 * index;
      context.beginPath();
      context.ellipse(x, height / 2, width / 7, height / 3, 0.23, 0, Math.PI * 2);
      context.clip();
      context.drawImage(stills[1], x - width / 2, 0, width, height);
    } else {
      context.translate(7 * index, 0);
      context.strokeStyle = '#302822';
      for (let x = -120; x < width; x += 83) {
        context.lineWidth = 6;
        context.beginPath();
        context.moveTo(x, height);
        context.lineTo(x + 43, height / 2);
        context.lineTo(x + 13, 80);
        context.stroke();
        context.lineWidth = 2;
        context.beginPath();
        context.moveTo(x + 43, height / 2);
        context.lineTo(x + 80, 150);
        context.stroke();
      }
    }
    context.restore();
    return context.getImageData(0, 0, width, height).data;
  }
  return {read, close() { stills.forEach(image => image.close()); }};
}

function score(actual, truth, first, last, previous, priorTruth) {
  let fullSquared = 0, motionSquared = 0, motionChannels = 0, temporalAbs = 0;
  for (let p = 0; p < actual.length; p += 4) {
    const moving = Math.abs(first[p] - last[p]) + Math.abs(first[p+1] - last[p+1])
      + Math.abs(first[p+2] - last[p+2]) > 24;
    for (let c = p; c < p+3; c++) {
      const error = actual[c] - truth[c];
      fullSquared += error * error;
      if (moving) {
        motionSquared += error * error;
        motionChannels++;
        if (previous) temporalAbs += Math.abs(error - (previous[c] - priorTruth[c]));
      }
    }
  }
  return { fullSquared, channels:actual.length / 4 * 3, motionSquared, motionChannels,
    temporalAbs, temporalChannels:previous ? motionChannels : 0 };
}

function checkPixels(actual, reference, label) {
  let max = 0;
  for (let i = 0; i < actual.length; i++) max = Math.max(max, Math.abs(actual[i] - reference[i]));
  if (max > 1) throw Error(`${label} differs by ${max} channel levels`);
}

async function scoreScene(read, sourceFps, backends) {
  const { flowNew, legacy, trajectory } = backends;
  const previous = {}, scores = [];
  let priorTruth;
  let first = await read(0);
  flowNew.reset();
  flowNew.upload(0, first);
  flowNew.push(0, 0);
  for (let pair = 0; pair < 3; pair++) {
    const slot = (pair + 1) % 2;
    const last = await read(4 * (pair + 1));
    flowNew.upload(slot, last);
    flowNew.push(slot, (pair + 1) * 4 * 1000 / sourceFps);
    for (const backend of [trajectory, legacy]) {
      backend.upload(0, first);
      backend.upload(1, last);
      backend.estimateSlots(0, 1);
    }
    for (const backend of Object.values(backends)) backend.generate4x();
    for (const [i, phase] of phases.entries()) {
      const truth = await read(4 * pair + i + 1);
      const metrics = {};
      for (const [name, backend] of Object.entries(backends)) {
        const actual = await backend.read(i);
        metrics[name] = score(actual, truth, first, last, previous[name], priorTruth);
        previous[name] = actual;
      }
      if (pair === 0) {
        trajectory.generate(phase, i);
        checkPixels(await trajectory.read(i), previous.trajectory, 'single vs combined synthesis');
      }
      priorTruth = truth;
      scores.push({ pair, phase, metrics });
    }
    if (pair === 0) {
      for (const [phase, original] of [[0, first], [1, last]]) {
        trajectory.generate(phase, 0);
        checkPixels(await trajectory.read(0), original, `phase ${phase}`);
      }
    }
    first = last;
  }
  return scores;
}

async function timeScene(context, scene, backends) {
  const source = scene === 'static' ? 'town' : scene;
  const first = await frame(context, source, 4);
  const last = scene === 'static' ? first : await frame(context, source, 8);
  const names = ['legacy', 'trajectory'];
  const samples = {};
  for (const name of names) {
    const backend = backends[name];
    samples[name] = { full:[], synthesis:[], batch:[] };
    backend.upload(0, first);
    backend.upload(1, last);
    for (let i = 0; i < 6; i++) {
      backend.estimateSlots(0, 1);
      backend.generate4x();
    }
    await backend.wait();
  }
  for (let round = 0; round < 16; round++) {
    names.reverse();
    for (const name of names) {
      const backend = backends[name];
      for (const stage of ['full', 'synthesis', 'batch']) {
        const pairs = stage === 'batch' ? 4 : 1;
        const start = performance.now();
        for (let i = 0; i < pairs; i++) {
          if (stage !== 'synthesis') backend.estimateSlots(0, 1);
          backend.generate4x();
        }
        await backend.wait();
        samples[name][stage].push((performance.now() - start) / pairs);
      }
    }
  }
  return samples;
}

export async function run(sizes, log, { renderer:expected }) {
  const { gl, renderer } = hardwareWebGL(expected);
  const adapter = await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
  const gpuName = adapter && [adapter.info.vendor, adapter.info.architecture, adapter.info.description].join(' ');
  if (!gpuName?.toLowerCase().includes(expected.toLowerCase()) || adapter.info.isFallbackAdapter) {
    throw Error(`Expected hardware WebGPU matching ${expected}, got ${gpuName}`);
  }
  const device = await adapter.requestDevice();
  const results = [];
  try {
    for (const [width, height] of sizes) {
      device.pushErrorScope('validation');
      const context = new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently:true});
      const inputs = [null, null];
      const backends = { legacy:glBackend(gl, width, height, inputs, {legacyBlend:true}),
        trajectory:glBackend(gl, width, height, inputs) };
      const scores = {}, stressScores = {}, timings = {};
      try {
        if (width === 1920 && height === 1080) {
          const flowNew = gpuBackend(device, width, height, inputs, 'flow');
          try {
            const comparison = {...backends, flowNew};
            for (const scene of scenes) {
              const fps = ['ped', 'rush'].includes(scene) ? 25 : 50;
              scores[scene] = await scoreScene(i => frame(context, scene, i), fps, comparison);
            }
            const synthetic = await syntheticScenes(context);
            try {
              for (const scene of ['branches', 'layers', 'fade']) {
                stressScores[scene] = await scoreScene(i => synthetic.read(scene, i), 50, comparison);
              }
            } finally { synthetic.close(); }
          } finally { flowNew.free(); }
        }
        for (const scene of [...scenes, 'static']) timings[scene] = await timeScene(context, scene, backends);
        const error = await device.popErrorScope();
        if (error) throw Error(error.message);
        results.push({ width, height, scores, stressScores, timings });
        await log({ width, height, scoredScenes:Object.keys(scores).length });
      } finally { Object.values(backends).forEach(b => b.free()); }
    }
  } finally { device.destroy(); }
  return { renderer, webgpu:gpuName, userAgent:navigator.userAgent, results };
}
