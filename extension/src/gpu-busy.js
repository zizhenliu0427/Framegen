// macOS lowers the GPU clock while interpolation leaves the GPU idle between frames, until each pair takes too long.
// One GPU thread that never runs out of work holds the clock up; it sits on a device of its own, so it does not queue
// in front of the engine's work.
const SHADER = `
@group(0) @binding(0) var<storage, read_write> value: array<f32>;
@group(0) @binding(1) var<uniform> steps: vec4u;
@compute @workgroup_size(1) fn main() {
  var x = value[0] + 0.5;
  for (var i = 0u; i < steps.x; i++) { x = fract(sin(x) * 43.7 + f32(i) * 0.01); }
  value[0] = x;
}`;
export const GPU_BUSY_SUPPORTED = !!globalThis.navigator?.gpu
  && (globalThis.navigator.userAgentData?.platform === 'macOS' || /Mac/.test(globalThis.navigator.platform));
const IN_FLIGHT = 2;
const TARGET_MS = 12;
const MIN_STEPS = 1000;
const MAX_STEPS = 400000;

export class GpuBusy {
  constructor(wanted, { gpu = globalThis.navigator?.gpu, log = () => {} } = {}) {
    this.wanted = wanted;
    this.gpu = gpu;
    this.log = log;
    this.steps = 50000;
    this.inFlight = 0;
    this.rig = null;
    this.opening = null;
    this.failed = false;
  }

  poke() {
    if (this.failed || !this.gpu || !this.wanted()) return;
    if (this.rig) this.feed(this.rig);
    else this.opening ||= this.open();
  }

  async open() {
    const token = this.token = {};
    let device = null;
    try {
      const adapter = await this.gpu.requestAdapter({ powerPreference: 'high-performance' });
      device = await adapter.requestDevice();
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto',
        compute: { module: device.createShaderModule({ code: SHADER }), entryPoint: 'main' } });
      if (token !== this.token) { device.destroy(); return; }
      const value = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
      const steps = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const bindings = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: value } }, { binding: 1, resource: { buffer: steps } }] });
      const rig = { device, pipeline, steps, bindings };
      device.lost.then(() => { if (this.rig === rig) { this.rig = null; this.inFlight = 0; this.failed = true; } });
      this.rig = rig;
      this.opening = null;
      this.feed(rig);
    } catch (e) {
      device?.destroy();
      if (token !== this.token) return;
      this.opening = null;
      this.failed = true;
      this.log('gpu busy', e);
    }
  }

  feed(rig) {
    while (rig === this.rig && this.inFlight < IN_FLIGHT && this.wanted()) {
      const t0 = performance.now();
      const alone = this.inFlight === 0;
      this.inFlight++;
      rig.device.queue.writeBuffer(rig.steps, 0, new Uint32Array([this.steps, 0, 0, 0]));
      const encoder = rig.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(rig.pipeline);
      pass.setBindGroup(0, rig.bindings);
      pass.dispatchWorkgroups(1);
      pass.end();
      rig.device.queue.submit([encoder.finish()]);
      rig.device.queue.onSubmittedWorkDone().then(() => {
        if (rig !== this.rig) return;
        this.inFlight--;
        if (!alone) {
          const ratio = Math.min(1.25, Math.max(0.8, TARGET_MS / Math.max(0.1, performance.now() - t0)));
          this.steps = Math.round(Math.min(MAX_STEPS, Math.max(MIN_STEPS, this.steps * ratio)));
        }
        this.feed(rig);
      }, () => {});
    }
  }

  free() {
    this.token = null;
    this.opening = null;
    this.failed = false;
    this.inFlight = 0;
    const rig = this.rig;
    this.rig = null;
    rig?.device.destroy();
  }
}
