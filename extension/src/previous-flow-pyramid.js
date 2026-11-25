const shader = `
struct Level { size: vec2u, finer: vec2u, hasParent: u32 }
@group(0) @binding(0) var<uniform> level: Level;
@group(0) @binding(1) var<storage, read> finerLuma: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> luma: array<vec2f>;
@group(0) @binding(3) var<storage, read> parent: array<vec2i>;
@group(0) @binding(4) var<storage, read_write> vectors: array<vec2i>;

fn offset(pos: vec2i, size: vec2u) -> u32 {
    let pixel = vec2u(clamp(pos, vec2i(0), vec2i(size) - 1));
    return pixel.y * size.x + pixel.x;
}

@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= level.size)) { return; }
    let origin = vec2i(id.xy * 2u);
    luma[offset(vec2i(id.xy), level.size)] =
        (finerLuma[offset(origin, level.finer)] + finerLuma[offset(origin + vec2i(1,0), level.finer)]
       + finerLuma[offset(origin + vec2i(0,1), level.finer)] + finerLuma[offset(origin + 1, level.finer)]) * 0.25;
}

fn errorAt(origin: vec2i, delta: vec2i, direction: u32) -> f32 {
    var error = 0.001 * length(vec2f(delta));
    for (var row = 0; row < 8; row += 2) {
        for (var col = 0; col < 8; col += 2) {
            let pos = origin + vec2i(col, row);
            error += abs(luma[offset(pos, level.size)][direction] -
                         luma[offset(pos + delta, level.size)][1u - direction]);
        }
    }
    return error;
}

@compute @workgroup_size(8, 8)
fn search(@builtin(global_invocation_id) id: vec3u) {
    let grid = (level.size + 7u) / 8u;
    if (any(id.xy >= grid)) { return; }
    let origin = vec2i(id.xy * 8u);
    var best = vec2i(0);
    var score = errorAt(origin, best, id.z);
    if (level.hasParent != 0u) {
        let parentGrid = (grid + 1u) / 2u;
        let neighbor = vec2i(id.xy % 2u) * 2 - 1;
        for (var corner = 0; corner < 4; corner++) {
            let tile = vec2i(id.xy / 2u) + neighbor * vec2i(corner % 2, corner / 2);
            let candidate = parent[2u * offset(tile, parentGrid) + id.z] * 2;
            let error = errorAt(origin, candidate, id.z);
            if (error < score) { score = error; best = candidate; }
        }
    }
    let seed = best;
    for (var row = -3; row <= 3; row++) {
        for (var col = -3; col <= 3; col++) {
            let candidate = seed + vec2i(col, row);
            let error = errorAt(origin, candidate, id.z);
            if (error < score) { score = error; best = candidate; }
        }
    }
    vectors[(id.y * grid.x + id.x) * 2u + id.z] = best;
}
`;

const kernels = new WeakMap();

export class FlowPyramid {
  constructor(device, half, fineLuma) {
    if (!kernels.has(device)) {
      const module = device.createShaderModule({ code: shader });
      kernels.set(device, ['downsample', 'search'].map(entryPoint =>
        device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } })));
    }
    this.pipelines = kernels.get(device);
    this.levels = [];
    let finer = half;
    for (let index = 0; index < 6; index++) {
      const size = finer.map(value => Math.ceil(value / 2));
      const tiles = size.map(value => Math.ceil(value / 8));
      const storage = bytes => device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE });
      const luma = storage(size[0] * size[1] * 8);
      const vectors = storage(tiles[0] * tiles[1] * 16);
      const uniform = device.createBuffer({ size: 24, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.levels.push({ size, finer, tiles, luma, vectors, uniform });
      if (Math.max(...tiles) <= 2) break;
      finer = size;
    }
    this.seed = this.levels[0].vectors;
    this.dummy = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    for (const [index, level] of this.levels.entries()) {
      const parent = this.levels[index + 1];
      device.queue.writeBuffer(level.uniform, 0, new Uint32Array([...level.size, ...level.finer, Number(!!parent), 0]));
      const buffers = [level.uniform, this.levels[index - 1]?.luma || fineLuma, level.luma,
        parent?.vectors || this.dummy, level.vectors];
      level.groups = [[0, 1, 2], [0, 2, 3, 4]].map((bindings, stage) => device.createBindGroup({
        layout: this.pipelines[stage].getBindGroupLayout(0),
        entries: bindings.map(binding => ({ binding, resource: { buffer: buffers[binding] } })),
      }));
    }
  }

  encode(encoder) {
    const pass = encoder.beginComputePass();
    for (const stage of [0, 1]) {
      pass.setPipeline(this.pipelines[stage]);
      for (let count = 0; count < this.levels.length; count++) {
        const level = this.levels[stage ? this.levels.length - count - 1 : count];
        const [width, height] = stage ? level.tiles : level.size;
        pass.setBindGroup(0, level.groups[stage]);
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), stage ? 2 : 1);
      }
    }
    pass.end();
  }

  destroy() {
    for (const level of this.levels) {
      for (const buffer of [level.uniform, level.luma, level.vectors]) buffer.destroy();
    }
    this.dummy.destroy();
  }
}
