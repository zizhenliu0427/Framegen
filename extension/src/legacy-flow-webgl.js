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
    levelSize: gl.getUniformLocation(program, 'levelSize'), reversed: gl.getUniformLocation(program, 'reversed'),
    blending: gl.getUniformLocation(program, 'blending') };
}

// Owns its GL state. Input textures use RGBA8, linear sampling and CLAMP_TO_EDGE.
export class LegacyFlowWebGL {
  constructor(gl, width, height, { legacyBlend = false, limitMotion720 = false } = {}) {
    this.gl = gl;
    this.size = [width, height];
    this.targets = [];
    this.passes = [];
    const vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex);
    const motionStep = limitMotion720 ? Math.max(2, Math.max(width, height) / 1280, Math.min(width, height) / 720) : 2;
    this.motionStep = motionStep;
    const pass = (source, inputs) => {
      const p = makePass(gl, vertex, source, inputs);
      gl.uniform1f(gl.getUniformLocation(p.program, 'motionStep'), motionStep);
      this.passes.push(p);
      return p;
    };
    try {
      this.prepare = pass(shaders.prepare(legacyBlend), ['first', 'last']);
      this.down = pass(shaders.downsample(legacyBlend), ['finer']);
      this.coarse = pass(shaders.search(false,false,legacyBlend), ['packedLuma', 'parentField']);
      this.searchRows = pass(shaders.search(false,true,legacyBlend), ['packedLuma', 'parentField']);
      this.chooseRow = pass(shaders.chooseRow, ['rowWinners']);
      this.fine = pass(shaders.search(true,false,legacyBlend), ['packedLuma', 'parentField']);
      this.filter = pass(shaders.filter(legacyBlend), ['packedLuma', 'rawField']);
      const divide = (size, scale) => size.map(n => Math.ceil(n / scale));
      const halfFloat = !legacyBlend && (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
      if (halfFloat) this.guided = this.target(divide(this.size, 2 * motionStep), gl.RGBA16F, true);
      if (this.guided) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.guide = pass(shaders.guide, ['first', 'last', 'cleanField']);
      }
      this.interpolate = pass(shaders.interpolate(legacyBlend, !!this.guided), ['first', 'last', 'cleanField']);
      this.interpolate4x = pass(shaders.interpolate4x(legacyBlend, !!this.guided), ['first', 'last', 'cleanField']);
      this.dissolve = pass(shaders.dissolve, ['first', 'last']);
      this.dissolve4x = pass(shaders.dissolve4x, ['first', 'last']);
      const half = divide(this.size, motionStep);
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
        this.levels.push({ size, luma: this.target([grid[0]*2+4, size[1]*2], legacyBlend ? gl.RGBA32UI : gl.RGBA16UI),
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

  target(size, format, optional = false, immutable = true) {
    const gl = this.gl;
    const texture = gl.createTexture(), framebuffer = gl.createFramebuffer();
    const target = { size, texture, framebuffer };
    this.targets.push(target);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (immutable) gl.texStorage2D(gl.TEXTURE_2D, 1, format, ...size);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ...size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      if (!optional) throw Error('Incomplete Legacy Flow target');
      this.targets.pop();
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      return null;
    }
    return target;
  }

  hdrPasses() {
    if (!this.hdr) {
      const gl = this.gl, vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex), planes = ['firstY', 'lastY'];
      try {
        this.hdr = [false, true].map(chroma => {
          const pass = makePass(gl, vertex, shaders.interpolateHdr(!!this.guided, chroma),
            ['first', 'last', 'cleanField', ...planes, ...(chroma ? ['firstU', 'firstV', 'lastU', 'lastV'] : [])]);
          gl.uniform1f(gl.getUniformLocation(pass.program, 'motionStep'), this.motionStep);
          this.passes.push(pass);
          return pass;
        });
      } finally { gl.deleteShader(vertex); }
    }
    return this.hdr;
  }

  get field() { return this.guided ?? this.clean; }

  present(texture, sharpness = 0) {
    const gl = this.gl, name = sharpness ? 'sharpDisplay' : 'display';
    if (!this[name]) {
      const vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex);
      try {
        const pass = makePass(gl, vertex, sharpness ? shaders.presentSharp : shaders.present, ['source']);
        this[name] = {...pass, sharpness:gl.getUniformLocation(pass.program, 'sharpness')};
        this.passes.push(this[name]);
      } finally { gl.deleteShader(vertex); }
    }
    if (sharpness) {
      gl.useProgram(this.sharpDisplay.program);
      gl.uniform1f(this.sharpDisplay.sharpness, sharpness);
    }
    this.draw(this[name], {framebuffer:null, size:this.size}, [texture]);
  }

  convertPlanes(planes, target, {toRgb, offset}) {
    const gl = this.gl;
    if (!this.planar) {
      const vertex = compile(gl, gl.VERTEX_SHADER, shaders.vertex);
      try {
        const pass = makePass(gl, vertex, shaders.fromPlanes, ['lumaPlane', 'bluePlane', 'redPlane']);
        this.planar = {...pass, toRgb:gl.getUniformLocation(pass.program, 'toRgb'), offset:gl.getUniformLocation(pass.program, 'offset'),
          targetSize:gl.getUniformLocation(pass.program, 'targetSize')};
        this.passes.push(this.planar);
      } finally { gl.deleteShader(vertex); }
    }
    gl.useProgram(this.planar.program);
    gl.uniformMatrix3fv(this.planar.toRgb, false, toRgb);
    gl.uniform3fv(this.planar.offset, offset);
    gl.uniform2f(this.planar.targetSize, ...target.size);
    this.draw(this.planar, target, planes);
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

  draw(pass, target, textures, {hasParent, phase, levelSize, bank, reversed, blending} = {}) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    const height = bank === undefined ? target.size[1] : target.size[1] / 2;
    gl.viewport(0, bank === 1 ? height : 0, target.size[0], height);
    gl.useProgram(pass.program);
    if (hasParent !== undefined) gl.uniform1i(pass.hasParent, Number(hasParent));
    if (phase !== undefined) gl.uniform1f(pass.phase, phase);
    if (levelSize) gl.uniform2i(pass.levelSize, ...levelSize);
    if (reversed !== undefined) gl.uniform1i(pass.reversed, Number(reversed));
    if (blending !== undefined) gl.uniform1i(pass.blending, Number(blending));
    textures.forEach((texture, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  estimate(first, last, reusePrevious = false) {
    // A ring slot can be uploaded again without changing its texture handle.
    const continuous = reusePrevious && !this.blending && this.frames?.[1] === first;
    this.blending = false;
    this.reversed = continuous && !this.reversed;
    this.frames = [first, last];
    const bank = continuous ? (this.reversed ? 0 : 1) : undefined;
    const [fine] = this.levels;
    // A Maleoon 916 (HarmonyOS, Haitai at 120 Hz) runs the passes of one flush as one block, and the compositor waits
    // behind it: one estimate in three missed a vsync, one in 100 with each pass flushed on its own. A desktop GPU gains
    // nothing and its GPU process pays for every flush, so the stream turns this on only for slow pairs.
    const draw = this.flushPasses ? (...args) => { this.draw(...args); this.gl.flush(); } : this.draw.bind(this);
    draw(this.prepare, fine.luma, this.reversed ? [last, first] : this.frames, {bank, levelSize:fine.size});
    for (let i = 1; i < this.levels.length; i++) {
      const finer = this.levels[i-1];
      draw(this.down, this.levels[i].luma, [finer.luma.texture], {levelSize:finer.size, bank});
    }
    for (let i = this.levels.length - 1; i >= 0; i--) {
      const level = this.levels[i], parent = this.levels[i+1];
      const pass = level.rowTarget ? this.searchRows : i === 0 ? this.fine : this.coarse;
      draw(pass, level.rowTarget ?? level.vectors,
        [level.luma.texture, parent?.vectors.texture ?? fine.vectors.texture], {hasParent:!!parent, levelSize:level.size});
      if (level.rowTarget) draw(this.chooseRow,level.vectors,[this.rowWinners.texture]);
    }
    draw(this.filter, this.clean, [fine.luma.texture, fine.vectors.texture], {levelSize:fine.size, reversed:this.reversed});
    if (this.guided) draw(this.guide, this.guided, [...this.frames, this.clean.texture]);
  }

  blendPair(first, last) {
    this.blending = true;
    this.frames = [first, last];
  }

  generate(phase, target) {
    if (this.blending) this.draw(this.dissolve, target, this.frames, {phase});
    else this.draw(this.interpolate, target, [...this.frames, (this.guided ?? this.clean).texture], {phase});
  }

  generate4x(target) {
    if (this.blending) this.draw(this.dissolve4x, target, this.frames);
    else this.draw(this.interpolate4x, target, [...this.frames, (this.guided ?? this.clean).texture]);
  }

  destroy() {
    for (const { texture, framebuffer } of this.targets) {
      this.gl.deleteFramebuffer(framebuffer);
      if (texture) this.gl.deleteTexture(texture);
    }
    for (const { program } of this.passes) this.gl.deleteProgram(program);
  }
}
