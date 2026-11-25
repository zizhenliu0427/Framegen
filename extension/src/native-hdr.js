import { VideoSource } from '../engine/adapters.js';

const hdrCurves = { pq: { lut: null, state: 'idle' }, hlg: { lut: null, state: 'idle' } };
const HDR_RAMPS = { pq: 'assets/pq_ramp.mp4', hlg: 'assets/hlg_ramp.mp4' };

const PQ_M1 = 0.1593017578125, PQ_M2 = 78.84375;
const PQ_C1 = 0.8359375, PQ_C2 = 18.8515625, PQ_C3 = 18.6875;
const pqToNits = e => {
  const p = Math.pow(Math.max(e, 0), 1 / PQ_M2);
  return 10000 * Math.pow(Math.max(p - PQ_C1, 0) / (PQ_C2 - PQ_C3 * p), 1 / PQ_M1);
};
// HLG (BT.2100) on a neutral ramp: inverse OETF, then the 1000-nit reference
// display OOTF (system gamma 1.2). 75% signal lands on 203 nits (BT.2408).
const hlgToNits = e => {
  const a = 0.17883277, b = 0.28466892, c = 0.55991073;
  const scene = e <= 0.5 ? e * e / 3 : (Math.exp((e - c) / a) + b) / 12;
  return 1000 * Math.pow(Math.max(scene, 0), 1.2);
};
export const HDR_SIGNAL_TO_NITS = { pq: pqToNits, hlg: hlgToNits };
export function sourceTransfer(v) {
  try {
    const frame = new VideoFrame(v);
    const transfer = frame.colorSpace?.transfer || null;
    frame.close();
    return transfer === 'pq' || transfer === 'hlg' ? transfer : null;
  } catch { return undefined; }
}
async function measureHdrCurve(device, transfer, log) {
  const curve = hdrCurves[transfer];
  if (!curve || curve.state !== 'idle' || !device) return;
  curve.state = 'measuring';
  let objectUrl = null, tex = null, buf = null;
  try {
    // blob: URL keeps the probe video same-origin, so its pixels stay readable
    const blob = await (await fetch(chrome.runtime.getURL(HDR_RAMPS[transfer]))).blob();
    objectUrl = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = objectUrl;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ramp load timeout')), 4000);
      v.onloadeddata = () => { clearTimeout(timer); resolve(); };
      v.onerror = () => { clearTimeout(timer); reject(new Error('ramp decode failed')); };
    });
    // loadeddata alone is not enough on real sites (VideoFrame: "Invalid source
    // state"): seek to an explicit frame and wait until it is presentable
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      v.onseeked = () => { clearTimeout(timer); resolve(); };
      v.currentTime = 0.25;
    });
    if (sourceTransfer(v) !== transfer) throw new Error(`ramp not decoded as ${transfer}`);
    const w = v.videoWidth, h = v.videoHeight;
    tex = device.createTexture({ size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
    new VideoSource(device, { inputTexture: () => tex }).write(0, v);
    const bytesPerRow = Math.ceil(w * 4 / 256) * 256;
    buf = device.createBuffer({ size: bytesPerRow, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex, origin: [0, h >> 1] }, { buffer: buf, bytesPerRow }, [w, 1]);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const row = new Uint8Array(buf.getMappedRange().slice(0));
    buf.unmap();
    // ramp column x carries signal x/w; collect nits per observed 8-bit value
    const toNits = HDR_SIGNAL_TO_NITS[transfer];
    const sums = new Float64Array(256), counts = new Uint32Array(256);
    for (let x = 0; x < w; x++) {
      const k = row[x * 4 + 1]; // green: neutral ramp, least chroma-subsampling error
      sums[k] += toNits((x + 0.5) / w); counts[k]++;
    }
    const known = [];
    for (let k = 0; k < 256; k++) if (counts[k]) known.push([k, sums[k] / counts[k]]);
    if (known.length < 16) throw new Error('ramp too flat: ' + known.length + ' levels');
    const lut = new Float32Array(256);
    for (let k = 0, j = 0; k < 256; k++) {
      while (j < known.length - 1 && known[j + 1][0] <= k) j++;
      const [k0, n0] = known[j], [k1, n1] = known[Math.min(j + 1, known.length - 1)];
      lut[k] = k <= k0 ? (k0 === known[0][0] ? n0 * k / Math.max(1, k0) : n0)
        : k1 === k0 ? n0 : n0 + (n1 - n0) * (k - k0) / (k1 - k0);
    }
    for (let k = 1; k < 256; k++) lut[k] = Math.max(lut[k], lut[k - 1]); // monotonic
    // smooth in log-nits (+-2 levels): a jagged LUT turns the 1-level wobble of
    // interpolated pixels into uneven brightness jumps (flicker in dense detail)
    const logs = Array.from(lut, n => Math.log(Math.max(n, 0.005)));
    for (let k = 2; k < 254; k++) {
      lut[k] = Math.exp((logs[k - 2] + logs[k - 1] + logs[k] + logs[k + 1] + logs[k + 2]) / 5);
    }
    for (let k = 1; k < 256; k++) lut[k] = Math.max(lut[k], lut[k - 1]);
    curve.lut = lut;
    curve.state = 'ready';
    log('native HDR curve measured', transfer, known.length, 'levels; value->nits',
      [16, 64, 128, 192, 255].map(k => `${k}:${lut[k].toFixed(1)}`).join(' '));
  } catch (e) {
    curve.state = 'failed';
    log('native HDR curve measurement failed', transfer, '- falling back to original video', e);
  } finally {
    if (buf) buf.destroy();
    if (tex) tex.destroy();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export function calibratedCurve(device, transfer, log) {
  const curve = hdrCurves[transfer];
  curve.pending ??= measureHdrCurve(device, transfer, log);
  return curve.pending.then(() => curve.lut);
}

export function nativeFragment({ transfer, gain, mode, lut: hdrLut }) {
  const hdrWhite = (transfer === 'pq' ? 150 : 203) / gain;
  const hdrPeak = 1000;
  const lutNits = transfer !== 'pq' ? hdrLut : Array.from(hdrLut, n => {
    const knee = hdrPeak / 2;
    return n <= knee ? n : knee + (hdrPeak - knee) * (1 - Math.exp(-(n - knee) / (hdrPeak - knee)));
  });
  const functions = `
  var<private> HDR_LUT: array<f32, 256> = array<f32, 256>(${Array.from(lutNits, n => (n / hdrWhite).toFixed(5)).join(', ')});
  fn lutLin(x: f32) -> f32 {
    let p = clamp(x, 0.0, 1.0) * 255.0;
    let i = u32(floor(p));
    let j = min(i + 1u, 255u);
    return mix(HDR_LUT[i], HDR_LUT[j], p - floor(p));
  }
  fn nativeLin(c: vec3<f32>) -> vec3<f32> {
    // per channel: luminance-only mapping (keeping Chrome's chroma) looked washed out
    return vec3(lutLin(c.r), lutLin(c.g), lutLin(c.b));
  }
  // 'fix': the real nits, but highlights only ever compressed (smooth shoulder from
  // 0.8 up to 4x SDR white). Squashing into SDR and re-expanding with the SDR ITM
  // banded and blew out highlights, because the few top 8-bit steps got stretched.
  // (A local gain map cut detail flicker but aliased into a grid and cost ~7ms.)
  fn gentleHdr(lin: vec3<f32>) -> vec3<f32> {
    let y = max(lin.r, max(lin.g, lin.b));
    if (y <= 0.8) { return lin; }
    let peak = 4.0;
    let mapped = 0.8 + (peak - 0.8) * (1.0 - exp(-(y - 0.8) / (peak - 0.8)));
    return lin * (mapped / y);
  }`;
  return functions + `
@fragment fn fs(v: VOut) -> @location(0) vec4<f32> {
  let lin = min(nativeLin(grade(sampleColor(v.uv))), vec3(49.0));
  return vec4(pow(${mode === 'fix' ? 'gentleHdr(lin)' : 'lin'}, vec3(1.0 / 2.2)), 1.0);
}`;
}
