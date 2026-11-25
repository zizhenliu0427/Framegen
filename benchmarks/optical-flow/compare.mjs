import { loadEngine } from '../../extension/src/engine.js';
import { pixelErrors } from '../../web/flyhigh_phase_bench.mjs';

import { OpticalFlowStream } from '../../extension/src/optical-flow.js';
import { verifyMotionPhases } from './phases.mjs';

async function makeFlow(device, width, height, fgMethod) {
  let inputs = [];
  const stream = new OpticalFlowStream(device, { inputTexture: slot => inputs[slot], reset() {}, free() {} },
    { width, height, fgMethod });
  const pitch = Math.ceil(width * 4 / 256) * 256;
  const readback = device.createBuffer({ size: pitch * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  return {
    async run(first, last, continuous, time) {
      await device.queue.onSubmittedWorkDone();
      if (!continuous) stream.reset();
      const firstSlot = continuous ? stream.latest : 0;
      const lastSlot = 1 - firstSlot;
      inputs[firstSlot] = first;
      inputs[lastSlot] = last;
      const startMs = performance.now();
      if (!continuous) stream.push(firstSlot, time - 1000 / 30);
      const pair = stream.pushTimed(lastSlot, time);
      const mid = stream.generateTimed(0.5, 0);
      if (!mid.written) throw Error('Optical flow did not generate a midpoint');
      await device.queue.onSubmittedWorkDone();
      const queueMs = performance.now() - startMs;
      const copy = device.createCommandEncoder();
      copy.copyTextureToBuffer({ texture: stream.outputTexture(0) }, { buffer: readback, bytesPerRow: pitch }, [width, height]);
      device.queue.submit([copy.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const padded = new Uint8Array(readback.getMappedRange()), pixels = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) pixels.set(padded.subarray(y * pitch, y * pitch + width * 4), y * width * 4);
      readback.unmap();
      const [pairMs, midMs] = await Promise.all([pair.cost, mid.cost]);
      const ms = pairMs != null && midMs != null ? pairMs + midMs : null;
      return { pixels, ms, queueMs };
    },
    destroy() {
      stream.free();
      readback.destroy();
    },
  };
}

function preview(width, height, frames, crop) {
  const side = Math.min(256, width, height);
  let best = -Infinity, left = 0, top = 0;
  for (let y = 0; y + side <= height; y += 64) for (let x = 0; x + side <= width; x += 64) {
    let motion = 0;
    for (let j = y; j < y + side; j += 8) for (let i = x; i < x + side; i += 8) {
      const k = 4 * (j * width + i);
      motion += frames.FSR
        ? Math.abs(frames.flow[k + 1] - frames.reference[k + 1]) - Math.abs(frames.FSR[k + 1] - frames.reference[k + 1])
        : Math.abs(frames.before[k + 1] - frames.after[k + 1]);
    }
    if (motion > best) { best = motion; left = x; top = y; }
  }
  const canvas = document.createElement('canvas');
  if (crop) [left, top] = crop;
  canvas.width = side * 3; canvas.height = side + 28;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#222'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'white'; ctx.font = '16px sans-serif';
  for (const [i, name] of ['reference', 'flow', frames.FSR ? 'FSR' : 'FlyHigh'].entries()) {
    const image = new ImageData(new Uint8ClampedArray(frames[name]), width, height);
    ctx.putImageData(image, i * side - left, 28 - top, left, top, side, side);
    ctx.fillText(name, i * side + 6, 20);
  }
  return canvas.toDataURL('image/png').split(',')[1];
}

function temporalError(current, previous, target, previousTarget, before, after) {
  let error = 0, channels = 0;
  for (let index = 0; index < target.length; index += 4) {
    const motion = Math.abs(before[index] - after[index]) + Math.abs(before[index + 1] - after[index + 1])
      + Math.abs(before[index + 2] - after[index + 2]);
    if (motion <= 48) continue;
    for (let channel = index; channel < index + 3; channel++) {
      error += Math.abs((current[channel] - target[channel]) - (previous[channel] - previousTarget[channel]));
    }
    channels += 3;
  }
  return channels ? error / channels : null;
}

export async function compare({ width, height, groups, read, savePreview, fgMethod = 'flow' }) {
  const engineUrl = file => new URL('../../extension/engine/' + file, import.meta.url).href;
  const backend = await loadEngine({ graph: engineUrl('graph.json'), manifest: engineUrl('flyhighfg.json'),
    weights: engineUrl('flyhighfg.bin') });
  const { device } = backend;
  let stream, flow;
  device.pushErrorScope('validation');
  try {
    await backend.loadModel();
    stream = backend.openStream({ width, height, res: 480, repair: 2, render: 'bicubic', guard: true, video: false });
    await backend.warmUp(stream);
    flow = await makeFlow(device, width, height, fgMethod);
    const rows = [];
    let previous = null;
    const worstGap = new Map();
    for (const group of groups) {
      const [before, reference, after] = await Promise.all(group.frames.map(read));
      stream.reset();
      const upload = (slot, pixels) => device.queue.writeTexture({ texture: stream.inputTexture(slot) }, pixels,
        { bytesPerRow: width * 4 }, [width, height]);
      const a = stream.nextInput([]); upload(a, before); stream.push(a, 0);
      const b = stream.nextInput([a]); upload(b, after);
      const runFlyHigh = async () => {
        await device.queue.onSubmittedWorkDone();
        const startMs = performance.now();
        const pair = stream.pushTimed(b, 1000 / 30);
        const generated = stream.generateTimed(0.5, 0);
        if (!generated.written) throw Error('FlyHigh did not write a midpoint');
        await device.queue.onSubmittedWorkDone();
        const queueMs = performance.now() - startMs;
        const [pixels, pairMs, timing] = await Promise.all([stream.readRgba(0), pair.cost, generated.timing]);
        return { pixels, queueMs, ms: pairMs != null && timing?.totalMs != null ? pairMs + timing.totalMs : null };
      };
      const continuous = previous?.scene === group.scene && previous.center + group.step === group.center;
      const runFlow = () => flow.run(stream.inputTexture(a), stream.inputTexture(b), continuous,
        (group.center + (group.step || 4) / 2) * 1000 / (group.sourceFps || 120));
      let fh, of;
      if (rows.length % 2) { fh = await runFlyHigh(); of = await runFlow(); }
      else { of = await runFlow(); fh = await runFlyHigh(); }
      if (group.preview && !group.native) await savePreview(group.scene, preview(width, height,
        { before, after, reference, flow: of.pixels, FlyHigh: fh.pixels }, group.crop));
      const score = pixels => pixelErrors(pixels, reference, before, after);
      const blend = before.map((v, i) => (v + after[i] + 1) >> 1);
      const flowScore = score(of.pixels);
      let official;
      if (group.native) {
        const native = await read(group.native);
        const nativeScore = score(native);
        const gap = (nativeScore.motionPsnr ?? nativeScore.psnr) - (flowScore.motionPsnr ?? flowScore.psnr);
        if (gap > (worstGap.get(group.scene) ?? -Infinity)) {
          worstGap.set(group.scene, gap);
          await savePreview(group.scene, preview(width, height, { before, after, reference, flow: of.pixels, FSR: native }, group.crop));
        }
        official = { target: nativeScore, flowToNative: pixelErrors(of.pixels, native, before, after) };
        if (previous?.scene === group.scene && previous.center + group.step === group.center) {
          official.temporalFlow = temporalError(of.pixels, previous.flow, reference, previous.target, before, after);
          official.temporalNative = temporalError(native, previous.native, reference, previous.target, before, after);
        }
        previous = { scene: group.scene, center: group.center, flow: of.pixels, target: reference, native };
      }
      rows.push({ scene: group.scene, frame: group.center, blend: score(blend), official,
        flow: { ...flowScore, ms: of.ms, queueMs: of.queueMs },
        flyhigh: { ...score(fh.pixels), ms: fh.ms, queueMs: fh.queueMs } });
    }
    const phases = await verifyMotionPhases(device, fgMethod);
    return { width, height, fgMethod, gpu: backend.name, precision: backend.class, phases, rows };
  } finally {
    const error = await device.popErrorScope();
    flow?.destroy(); stream?.free(); backend.free();
    if (error) throw Error(error.message);
  }
}
