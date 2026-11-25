const shader = `
struct Level { size: vec2u, finer: vec2u, hasParent: u32, pixelScale: u32 }
@group(0) @binding(0) var<uniform> level: Level;
@group(0) @binding(1) var<storage, read> finerLuma: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> luma: array<vec2f>;
@group(0) @binding(3) var<storage, read> parent: array<vec2f>;
@group(0) @binding(4) var<storage, read_write> vectors: array<vec2i>;
@group(0) @binding(5) var<storage, read_write> filtered: array<vec2f>;
@group(0) @binding(6) var<storage, read> prior: array<vec2f>;
@group(0) @binding(7) var<storage, read_write> next: array<vec2f>;
@group(0) @binding(8) var previousMotion: texture_2d<f32>;
@group(0) @binding(9) var<uniform> timeScale: f32;

fn offset(pos: vec2i, size: vec2u) -> u32 {
    let pixel = vec2u(clamp(pos, vec2i(0), vec2i(size) - 1));
    return pixel.y * size.x + pixel.x;
}

@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= level.size)) { return; }
    let origin = vec2i(id.xy * 2u);
    var sum = vec2f(0);
    let taps = array<f32,4>(0.125,0.375,0.375,0.125);
    for (var row = 0; row < 4; row++) {
        for (var col = 0; col < 4; col++) {
            sum += finerLuma[offset(origin + vec2i(col,row) - 1, level.finer)] * taps[row] * taps[col];
        }
    }
    luma[offset(vec2i(id.xy), level.size)] = sum;
}

fn errorAt(origin: vec2i, delta: vec2i, direction: u32) -> f32 {
    var error = 0.0;
    var diffSum = 0.0;
    for (var row = 0; row < 8; row++) {
        for (var col = 0; col < 8; col++) {
            let pos = origin + vec2i(col, row);
            let diff = luma[offset(pos, level.size)][direction] - luma[offset(pos + delta, level.size)][1u - direction];
            diffSum += diff;
            error += diff * diff;
        }
    }
    return error - (0.8 / 64.0) * diffSum * diffSum + 0.0001 * length(vec2f(delta));
}

@compute @workgroup_size(8, 8)
fn search(@builtin(global_invocation_id) id: vec3u) {
    let grid = (level.size + 3u) / 4u;
    if (any(id.xy >= grid)) { return; }
    let origin = vec2i(id.xy * 4u) - 2;
    var best = vec2i(0);
    var score = errorAt(origin, best, id.z);
    var guide = vec2f(0);
    var guideWeight = 0.0;
    if (level.hasParent != 0u) {
        let parentGrid = (grid + 1u) / 2u;
        let neighbor = vec2i(id.xy % 2u) * 2 - 1;
        for (var corner = 0; corner < 4; corner++) {
            let delta = vec2i(corner % 2, corner / 2);
            let tile = vec2i(id.xy / 2u) + neighbor * delta;
            let weights = select(vec2f(0.75),vec2f(0.25),delta!=vec2i(0));
            guide += parent[2u * offset(tile,parentGrid)+id.z] * (2.0*weights.x*weights.y);
        }
        guideWeight = 0.009;
        best = vec2i(round(guide));
        score = errorAt(origin,best,id.z);
        let staticError = errorAt(origin,vec2i(0),id.z) + guideWeight * min(4.0,length(guide));
        if (staticError < score) { best = vec2i(0); score = staticError; }
        for (var corner = 0; corner < 4; corner++) {
            let tile = vec2i(id.xy / 2u) + neighbor * vec2i(corner % 2, corner / 2);
            let candidate = vec2i(round(parent[2u * offset(tile, parentGrid) + id.z] * 2.0));
            let error = errorAt(origin, candidate, id.z) + guideWeight * min(4.0,length(vec2f(candidate)-guide));
            if (error < score) { score = error; best = candidate; }
        }
    }
    if (timeScale > 0.0) {
        let pixelScale = f32(level.pixelScale);
        let position = (vec2f(origin)+4.0+select(vec2f(0),vec2f(best),id.z==1u)) * pixelScale;
        let coord = clamp(vec2i(position*0.5),vec2i(0),vec2i(textureDimensions(previousMotion))-1);
        let previous = textureLoad(previousMotion,coord,0).zw * select(-1.0,1.0,id.z==1u) * timeScale / pixelScale;
        for (var index = 0; index < 3; index++) {
            let candidate = vec2i(round(previous * (0.5 + 0.5*f32(index))));
            let error = errorAt(origin,candidate,id.z) + guideWeight * min(4.0,length(vec2f(candidate)-guide));
            if (error + 0.01 < score * 0.90) { best = candidate; score = error; }
        }
    }
    let seed = best;
    let radius = select(3,1,level.hasParent != 0u);
    for (var row = -radius; row <= radius; row++) {
        for (var col = -radius; col <= radius; col++) {
            let candidate = seed + vec2i(col, row);
            let error = errorAt(origin, candidate, id.z) + guideWeight * min(4.0,length(vec2f(candidate)-guide));
            if (error < score) { score = error; best = candidate; }
        }
    }
    vectors[(id.y * grid.x + id.x) * 2u + id.z] = best;
}

@compute @workgroup_size(8, 8)
fn propagate(@builtin(global_invocation_id) id: vec3u) {
    let grid = (level.size + 3u) / 4u;
    if (any(id.xy >= grid)) { return; }
    let origin = vec2i(id.xy * 4u) - 2;
    var field: array<vec2i,9>;
    var mean = vec2f(0);
    for (var index = 0; index < 9; index++) {
        let cell = vec2i(id.xy) + vec2i(index % 3,index / 3) - 1;
        let vector = vectors[2u * offset(cell,grid) + id.z];
        field[index] = vector;
        mean += vec2f(vector) / 9.0;
    }
    var best = field[4];
    var score = 1e10;
    for (var index = 0; index < 9; index++) {
        let vector = field[index];
        let disagreement = min(5.0, length(vec2f(vector) - mean));
        let error = errorAt(origin, vector, id.z) + 0.0015 * disagreement;
        if (error < score) { best = vector; score = error; }
    }
    let center = errorAt(origin, best, id.z);
    let left = vec2f(errorAt(origin, best - vec2i(1,0), id.z), errorAt(origin, best - vec2i(0,1), id.z));
    let right = vec2f(errorAt(origin, best + vec2i(1,0), id.z), errorAt(origin, best + vec2i(0,1), id.z));
    let peak = clamp(0.5 * (left-right) / max(left+right-2.0*center,vec2f(0.000001)),vec2f(-0.5),vec2f(0.5));
    filtered[2u * offset(vec2i(id.xy),grid) + id.z] = vec2f(best) + select(vec2f(0),peak,vec2f(center) <= min(left,right));
}

fn intensity(point: vec2f, direction: u32) -> f32 {
    let pos = vec2i(floor(point));
    let part = fract(point);
    let upper = mix(luma[offset(pos,level.size)][direction],luma[offset(pos+vec2i(1,0),level.size)][direction],part.x);
    let lower = mix(luma[offset(pos+vec2i(0,1),level.size)][direction],luma[offset(pos+1,level.size)][direction],part.x);
    return mix(upper,lower,part.y);
}

@compute @workgroup_size(8,8)
fn regularize(@builtin(global_invocation_id) id: vec3u) {
    let grid = (level.size+3u)/4u;
    if (any(id.xy >= grid)) { return; }
    let tile = vec2i(id.xy);
    let slot = 2u * offset(tile,grid) + id.z;
    let current = prior[slot];
    var sum = vec2f(0);
    var total = 0.0;
    for (var index = 0; index < 9; index++) {
        let neighbor = prior[2u*offset(tile+vec2i(index%3,index/3)-1,grid)+id.z];
        let dist = length(neighbor-current);
        let weight = 1.0/(1.0+0.25*dist);
        sum += neighbor*weight;
        total += weight;
    }
    let center = vec2f(tile * 4) + 1.5;
    let regularization = 0.025;
    var xx = regularization;
    var xy = 0.0;
    var yy = regularization;
    var rhs = regularization * (sum / total - current);
    for (var row = -2; row <= 2; row++) {
        for (var col = -2; col <= 2; col++) {
            let pos = center + vec2f(vec2i(col,row)) * 1.5;
            let end = pos + current;
            let other = 1u - id.z;
            let diff = intensity(pos,id.z) - intensity(end,other);
            let grad = 0.5 * vec2f(intensity(end + vec2f(1,0),other)-intensity(end - vec2f(1,0),other),
                                   intensity(end + vec2f(0,1),other)-intensity(end - vec2f(0,1),other));
            let weight = 1.0/(1.0+15.0*abs(diff));
            xx += grad.x * grad.x * weight;
            xy += grad.x * grad.y * weight;
            yy += grad.y * grad.y * weight;
            rhs += grad * diff * weight;
        }
    }
    let update = vec2f(yy*rhs.x-xy*rhs.y,xx*rhs.y-xy*rhs.x) / (xx*yy-xy*xy);
    next[slot] = current + clamp(update,vec2f(-1.5),vec2f(1.5));
}
`;

const kernels = new WeakMap();

export class FlowPyramid {
  constructor(device, half, fineLuma, historyViews, historyScale) {
    if (!kernels.has(device)) {
      const module = device.createShaderModule({ code: shader });
      kernels.set(device, ['downsample', 'search', 'propagate', 'regularize'].map(entryPoint =>
        device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } })));
    }
    this.pipelines = kernels.get(device);
    this.levels = [];
    let finer = half;
    for (let index = 0; index < 6; index++) {
      const size = finer.map(value => Math.ceil(value / 2));
      const tiles = size.map(value => Math.ceil(value / 4));
      const storage = bytes => device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE });
      const luma = storage(size[0] * size[1] * 8);
      const vectors = storage(tiles[0] * tiles[1] * 16);
      const filtered = storage(tiles[0] * tiles[1] * 16);
      const uniform = device.createBuffer({ size: 24, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.levels.push({ size, finer, tiles, luma, vectors, filtered, uniform });
      if (Math.max(...tiles) <= 2) break;
      finer = size;
    }
    this.seed = this.levels[0].filtered;
    this.dummy = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
    for (const [index, level] of this.levels.entries()) {
      const parent = this.levels[index + 1];
      device.queue.writeBuffer(level.uniform, 0, new Uint32Array([...level.size, ...level.finer, Number(!!parent), 4 << index]));
      const buffers = [level.uniform, this.levels[index - 1]?.luma || fineLuma, level.luma,
        parent?.filtered || this.dummy, level.vectors, level.filtered];
      const bind = (stage, bindings, extras = []) => device.createBindGroup({ layout: this.pipelines[stage].getBindGroupLayout(0),
        entries: [...bindings.map(binding => ({ binding, resource: { buffer: buffers[binding] } })), ...extras] });
      level.downsample = bind(0, [0, 1, 2]);
      level.search = new Map(historyViews.map(view => [view, bind(1, [0, 2, 3, 4],
        [{ binding: 8, resource: view }, { binding: 9, resource: { buffer: historyScale } }])]));
      level.propagate = bind(2, [0, 2, 4, 5]);
      level.iterations = [[level.filtered,level.vectors],[level.vectors,level.filtered]].map(([prior,next]) =>
        device.createBindGroup({ layout: this.pipelines[3].getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: level.uniform } }, { binding: 2, resource: { buffer: level.luma } },
          { binding: 6, resource: { buffer: prior } }, { binding: 7, resource: { buffer: next } }] }));
    }
  }

  encode(encoder, history) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipelines[0]);
    for (const level of this.levels) {
      pass.setBindGroup(0, level.downsample);
      pass.dispatchWorkgroups(Math.ceil(level.size[0] / 8), Math.ceil(level.size[1] / 8));
    }
    for (let index = this.levels.length - 1; index >= 0; index--) {
      const level = this.levels[index];
      for (const stage of [1, 2]) {
        pass.setPipeline(this.pipelines[stage]);
        pass.setBindGroup(0, stage === 1 ? level.search.get(history) : level.propagate);
        pass.dispatchWorkgroups(Math.ceil(level.tiles[0] / 8), Math.ceil(level.tiles[1] / 8), 2);
      }
      pass.setPipeline(this.pipelines[3]);
      for (let iteration = 0; iteration < 4; iteration++) {
        pass.setBindGroup(0, level.iterations[iteration % 2]);
        pass.dispatchWorkgroups(Math.ceil(level.tiles[0] / 8), Math.ceil(level.tiles[1] / 8), 2);
      }
    }
    pass.end();
  }

  destroy() {
    for (const level of this.levels) {
      for (const buffer of [level.uniform, level.luma, level.vectors, level.filtered]) buffer.destroy();
    }
    this.dummy.destroy();
  }
}
