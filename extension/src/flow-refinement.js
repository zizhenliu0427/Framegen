const code = `
@group(0) @binding(0) var first: texture_2d<f32>;
@group(0) @binding(1) var last: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var field: texture_2d<f32>;
@group(0) @binding(4) var refined: texture_storage_2d<rgba16float, write>;

fn luma(image: texture_2d<f32>, point: vec2f) -> f32 {
    return dot(textureSampleLevel(image, linearSampler, point, 0).rgb, vec3f(0.2126,0.7152,0.0722));
}

fn solve(source: texture_2d<f32>, targetImage: texture_2d<f32>, pixel: vec2f, current: vec2f, neighborMean: vec2f) -> vec2f {
    let inv = 1.0 / vec2f(textureDimensions(source));
    let regularization = 0.015;
    var xx = regularization;
    var xy = 0.0;
    var yy = regularization;
    let prior = clamp(neighborMean - current, vec2f(-3), vec2f(3));
    var rhs = regularization * prior;
    for (var sample = 0; sample < 5; sample++) {
        let offset = array<vec2f,5>(vec2f(0),vec2f(2,0),vec2f(-2,0),vec2f(0,2),vec2f(0,-2))[sample];
        let start = pixel + offset;
        let end = start + current;
        let diff = luma(source, start * inv) - luma(targetImage, end * inv);
        let grad = 0.5 * vec2f(luma(targetImage, (end + vec2f(1,0))*inv) - luma(targetImage, (end - vec2f(1,0))*inv),
                               luma(targetImage, (end + vec2f(0,1))*inv) - luma(targetImage, (end - vec2f(0,1))*inv));
        let trust = 1.0 / (1.0 + 18.0 * abs(diff));
        xx += grad.x * grad.x * trust;
        yy += grad.y * grad.y * trust;
        xy += grad.x * grad.y * trust;
        rhs += grad * diff * trust;
    }
    let step = vec2f(yy * rhs.x - xy * rhs.y, xx * rhs.y - xy * rhs.x) / (xx * yy - xy * xy);
    return current + clamp(step, vec2f(-1), vec2f(1)) * 0.8;
}

@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let size = vec2i(textureDimensions(field));
    let pixel = vec2i(id.xy);
    if (any(pixel >= size)) { return; }
    let current = textureLoad(field, pixel, 0);
    var sum = vec4f(0);
    var weights = vec2f(0);
    for (var index = 0; index < 8; index++) {
        let offset = array<vec2i,8>(vec2i(-1,0),vec2i(1,0),vec2i(0,-1),vec2i(0,1),
            vec2i(-3,-3),vec2i(3,-3),vec2i(-3,3),vec2i(3,3))[index];
        let neighbor = textureLoad(field, clamp(pixel + offset, vec2i(0), size - 1), 0);
        let delta = neighbor - current;
        let weight = inverseSqrt(2.0 + vec2f(dot(delta.xy,delta.xy), dot(delta.zw,delta.zw)));
        sum += neighbor * weight.xxyy;
        weights += weight;
    }
    let neighborMean = sum / weights.xxyy;
    let center = vec2f(id.xy * 2u + 1u);
    textureStore(refined, pixel, vec4f(solve(first, last, center, current.xy, neighborMean.xy),
                                      solve(last, first, center, current.zw, neighborMean.zw)));
}`;

const pipelines = new WeakMap();
export class FlowRefinement {
  constructor(device, size) {
    this.device = device;
    if (!pipelines.has(device)) {
      const module = device.createShaderModule({ code });
      pipelines.set(device, device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } }));
    }
    this.pipeline = pipelines.get(device);
    this.scratch = device.createTexture({ size, format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    this.view = this.scratch.createView();
    this.groups = size.map(value => Math.ceil(value / 8));
  }
  encode(encoder, first, last, sampler, field, timestampWrites) {
    const groups = [[field, this.view], [this.view, field]].map(([source, output]) =>
      this.device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0),
        entries: [first, last, sampler, source, output].map((resource, binding) => ({ resource, binding })) }));
    const pass = encoder.beginComputePass({ timestampWrites });
    pass.setPipeline(this.pipeline);
    for (let iteration = 0; iteration < 4; iteration++) {
      pass.setBindGroup(0, groups[iteration % 2]);
      pass.dispatchWorkgroups(...this.groups);
    }
    pass.end();
  }
  destroy() { this.scratch.destroy(); }
}
