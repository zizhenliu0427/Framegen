import * as shaders from './legacy-flow-webgl-shaders.js';

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  const message = gl.getShaderInfoLog(shader);
  gl.deleteShader(shader);
  throw Error(message);
}

function makePass(gl, vertex, source, inputs) {
  const fragment = compile(gl, gl.FRAGMENT_SHADER, source);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw Error(message);
  }
  gl.useProgram(program);
  inputs.forEach((name, index) => gl.uniform1i(gl.getUniformLocation(program, name), index));
  return { program, phase: gl.getUniformLocation(program, 'phase'), hasParent: gl.getUniformLocation(program, 'hasParent'),
    levelSize: gl.getUniformLocation(program, 'levelSize') };
}

// Owns its GL state. Input textures use RGBA8, linear sampling and CLAMP_TO_EDGE.
export class LegacyFlowWebGL {
  constructor(gl, width, height, { legacyBlend = false } = {}) {
    this.gl = gl;
    this.size = [width, height];
    this.targets = [];
    this.passes = [];
    const vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex);
    const pass = (source, inputs) => {
      const p = makePass(gl, vertex, source, inputs);
      this.passes.push(p);
      return p;
    };
    try {
      this.prepare = pass(shaders.prepare, ['first', 'last']);
      this.down = pass(shaders.downsample, ['finer']);
      this.coarse = pass(shaders.search(false), ['packedLuma', 'parentField']);
      this.searchRows = pass(shaders.search(false,true), ['packedLuma', 'parentField']);
      this.chooseRow = pass(shaders.chooseRow, ['rowWinners']);
      this.fine = pass(shaders.search(true), ['packedLuma', 'parentField']);
      this.filter = pass(shaders.filter, ['packedLuma', 'rawField']);
      this.interpolate = pass(shaders.interpolate(legacyBlend), ['first', 'last', 'cleanField']);
      this.interpolate4x = pass(shaders.interpolate4x(legacyBlend), ['first', 'last', 'cleanField']);
      const divide = (size, scale) => size.map(n => Math.ceil(n / scale));
      const half = divide(this.size, 2);
      this.levels = [];
      let size = half;
      for (let i = 0; i < 7; i++) {
        const grid = divide(size, 8);
        let rowTarget;
        if (i>0 && grid[0]*grid[1]>=32) {
          const rowSize = [grid[0]*7, grid[1]*2];
          this.rowWinners ??= this.target(rowSize,gl.RG32UI);
          rowTarget = {size:rowSize, framebuffer:this.rowWinners.framebuffer};
        }
        this.levels.push({ size, luma: this.target([grid[0]*2+4, size[1]*2], gl.RGBA32UI),
          vectors: this.target([grid[0], grid[1]*2], gl.RG16I), rowTarget });
        if (i > 0 && Math.max(...grid) <= 2) break;
        size = divide(size, 2);
      }
      this.clean = this.target(divide(half, 8), gl.RGBA32UI);
      gl.disable(gl.DITHER);
    } catch (err) {
      this.destroy();
      throw err;
    } finally {
      gl.deleteShader(vertex);
    }
  }

  target(size, format) {
    const gl = this.gl;
    const texture = gl.createTexture(), framebuffer = gl.createFramebuffer();
    const target = { size, texture, framebuffer };
    this.targets.push(target);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, ...size);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('Incomplete Legacy Flow target');
    return target;
  }

  present(texture) {
    if (!this.display) {
      const gl = this.gl;
      const vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex);
      try {
        this.display = makePass(gl, vertex, shaders.present, ['source']);
        this.passes.push(this.display);
      } finally { gl.deleteShader(vertex); }
    }
    this.draw(this.display, {framebuffer:null, size:this.size}, [texture]);
  }

  addOutput() { return this.target(this.size, this.gl.RGBA8); }

  add4xOutput(outputs = Array.from({length:3}, () => this.addOutput())) {
    const gl = this.gl;
    const framebuffer = gl.createFramebuffer();
    const target = {size:this.size, framebuffer, outputs};
    this.targets.push(target);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const attachments = outputs.map(({texture}, index) => {
      const attachment = gl.COLOR_ATTACHMENT0 + index;
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
      return attachment;
    });
    gl.drawBuffers(attachments);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('Incomplete 4x flow target');
    return target;
  }

  draw(pass, target, textures, {hasParent, phase, levelSize} = {}) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, ...target.size);
    gl.useProgram(pass.program);
    if (hasParent !== undefined) gl.uniform1i(pass.hasParent, Number(hasParent));
    if (phase !== undefined) gl.uniform1f(pass.phase, phase);
    if (levelSize) gl.uniform2i(pass.levelSize, ...levelSize);
    textures.forEach((texture, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  estimate(first, last) {
    this.frames = [first, last];
    const [fine] = this.levels;
    this.draw(this.prepare, fine.luma, this.frames);
    for (let i = 1; i < this.levels.length; i++) {
      const finer = this.levels[i-1];
      this.draw(this.down, this.levels[i].luma, [finer.luma.texture], {levelSize:finer.size});
    }
    for (let i = this.levels.length - 1; i >= 0; i--) {
      const level = this.levels[i], parent = this.levels[i+1];
      const pass = level.rowTarget ? this.searchRows : i === 0 ? this.fine : this.coarse;
      this.draw(pass, level.rowTarget ?? level.vectors,
        [level.luma.texture, parent?.vectors.texture ?? fine.vectors.texture], {hasParent:!!parent, levelSize:level.size});
      if (level.rowTarget) this.draw(this.chooseRow,level.vectors,[this.rowWinners.texture]);
    }
    this.draw(this.filter, this.clean, [fine.luma.texture, fine.vectors.texture], {levelSize:fine.size});
  }

  generate(phase, target) {
    this.draw(this.interpolate, target, [...this.frames, this.clean.texture], {phase});
  }

  generate4x(target) {
    this.draw(this.interpolate4x, target, [...this.frames, this.clean.texture]);
  }

  destroy() {
    for (const { texture, framebuffer } of this.targets) {
      this.gl.deleteFramebuffer(framebuffer);
      if (texture) this.gl.deleteTexture(texture);
    }
    for (const { program } of this.passes) this.gl.deleteProgram(program);
  }
}
