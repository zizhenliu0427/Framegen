import { HdrStream } from './hdr-stream.js';

// Every decision of the WebGL flow is made on its 8-bit guide; the same positions and weights are applied to the
// decoded 10-bit planes, and the packed result is read back asynchronously as an I420P10 VideoFrame.
export class WebGLHdrStream extends HdrStream {
  constructor(backend, flow, spec) {
    super(null, flow, spec);
    if (spec.width % 4 || spec.height % 2) throw Error('10-bit WebGL output needs a width divisible by 4 and an even height');
    const gl = this.gl = backend.gl;
    this.flow = flow;
    this.passes = flow.flow.hdrPasses();
    this.textures = [];
    this.framebuffers = [];
    const packed = size => ({texture:this.texture(gl.RGBA8, size), size});
    const luma = packed([spec.width / 2, spec.height]);
    const chroma = [packed([spec.width / 4, spec.height / 2]), packed([spec.width / 4, spec.height / 2])];
    this.luma = {size:luma.size, framebuffer:this.framebuffer([luma.texture])};
    this.chroma = {size:chroma[0].size, framebuffer:this.framebuffer(chroma.map(target => target.texture))};
    this.snapshots = [];
    this.pushes = 0;
    this.outputCount = 0;
    this.generated = 0;
  }
  texture(format, [width, height]) {
    const gl = this.gl, texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
    this.textures.push(texture);
    return texture;
  }
  framebuffer(textures) {
    const gl = this.gl, framebuffer = gl.createFramebuffer();
    this.framebuffers.push(framebuffer);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    textures.forEach((texture, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0));
    gl.drawBuffers(textures.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete) throw Error('Incomplete 10-bit WebGL target');
    return framebuffer;
  }
  nextInput(used) { return this.flow.nextInput([...used, ...this.reading]); }
  addInput() { return this.flow.addInput(); }
  addOutput() { return this.outputCount++; }
  classify(...args) { return this.flow.classify(...args); }
  push(slot, pts) { this.pushes++; return this.flow.push(slot, pts); }
  pushTimed(slot, pts) { this.pushes++; return this.flow.pushTimed(slot, pts); }
  report() {
    return {inputs:this.flow.report().inputs, outputs:this.outputCount, flowGenerated:this.generated, ...this.hdrReport()};
  }
  upload(input) {
    const gl = this.gl, {width, height} = this, area = width * height;
    input.planes ??= [[width, height], [width / 2, height / 2], [width / 2, height / 2]].map(size => this.texture(gl.R16UI, size));
    const codes = new Uint16Array(input.bytes.buffer, input.bytes.byteOffset, area * 3 / 2);
    [[0, width, height], [area, width / 2, height / 2], [area * 5 / 4, width / 2, height / 2]].forEach(([offset, w, h], i) => {
      gl.bindTexture(gl.TEXTURE_2D, input.planes[i]);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED_INTEGER, gl.UNSIGNED_SHORT, codes, offset);
    });
  }
  releaseInput(input) {
    for (const texture of input.planes ?? []) this.forget(texture);
    input.planes = null;
  }
  forget(texture) {
    this.gl.deleteTexture(texture);
    this.textures.splice(this.textures.indexOf(texture) >>> 0, 1);
  }
  target(slot) {
    const gl = this.gl;
    if (!this.targets[slot]) {
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, this.byteSize, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.targets[slot] = {buffer, bytes:new Uint8Array(this.byteSize)};
    }
    return this.targets[slot];
  }
  releaseTarget(target) { this.gl.deleteBuffer(target.buffer); }
  // The field of the estimated pair, copied when its references arrive after the next push.
  snapshot(field) {
    let snapshot = this.snapshots.find(s => s.key === this.pushes);
    if (!snapshot) {
      snapshot = this.snapshots.find(s => !s.users);
      if (!snapshot) {
        const gl = this.gl, guided = field === this.flow.flow.guided;
        const texture = this.texture(guided ? gl.RGBA16F : gl.RGBA32UI, field.size);
        if (guided) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }
        snapshot = {users:0, texture, size:field.size, framebuffer:this.framebuffer([texture])};
        this.snapshots.push(snapshot);
      }
      snapshot.key = this.pushes;
      const gl = this.gl, [width, height] = field.size;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, field.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, snapshot.framebuffer);
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    snapshot.users++;
    return snapshot;
  }
  render(guides, field, blending, a, b, t) {
    const flow = this.flow.flow, [luma, chroma] = this.passes;
    const textures = [...guides, field.texture, a.planes[0], b.planes[0]];
    flow.draw(luma, this.luma, textures, {phase:t, blending});
    flow.draw(chroma, this.chroma, [...textures, a.planes[1], a.planes[2], b.planes[1], b.planes[2]], {phase:t, blending});
  }
  async readPlanes(target, version, description, slot) {
    const gl = this.gl, area = this.width * this.height;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, target.buffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.luma.framebuffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, ...this.luma.size, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.chroma.framebuffer);
    for (const [i, offset] of [[0, area * 2], [1, area * 5 / 2]]) {
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + i);
      gl.readPixels(0, 0, ...this.chroma.size, gl.RGBA, gl.UNSIGNED_BYTE, offset);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const done = await new Promise(resolve => {
      const poll = () => {
        if (gl.isContextLost()) return resolve(false);
        const status = gl.clientWaitSync(sync, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) setTimeout(poll, 1);
        else resolve(status !== gl.WAIT_FAILED);
      };
      setTimeout(poll, 0);
    });
    gl.deleteSync(sync);
    if (!done || version !== this.generation) return false;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, target.buffer);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, target.bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return this.store(slot, target.bytes, description);
  }
  async midpoint(request, slot) {
    const pair = this.pair(request), stream = this.flow, flow = stream.flow;
    if (!pair || stream.previous !== request.previous || stream.latest !== request.current) return false;
    const [a, b] = pair, version = this.generation, first = a.description, blending = !!flow.blending;
    const guides = [stream.inputs[request.previous], stream.inputs[request.current]];
    const target = this.target(slot);
    let field = flow.field, snapshot = null;
    try {
      if (!a.ready || !b.ready) {
        if (!blending) field = snapshot = this.snapshot(field);
        if (!await this.references(pair, version)) return false;
      }
      this.render(guides, field, blending, a, b, request.t);
      this.generated++;
      return await this.readPlanes(target, version, first, slot);
    } finally { if (snapshot) snapshot.users--; }
  }
  reset() {
    super.reset();
    this.flow.reset();
    for (const snapshot of this.snapshots) {
      this.forget(snapshot.texture);
      this.gl.deleteFramebuffer(snapshot.framebuffer);
      this.framebuffers.splice(this.framebuffers.indexOf(snapshot.framebuffer) >>> 0, 1);
    }
    this.snapshots = [];
  }
  free() {
    this.reset();
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    for (const framebuffer of this.framebuffers) this.gl.deleteFramebuffer(framebuffer);
    this.textures = this.framebuffers = [];
    this.flow.free();
  }
}
