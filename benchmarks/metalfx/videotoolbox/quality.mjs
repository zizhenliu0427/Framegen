import {NativeStream} from '/extension/src/metalfx-player.js';
import {OpticalFlowStream} from '/extension/src/optical-flow.js';
const token = location.pathname.slice(1), width = 3840, height = 2160;
const send = async (path, body) => {
  const r = await fetch('/' + token + '/' + path, {method: 'POST', body});
  if (!r.ok) throw Error(path + ' ' + await r.text());
  return r;
};
const canvas = (w, h) =>
    new OffscreenCanvas(w, h).getContext('2d', {willReadFrequently: true, alpha: false});
const image = (ctx, bitmap) => {
  ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
  return ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
};
const webctx = canvas(width, height);
const rgb = async (scene, i) => {
  const r = await fetch('/frames/' + scene + '-' + String(i).padStart(2, '0') + '.png');
  if (!r.ok) throw Error(r.status);
  return createImageBitmap(await r.blob());
};
function score(out, truth, a, b) {
  let total = 0, motion = 0, count = 0;
  for (let i = 0; i < a.length; i += 4) {
    const mask =
        Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 48;
    let sq = 0;
    for (let c = i; c < i + 3; c++) {
      const d = out[c] - truth[c];
      sq += d * d;
    }
    total += sq;
    if (mask) {
      motion += sq;
      count += 3;
    }
  }
  return {total, motion, count, n: a.length / 4 * 3};
}
function flow(device, w, h) {
  const ctx = canvas(w, h), pitch = Math.ceil(w * 4 / 256) * 256;
  const inputs = [0, 1].map(() => device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  }));
  const stream = new OpticalFlowStream(
      device, {inputTexture: i => inputs[i], reset() {}, free() {}},
      {width: w, height: h, fgMethod: 'flow'});
  const buf =
      device.createBuffer({size: pitch * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  return {
    push(slot, bm, time) {
      device.queue.writeTexture(
          {texture: inputs[slot]}, image(ctx, bm).data, {bytesPerRow: w * 4}, [w, h]);
      stream.push(slot, time);
    },
    async render(t) {
      if (!stream.generate(t, 0)) throw Error('missing flow output');
      const en = device.createCommandEncoder();
      en.copyTextureToBuffer(
          {texture: stream.outputTexture(0)}, {buffer: buf, bytesPerRow: pitch}, [w, h]);
      device.queue.submit([en.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const data = new Uint8Array(buf.getMappedRange()), im = new ImageData(w, h);
      for (let y = 0; y < h; y++) im.data.set(data.subarray(y * pitch, y * pitch + w * 4), y * w * 4);
      buf.unmap();
      ctx.putImageData(im, 0, 0);
      return ctx.canvas;
    },
    free() {
      stream.free();
      inputs.forEach(x => x.destroy());
      buf.destroy();
    }
  };
}
function connect(name) {
  return {
    queue: Promise.resolve(),
    async send(msg) {
      return (await send('host/' + name, JSON.stringify(msg))).json();
    }
  };
}
function native(name, w, h) {
  const stream = new NativeStream(connect(name), {width: w, height: h});
  return {
    push(slot, bm, time) {
      const vf = new VideoFrame(bm, {timestamp: Math.round(time * 1000)});
      stream.write(slot, vf);
      vf.close();
      stream.push(slot);
    },
    prepare(a, b, dt, f) {
      stream.preparePair(a, b, dt, f);
    },
    async render(t, p, c) {
      if (!await stream.midpoint({previous: p, current: c, t}, 0)) throw Error('missing metal output');
      return stream.outputTexture(0);
    },
    free() {
      stream.free();
    }
  };
}

const panelW = 600, panelH = 324, gap = 8, pad = 16, top = 62, labelH = 30;
const view = canvas(2 * pad + 2 * panelW + gap, top + 2 * (panelH + labelH) + gap + 36);
const cropped = canvas(panelW, panelH);
const styles = ['120 fps 原片', 'Flow New', 'MetalFX', 'VideoToolbox'];
const colors = ['#f8fafb', '#92dccd', '#b5cfed', '#f7cc99'];
const sequence = [];
function setup(scene) {
  view.fillStyle = '#15191d';
  view.fillRect(0, 0, view.canvas.width, view.canvas.height);
  view.font = 'bold 25px sans-serif';
  view.fillStyle = '#fafafa';
  view.fillText(scene === 'Jockey' ? '赛马追拍' : '起跑闸门', pad, 32);
  view.font = '18px sans-serif';
  view.fillStyle = '#cfdae1';
  view.fillText('4K30 → 120　·　插帧短边 720p　·　1/8 速慢放', 170, 32);
  for (let q = 0; q < 4; q++) {
    const x = pad + (q % 2) * (panelW + gap), y = top + Math.floor(q / 2) * (panelH + labelH + gap);
    view.font = 'bold 21px sans-serif';
    view.fillStyle = colors[q];
    view.fillText(styles[q], x, y + 21);
  }
  view.font = '15px sans-serif';
  view.fillStyle = '#b4bec7';
  view.fillText(
      'Footage: Mercat, Viitanen & Vanne · UVG dataset (MMSys 2020), CC BY-NC · cropped for comparison',
      pad, view.canvas.height - 10);
}
async function display(scene, i, pictures) {
  const crop = scene === 'Jockey' ? [1670, 282, 1140, 616] : [830, 550, 1000, 540];
  for (let q = 0; q < 4; q++) {
    const im = pictures[q], sx = im.width / 3840, sy = im.height / 2160;
    cropped.drawImage(im, crop[0] * sx, crop[1] * sy, crop[2] * sx, crop[3] * sy, 0, 0, panelW, panelH);
    view.drawImage(
        cropped.canvas, pad + (q % 2) * (panelW + gap),
        top + Math.floor(q / 2) * (panelH + labelH + gap) + labelH);
  }
  await send('img/' + scene + '-' + String(i).padStart(2, '0'), await view.canvas.convertToBlob());
}
function temporalErrors(pixels, reference, prev, prevRef, a, b) {
  let sum = 0, n = 0;
  for (let y = 0; y < 2160; y += 4) {
    for (let x = 0; x < 3840; x += 4) {
      const j = 4 * (3840 * y + x);
      if (Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]) <= 48)
        continue;
      for (let k = j; k < j + 3; k++)
        sum += Math.abs((pixels[k] - reference[k]) - (prev[k] - prevRef[k]));
      n += 3;
    }
  }
  return {sum, n};
}
async function run() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter || adapter.info.vendor !== 'apple')
    throw Error('Apple GPU required');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  const vt = await connect('vt').send({op: 'probe'}), metal = await connect('metal').send({op: 'probe'});
  if (!vt.device.includes('VideoToolbox') || metal.device.includes('VideoToolbox'))
    throw Error('wrong device');
  for (const scene of ['Jockey', 'ReadySetGo']) {
    setup(scene);
    let first = await rgb(scene, 0), idx = 0;
    const methods = [flow(device, 1280, 720), native('metal', 1280, 720), native('vt', 1280, 720)];
    methods.forEach(m => m.push(idx, first, 0));
    await display(scene, 0, [first, first, first, first]);
    for (let i = 0; i < 36; i += 4) {
      let start = image(webctx, first).data;
      let end = await rgb(scene, i + 4), last = image(webctx, end).data;
      const dst = 1 - idx;
      for (const m of methods) {
        m.push(dst, end, (i + 4) * 1000 / 120);
        m.prepare?.(idx, dst, 1 / 30, 4);
      }
      let prev = [], prevRef;
      for (let f = 1; f <= 3; f++) {
        const ref = await rgb(scene, i + f), truth = image(webctx, ref).data;
        const outputs = [];
        for (let n = 0; n < methods.length; n++) {
          const out = await methods[n].render(f / 4, idx, dst);
          outputs.push(out);
          const pixels = image(webctx, out).data,
                row = {scene, i: i + f, method: styles[n + 1], ...score(pixels, truth, start, last)};
          if (prev[n]) row.time = temporalErrors(pixels, truth, prev[n], prevRef, start, last);
          prev[n] = pixels;
          sequence.push(row);
        }
        await display(scene, i + f, [ref, ...outputs]);
        prevRef = truth;
        ref.close();
      }
      await display(scene, i + 4, [end, end, end, end]);
      first.close();
      first = end;
      idx = dst;
    }
    first.close();
    methods.forEach(m => m.free());
    await send('progress', scene);
  }
  const err = await device.popErrorScope();
  if (err) throw Error(err.message);
  await send('done', JSON.stringify({methods: [adapter.info.vendor, metal, vt], rows: sequence}));
}
run().catch(e => send('fail', String(e) + ' ' + e.stack));
