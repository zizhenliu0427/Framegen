import { HdrStream } from './hdr-stream.js';
import { flowHdrShader } from './flow-shader.js';
import { FlowInpaint } from './flow-inpaint.js';
import { OpticalFlowStream } from './optical-flow.js';

const kernels = new WeakMap();

function pipelinesFor(device) {
  if (!kernels.has(device)) {
    const module = device.createShaderModule({label:'Framegen optical flow HDR', code:flowHdrShader});
    kernels.set(device, ['interpolateHdr', 'packHdr'].map(entryPoint =>
      device.createComputePipeline({layout:'auto', compute:{module, entryPoint}})));
  }
  return kernels.get(device);
}

export class FlowHdrStream extends HdrStream {
  constructor(backend, engine, spec) {
    const flow = new OpticalFlowStream(backend.device, engine, spec);
    super(backend.device, new backend.adapters.VideoSource(backend.device, flow), spec);
    this.flow = flow;
    engine.enableStratifiedSampling();
    [this.synthesis, this.packing] = pipelinesFor(this.device);
    const device = this.device, full = [spec.width, spec.height], half = full.map(side => side / 2);
    const texture = size => device.createTexture({size, format:'rgba16float',
      usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING});
    this.luma = new FlowInpaint(device, ...full, 'rgba16float');
    this.chroma = new FlowInpaint(device, ...half, 'rgba16float');
    this.lumaFilled = texture(full);
    this.chromaFilled = texture(half);
    this.filledViews = [this.lumaFilled.createView(), this.chromaFilled.createView()];
    this.snapshots = [];
    this.pushes = 0;
    this.outputCount = 0;
    this.generated = 0;
  }
  get continuous() { return this.flow.continuous; }
  set continuous(value) { this.flow.continuous = value; }
  nextInput(used) { return this.flow.nextInput([...used, ...this.reading]); }
  addInput() { return this.flow.addInput(); }
  addOutput() { return this.outputCount++; }
  classify(...args) { return this.flow.classify(...args); }
  push(slot, pts) { this.pushes++; return this.flow.push(slot, pts); }
  pushTimed(slot, pts) { this.pushes++; return this.flow.pushTimed(slot, pts); }
  report() {
    return {inputs:this.flow.report().inputs, outputs:this.outputCount, flowGenerated:this.generated, ...this.hdrReport()};
  }
  snapshot(state) {
    let snapshot = this.snapshots.find(s => s.key === this.pushes);
    if (!snapshot) {
      snapshot = this.snapshots.find(s => !s.users);
      if (!snapshot) {
        const device = this.device, source = state.fieldTexture;
        const buffer = size => device.createBuffer({size, usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
        const field = device.createTexture({size:[source.width, source.height], format:source.format,
          usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
        snapshot = {users:0, field, view:field.createView(),
          cleanFlow:buffer(state.cleanFlow.size), exposure:buffer(state.exposure.size)};
        this.snapshots.push(snapshot);
      }
      snapshot.key = this.pushes;
      const cmd = this.device.createCommandEncoder();
      cmd.copyTextureToTexture({texture:state.fieldTexture}, {texture:snapshot.field}, [snapshot.field.width, snapshot.field.height]);
      cmd.copyBufferToBuffer(state.cleanFlow, 0, snapshot.cleanFlow, 0, state.cleanFlow.size);
      cmd.copyBufferToBuffer(state.exposure, 0, snapshot.exposure, 0, state.exposure.size);
      this.device.queue.submit([cmd.finish()]);
    }
    snapshot.users++;
    return snapshot;
  }
  encode(state, a, b, target) {
    const device = this.device, flow = this.flow;
    const group = (pipeline, resources) => device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:Object.entries(resources).map(([binding, resource]) => ({binding:Number(binding), resource}))});
    const run = (pipeline, resources, groups) => {
      const pass = cmd.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group(pipeline, resources));
      pass.dispatchWorkgroups(...groups);
      pass.end();
    };
    const phase = {buffer:target.phase}, planes = {15:{buffer:a.buffer}, 16:{buffer:b.buffer}};
    const motion = {0:state.first, 1:state.last, 2:flow.resources[2], 7:phase, 10:state.field, 11:flow.resources[11]};
    const cmd = device.createCommandEncoder();
    cmd.clearBuffer(flow.projected);
    run(flow.pipelines[4], motion, flow.groups[4]);
    run(this.synthesis, {...motion, ...planes, 5:{buffer:state.cleanFlow}, 14:{buffer:state.exposure},
      17:this.luma.view, 18:this.chroma.view}, [Math.ceil(this.width/8), Math.ceil(this.height/8), 2]);
    this.luma.encode(cmd, this.lumaFilled);
    this.chroma.encode(cmd, this.chromaFilled);
    run(this.packing, {...planes, 7:phase, 19:this.filledViews[0], 20:this.filledViews[1], 21:{buffer:target.out}},
      [Math.ceil(this.width/16), Math.ceil(this.height/8), 3]);
    return cmd;
  }
  async midpoint(request, slot) {
    const pair = this.pair(request), flow = this.flow;
    if (!pair || flow.previous !== request.previous || flow.latest !== request.current) return false;
    const [a, b] = pair, version = this.generation, first = a.description;
    const target = this.target(slot);
    let state = flow.motionState(), snapshot = null;
    try {
      if (!a.ready || !b.ready) {
        snapshot = this.snapshot(state);
        state = {...state, field:snapshot.view, cleanFlow:snapshot.cleanFlow, exposure:snapshot.exposure};
        if (!await this.references(pair, version)) return false;
      }
      this.device.queue.writeBuffer(target.phase, 0, new Float32Array([request.t]));
      this.generated++;
      return this.readBack(this.encode(state, a, b, target), target, version, first, slot);
    } finally { if (snapshot) snapshot.users--; }
  }
  reset() {
    super.reset();
    this.flow.reset();
    for (const snapshot of this.snapshots) {
      snapshot.field.destroy(); snapshot.cleanFlow.destroy(); snapshot.exposure.destroy();
    }
    this.snapshots = [];
  }
  free() {
    this.reset();
    this.luma.destroy();
    this.chroma.destroy();
    this.lumaFilled.destroy();
    this.chromaFilled.destroy();
    this.flow.free();
  }
}
