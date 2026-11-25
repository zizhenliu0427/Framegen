import { OpticalFlowStream } from '../../extension/src/optical-flow.js';

export async function verifyMotionPhases(device, fgMethod = 'flow') {
  const width = 319, height = 179, pitch = Math.ceil(width * 4 / 256) * 256;
  const inputs = Array.from({ length: 2 }, () => device.createTexture({ size: [width, height], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }));
  const stream = new OpticalFlowStream(device, { inputTexture: slot => inputs[slot], reset() {}, free() {} },
    { width, height, fgMethod });
  const readback = device.createBuffer({ size: pitch * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  function pixel(col, row, phase, channel) {
    const x = col - 12 * phase, y = row + 4 * phase;
    return Math.round(117 + 38 * Math.sin(x * 0.13 + channel) + 31 * Math.cos(y * 0.22 - channel) +
      27 * Math.sin((x + y) * 0.31) + 19 * Math.cos((2 * x - y) * 0.26));
  }
  function upload(slot, phase) {
    const data = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
      const pos = (row * width + col) * 4;
      for (let channel = 0; channel < 3; channel++) data[pos + channel] = pixel(col, row, phase, channel);
      data[pos + 3] = 255;
    }
    device.queue.writeTexture({ texture: inputs[slot] }, data, { bytesPerRow: width * 4 }, [width, height]);
  }
  async function evaluate(phase) {
    if (!stream.generate(phase, 0)) throw Error(`Missing phase ${phase}`);
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: stream.outputTexture(0) }, { buffer: readback, bytesPerRow: pitch }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const data = new Uint8Array(readback.getMappedRange());
    let square = 0, samples = 0, maximum = 0;
    const border = phase === 0 || phase === 1 ? 0 : 24;
    for (let row = border; row < height - border; row++) for (let col = border; col < width - border; col++) {
      for (let channel = 0; channel < 3; channel++) {
        const error = data[row * pitch + col * 4 + channel] - pixel(col, row, phase, channel);
        maximum = Math.max(maximum, Math.abs(error));
        square += error * error;
        samples++;
      }
    }
    readback.unmap();
    const rmse = Math.sqrt(square / samples);
    if (border ? fgMethod === 'flow' && rmse > 4 : maximum > 1) {
      throw Error(`Phase ${phase} failed (RMSE ${rmse}, max ${maximum})`);
    }
    return { phase, rmse, maximum };
  }
  try {
    upload(0, 0); upload(1, 1);
    stream.push(0, 0); stream.push(1, 40);
    const result = [];
    for (const phase of [0.75, 0.25, 1, 0, 0.5]) result.push(await evaluate(phase));
    stream.reset();
    stream.push(1, 5000);
    if (stream.generate(0.5, 0)) throw Error('A stale pair survived a seek');
    return result;
  } finally {
    readback.destroy();
    stream.free();
    for (const texture of inputs) texture.destroy();
  }
}
