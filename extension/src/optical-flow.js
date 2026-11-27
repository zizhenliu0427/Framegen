import { flowShader, flowTileStride } from './flow-shader.js';
import { flowShader as previousFlowShader } from './previous-flow-shader.js';
import { FlowPyramid as PreviousFlowPyramid } from './previous-flow-pyramid.js';
import { FlowPyramid } from './flow-pyramid.js';
import { FlowInpaint } from './flow-inpaint.js';
import { FlowRefinement } from './flow-refinement.js';

const currentKernels = new WeakMap();
const legacyKernels = new WeakMap();
const bindings = [[0, 1, 2, 3], [0, 2, 3, 4, 8, 12, 13], [0, 1, 2, 3, 4, 5], [0, 1, 2, 5, 9],
  [0, 1, 2, 7, 10, 11], [0, 1, 2, 5, 6, 7, 10, 11, 14]];

function pipelinesFor(device, legacy) {
  const kernels = legacy ? legacyKernels : currentKernels;
  if (!kernels.has(device)) {
    const module = device.createShaderModule({ label: legacy ? 'Framegen legacy flow' : 'Framegen optical flow',
      code: legacy ? previousFlowShader : flowShader });
    const stages = ['prepare', 'estimate', 'filterVectors', ...(legacy ? [] : ['densify', 'project']), 'interpolate'];
    const pipeline = entryPoint => device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } });
    kernels.set(device, { stages: stages.map(pipeline), exposure: legacy ? null : pipeline('measureExposure') });
  }
  return kernels.get(device);
}

export class OpticalFlowStream {
  constructor(device, inputStream, { width, height, fgMethod }) {
    this.device = device;
    this.input = inputStream;
    const legacy = fgMethod === 'flowLegacy';
    const compiled = pipelinesFor(device, legacy);
    this.pipelines = compiled.stages;
    this.exposurePipeline = compiled.exposure;
    this.bindings = legacy ? [bindings[0], [0, 3, 4, 8], [0, 3, 4, 5], [0, 1, 2, 5, 6, 7]] : bindings;
    this.size = [width, height];
    const half = this.size.map(n => Math.ceil(n / 2));
    const tiles = half.map(n => Math.ceil(n / (legacy ? 8 : flowTileStride)));
    this.groups = [half, tiles, tiles, ...(legacy ? [] : [half, half]), this.size].map(([w, h], i) =>
      [Math.ceil(w / 8), Math.ceil(h / 8), [1, 2, 4].includes(i) ? 2 : 1]);
    this.firstRenderStage = legacy ? 3 : 4;
    const storage = size => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.buffers = [storage(half[0] * half[1] * 8), storage(tiles[0] * tiles[1] * 16),
      storage(tiles[0] * tiles[1] * 16)];
    this.phase = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.phaseValue = new Float32Array(1);
    this.resources = [null, null, device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
      ...this.buffers.map(buffer => ({ buffer })), null, { buffer: this.phase }];
    if (legacy) {
      this.pyramid = new PreviousFlowPyramid(device, half, this.buffers[0]);
      this.resources.push({ buffer: this.pyramid.seed });
    } else {
      this.inpaint = new FlowInpaint(device, width, height);
      this.refine = new FlowRefinement(device, half);
      const fieldDescriptor = { size: half, format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC };
      this.dense = device.createTexture(fieldDescriptor);
      this.history = device.createTexture(fieldDescriptor);
      this.historyScale = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.exposure = storage(16);
      const view = this.dense.createView();
      const historyView = this.history.createView();
      this.fields = new Map([[view, this.dense], [historyView, this.history]]);
      this.pyramid = new FlowPyramid(device, half, this.buffers[0], [view, historyView], this.historyScale);
      this.projected = device.createBuffer({ size: half[0] * half[1] * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.resources.push({ buffer: this.pyramid.seed }, view, view, { buffer: this.projected },
        historyView, { buffer: this.historyScale }, { buffer: this.exposure });
    }
    this.outputs = [];
    this.generated = 0;
    this.reset();
    this.addOutput();
  }

  reset() {
    this.input.reset();
    this.previous = -1;
    this.latest = -1;
    this.pts = null;
    this.pairDuration = 0;
    this.continuous = true;
  }

  nextInput(inUse) { return this.input.nextInput([...inUse, ...[this.previous, this.latest].filter(i => i >= 0)]); }
  addInput() { return this.input.addInput(); }
  inputTexture(slot) { return this.input.inputTexture(slot); }
  classify(a, b) { return this.input.classify(a, b); }
  outputTexture(slot) { return this.outputs[slot]; }
  addOutput() {
    const texture = this.device.createTexture({ size: this.size, format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
    return this.outputs.push(texture) - 1;
  }

  dispatch(first, last, timed, output) {
    const d = this.device;
    const encoder = d.createCommandEncoder();
    if (this.projected && first === this.firstRenderStage) encoder.clearBuffer(this.projected);
    const query = timed && d.features.has('timestamp-query') && d.createQuerySet({ type: 'timestamp', count: 2 });
    const timeFill = query && output && this.inpaint;
    for (let i = first; i <= last; i++) {
      const pipe = this.pipelines[i];
      const group = d.createBindGroup({ layout: pipe.getBindGroupLayout(0),
        entries: this.bindings[i].map(binding => ({ binding, resource: this.resources[binding] })) });
      const refinePair = i === last && !output && this.refine;
      const end = i === last && !timeFill && !refinePair;
      const timestampWrites = query && (i === first || end) ? { querySet: query,
        ...(i === first && { beginningOfPassWriteIndex: 0 }), ...(end && { endOfPassWriteIndex: 1 }) } : undefined;
      const pass = encoder.beginComputePass({ timestampWrites });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(...this.groups[i]);
      pass.end();
      if (i === 0 && this.exposurePipeline) {
        const group = d.createBindGroup({ layout: this.exposurePipeline.getBindGroupLayout(0),
          entries: [0, 1, 14].map(binding => ({ binding, resource: this.resources[binding] })) });
        const exposurePass = encoder.beginComputePass();
        exposurePass.setPipeline(this.exposurePipeline);
        exposurePass.setBindGroup(0, group);
        exposurePass.dispatchWorkgroups(1);
        exposurePass.end();
      }
      if (i === 0) this.pyramid?.encode(encoder, this.resources[12]);
      if (refinePair) this.refine.encode(encoder, ...this.resources.slice(0, 3), this.resources[10],
        query ? { querySet: query, endOfPassWriteIndex: 1 } : undefined);
    }
    if (output) this.inpaint?.encode(encoder, output, timeFill ? { querySet: query, endOfPassWriteIndex: 1 } : undefined);
    if (!query) {
      d.queue.submit([encoder.finish()]);
      return null;
    }
    const result = d.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const read = d.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.resolveQuerySet(query, 0, 2, result, 0);
    encoder.copyBufferToBuffer(result, 0, read, 0, 16);
    d.queue.submit([encoder.finish()]);
    return read.mapAsync(GPUMapMode.READ).then(() => {
      const [start, end] = new BigUint64Array(read.getMappedRange());
      return Number(end - start) / 1e6;
    }).finally(() => { read.destroy(); result.destroy(); query.destroy(); });
  }

  push(slot, pts, timed = false) {
    const duration = this.pts === null ? 0 : pts - this.pts;
    this.pts = pts;
    this.previous = this.latest;
    this.latest = slot;
    if (this.previous < 0) return { cost: null };
    if (this.history) {
      const scale = duration / this.pairDuration;
      const valid = this.continuous && duration > 0 && duration < 250 && scale >= 0.5 && scale <= 2;
      this.device.queue.writeBuffer(this.historyScale, 0, new Float32Array([valid ? scale : 0]));
      this.pairDuration = this.continuous ? duration : 0;
      this.continuous = true;
      const prior = this.resources[10];
      this.resources[9] = this.resources[10] = this.resources[12];
      this.resources[12] = prior;
    }
    this.resources[0] = this.inputTexture(this.previous).createView();
    this.resources[1] = this.inputTexture(slot).createView();
    return { cost: this.dispatch(0, this.firstRenderStage - 1, timed) };
  }
  pushTimed(slot, pts) { return this.push(slot, pts, true); }

  render(t, out, timed) {
    if (this.previous < 0) return { written: false, cost: null };
    const output = this.outputTexture(out);
    this.resources[6] = this.inpaint?.view || output.createView();
    this.phaseValue[0] = t;
    this.device.queue.writeBuffer(this.phase, 0, this.phaseValue);
    const renderStage = this.pipelines.length - 1;
    const cost = this.dispatch(this.firstRenderStage, renderStage, timed, output);
    this.generated++;
    return { written: true, cost };
  }
  motionState() {
    return { first: this.resources[0], last: this.resources[1], field: this.resources[10],
      fieldTexture: this.fields.get(this.resources[10]), cleanFlow: this.buffers[2], exposure: this.exposure };
  }
  generate(t, out) { return this.render(t, out, false).written; }
  generateTimed(t, out) { return this.render(t, out, true); }
  report() {
    return { inputs: this.input.report().inputs, outputs: this.outputs.length, flowGenerated: this.generated };
  }
  free() {
    this.pyramid?.destroy();
    this.dense?.destroy();
    this.history?.destroy();
    this.historyScale?.destroy();
    this.exposure?.destroy();
    this.projected?.destroy();
    this.inpaint?.destroy();
    this.refine?.destroy();
    for (const resource of [...this.buffers, this.phase, ...this.outputs]) resource.destroy();
    this.input.free();
  }
}
