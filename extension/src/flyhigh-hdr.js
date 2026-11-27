import { HdrStream } from './hdr-stream.js';
import { hdrPhaseShader } from './flyhigh-hdr-shader.js';

export class FlyHighHdrStream extends HdrStream {
  constructor(backend, engine, spec) {
    super(backend.device, new backend.adapters.VideoSource(backend.device, engine), spec);
    this.engine = engine;
    engine.enableStratifiedSampling();
    this.maps = engine.motionMaps();
    this.pipeline = this.device.createComputePipeline({layout:'auto', compute:{entryPoint:'main',
      module:this.device.createShaderModule({label:'FlyHigh HDR phase', code:hdrPhaseShader(this.maps, spec.width, spec.height)})}});
  }
  nextInput(used) { return this.engine.nextInput([...used, ...this.reading]); }
  addInput() { return this.engine.addInput(); }
  addOutput() { return this.engine.addOutput(); }
  classify(...args) { return this.engine.classify(...args); }
  push(...args) { return this.engine.push(...args); }
  pushTimed(...args) { return this.engine.pushTimed(...args); }
  stats() { return this.engine.stats(); }
  warmUp() { this.engine.warmUp(); }
  report() { return {...this.engine.report(), ...this.hdrReport()}; }
  async midpoint(request, slot) {
    const pair = this.pair(request);
    if (!pair || !this.engine.prepareMotionMaps(request.previous, request.current)) return false;
    const [a, b] = pair, version = this.generation, first = a.description, device = this.device;
    const target = this.target(slot);
    let {flow, visibility} = this.maps;
    if (!a.ready || !b.ready) {
      const snapshot = device.createCommandEncoder();
      for (const [key, channels] of [['flow', 4], ['visibility', 3]]) {
        const offset = this.maps[key+'Channel'] * this.maps.width * this.maps.height * 2;
        const length = channels * this.maps.width * this.maps.height * 2;
        target[key] ??= device.createBuffer({size:offset+length, usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
        snapshot.copyBufferToBuffer(this.maps[key], offset, target[key], offset, length);
      }
      device.queue.submit([snapshot.finish()]);
      if (!await this.references(pair, version)) return false;
      ({flow, visibility} = target);
    }
    device.queue.writeBuffer(target.phase, 0, new Float32Array([request.t]));
    const buffers = [flow, visibility, a.buffer, b.buffer, target.out, target.phase];
    const group = device.createBindGroup({layout:this.pipeline.getBindGroupLayout(0),
      entries:buffers.map((buffer,binding) => ({binding, resource:{buffer}}))});
    const cmd = device.createCommandEncoder(), pass = cmd.beginComputePass();
    pass.setPipeline(this.pipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.width/16), Math.ceil(this.height/8), 3);
    pass.end();
    return this.readBack(cmd, target, version, first, slot);
  }
  reset() {
    super.reset();
    this.engine.reset();
  }
  free() { this.reset(); this.engine.free(); }
}
