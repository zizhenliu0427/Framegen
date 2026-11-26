const vertex = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D firstFrame, lastFrame, generated;
uniform float phase;
out vec4 color;
float difference(vec3 a, vec3 b) {
  vec3 d = abs(a-b);
  return max(max(d.r, d.g), d.b);
}
void main() {
  ivec2 end = textureSize(firstFrame, 0) - 1;
  ivec2 p = ivec2(gl_FragCoord.xy);
  p.y = end.y - p.y;
  vec3 a = texelFetch(firstFrame, p, 0).rgb;
  vec3 b = texelFetch(lastFrame, p, 0).rgb;
  vec3 mid = texelFetch(generated, p, 0).rgb;
  float change = difference(a,b);
  const ivec2 offsets[4] = ivec2[4](ivec2(-2,0), ivec2(2,0), ivec2(0,-2), ivec2(0,2));
  for (int i=0; i<4; ++i) {
    ivec2 q = clamp(p+offsets[i], ivec2(0), end);
    change = max(change, difference(texelFetch(firstFrame,q,0).rgb, texelFetch(lastFrame,q,0).rgb));
  }
  vec3 source = mix(a,b,phase);
  float weight = (1.0-smoothstep(1.0/255.0,6.0/255.0,change))
               * (1.0-smoothstep(8.0/255.0,24.0/255.0,difference(source,mid)));
  color = vec4(mix(mid,source,weight), 1);
}`;

export function nativeStaticDetail(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const gl = canvas.getContext('webgl2', {alpha:false, antialias:false, depth:false, stencil:false});
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  const phase = gl.getUniformLocation(program,'phase');
  const textures = ['firstFrame','lastFrame','generated'].map((name,i) => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0+i);
    gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA8,width,height);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.uniform1i(gl.getUniformLocation(program,name),i);
    return texture;
  });
  const ids = [null,null];
  function upload(i, source) {
    gl.activeTexture(gl.TEXTURE0+i);
    gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,gl.RGBA,gl.UNSIGNED_BYTE,source);
  }
  return {
    draw(ctx, first, last, mid, t) {
      if (gl.isContextLost()) return false;
      for (const [i,input] of [first,last].entries()) {
        if (ids[i] !== input.id) { upload(i,input.canvas); ids[i] = input.id; }
      }
      upload(2,mid);
      gl.uniform1f(phase,t);
      gl.drawArrays(gl.TRIANGLES,0,3);
      ctx.drawImage(canvas,0,0);
      return true;
    },
    free() {
      for (const texture of textures) gl.deleteTexture(texture);
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
