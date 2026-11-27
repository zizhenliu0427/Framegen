const shader = format => `
@group(0) @binding(0) var colors: texture_2d<f32>;
@group(0) @binding(1) var reduced: texture_storage_2d<${format}, write>;
@group(0) @binding(2) var pyramid: texture_2d<f32>;

@compute @workgroup_size(8,8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(reduced))) { return; }
    let inputSize = textureDimensions(colors);
    let outputSize = textureDimensions(reduced);
    let start = id.xy * inputSize / outputSize;
    let end = (id.xy + 1u) * inputSize / outputSize;
    var sum = vec3f(0);
    var total = 0.0;
    for (var row = start.y; row < end.y; row++) {
        for (var col = start.x; col < end.x; col++) {
            let color = textureLoad(colors, vec2u(col,row), 0);
            sum += color.rgb * color.a;
            total += color.a;
        }
    }
    let count = f32((end.x - start.x) * (end.y - start.y));
    textureStore(reduced, id.xy, vec4f(sum / max(total, 0.0001), select(0.0, max(1.0/255.0, total/count), total > 0)));
}

@compute @workgroup_size(8,8)
fn fill(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(colors);
    if (any(id.xy >= size)) { return; }
    let color = textureLoad(colors, id.xy, 0);
    var rgb = color.rgb;
    if (color.a == 0.0) {
        let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
        for (var level = 0u; level < textureNumLevels(pyramid); level++) {
            let mipSize = vec2i(textureDimensions(pyramid, level));
            let pixel = uv * vec2f(mipSize) - 0.5;
            let origin = vec2i(floor(pixel));
            let part = fract(pixel);
            var sum = vec3f(0);
            var total = 0.0;
            for (var corner = 0; corner < 4; corner++) {
                let offset = vec2i(corner % 2, corner / 2);
                let sample = textureLoad(pyramid, clamp(origin + offset, vec2i(0), mipSize - 1), level);
                let spatial = select(1.0 - part, part, offset != vec2i(0));
                let weight = spatial.x * spatial.y * sample.a;
                sum += sample.rgb * weight;
                total += weight;
            }
            if (total > 0.001) { rgb = sum / total; break; }
        }
    }
    textureStore(reduced, id.xy, vec4f(rgb, 1));
}`;

const kernels = new WeakMap();

export class FlowInpaint {
  constructor(device, width, height, format = 'rgba8unorm') {
    this.device = device;
    if (!kernels.has(device)) kernels.set(device, new Map());
    const compiled = kernels.get(device);
    if (!compiled.has(format)) {
      const module = device.createShaderModule({ code: shader(format) });
      compiled.set(format, ['reduce', 'fill'].map(entryPoint =>
        device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } })));
    }
    [this.reduce, this.fill] = compiled.get(format);
    const descriptor = { format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING };
    this.color = device.createTexture({ ...descriptor, size: [width, height] });
    this.view = this.color.createView();
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height)));
    this.pyramid = device.createTexture({ ...descriptor, size: [width, height], mipLevelCount });
    this.pyramidView = this.pyramid.createView();
    this.levels = [];
    let input = this.view;
    for (let level = 0; level < mipLevelCount; level++) {
      const view = this.pyramid.createView({ baseMipLevel: level, mipLevelCount: 1 });
      const group = device.createBindGroup({ layout: this.reduce.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: input }, { binding: 1, resource: view }] });
      this.levels.push({ group, width, height });
      input = view;
      width = Math.max(1, Math.floor(width / 2));
      height = Math.max(1, Math.floor(height / 2));
    }
    this.outputs = new WeakMap();
  }

  encode(encoder, output, timestampWrites) {
    const pass = encoder.beginComputePass({ timestampWrites });
    pass.setPipeline(this.reduce);
    for (const level of this.levels) {
      pass.setBindGroup(0, level.group);
      pass.dispatchWorkgroups(Math.ceil(level.width / 8), Math.ceil(level.height / 8));
    }
    if (!this.outputs.has(output)) {
      this.outputs.set(output, this.device.createBindGroup({ layout: this.fill.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: this.view }, { binding: 1, resource: output.createView() },
          { binding: 2, resource: this.pyramidView }] }));
    }
    pass.setPipeline(this.fill);
    pass.setBindGroup(0, this.outputs.get(output));
    pass.dispatchWorkgroups(Math.ceil(output.width / 8), Math.ceil(output.height / 8));
    pass.end();
  }

  destroy() {
    this.color.destroy();
    this.pyramid.destroy();
  }
}
