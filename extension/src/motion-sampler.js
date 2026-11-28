// getImageData waits on the GPU process main thread for every queued command, about 8 ms per 4K frame while the
// VFG host shares the GPU, and Edge cannot composite meanwhile. A pixel-pack buffer behind a fence reads the same
// bilinear thumbnail without blocking that thread.
export class MotionSampler {
  static create(width, height) {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl2', {alpha:false, antialias:false, depth:false, stencil:false});
    return gl ? new MotionSampler(gl, width, height) : null;
  }
  constructor(gl, width, height) {
    Object.assign(this, {gl, width, height, idle:[]});
    this.source = gl.createTexture();
    this.target = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.target);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    this.read = gl.createFramebuffer();
    this.draw = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.draw);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.target, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  sample(image) {
    const gl = this.gl, {width, height} = this, bytes = width * height * 4;
    if (gl.isContextLost()) return Promise.resolve(null);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.read);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.source, 0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.draw);
    gl.blitFramebuffer(0, 0, image.width, image.height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    let buffer = this.idle.pop();
    if (!buffer) {
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.draw);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return new Promise(resolve => {
      const poll = () => {
        const status = gl.isContextLost() ? gl.WAIT_FAILED : gl.clientWaitSync(sync, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) { setTimeout(poll, 1); return; }
        gl.deleteSync(sync);
        let data = null;
        if (status !== gl.WAIT_FAILED) {
          data = new Uint8ClampedArray(bytes);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          this.idle.push(buffer);
        }
        resolve(data);
      };
      setTimeout(poll, 0);
    });
  }
  free() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}
