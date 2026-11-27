export const flowTileStride = 4;

const flowCommon = `
@group(0) @binding(0) var first: texture_2d<f32>;
@group(0) @binding(1) var last: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<storage, read_write> luma: array<vec2f>;
@group(0) @binding(4) var<storage, read_write> rawFlow: array<vec2i>;
@group(0) @binding(5) var<storage, read_write> cleanFlow: array<vec2f>;
@group(0) @binding(6) var output: texture_storage_2d<rgba8unorm, write>;

@group(0) @binding(7) var<uniform> phase: f32;
@group(0) @binding(8) var<storage, read> parentFlow: array<vec2f>;
@group(0) @binding(9) var denseOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var denseMotion: texture_2d<f32>;
@group(0) @binding(11) var<storage, read_write> projected: array<atomic<u32>>;
@group(0) @binding(12) var history: texture_2d<f32>;
@group(0) @binding(13) var<uniform> historyScale: f32;
@group(0) @binding(14) var<storage, read_write> fadeStrength: f32;

fn halfSize() -> vec2i { return (vec2i(textureDimensions(first)) + 1) / 2; }
var<workgroup> moments: array<vec4f,128>;
var<workgroup> deviations: array<vec2f,128>;
@compute @workgroup_size(128)
fn measureExposure(@builtin(local_invocation_index) lane: u32) {
    let size = textureDimensions(first);
    var accum = vec4f(0);
    var deviation = vec2f(0);
    for (var index = lane; index < 4096u; index += 128u) {
        let uv = (vec2f(vec2u(index % 64u,index / 64u)) + 0.5) / 64.0;
        let pixel = min(vec2u(uv * vec2f(size)), size - 1u);
        let weights = vec3f(0.2126,0.7152,0.0722);
        let previous = dot(textureLoad(first, pixel, 0).rgb, weights);
        let current = dot(textureLoad(last, pixel, 0).rgb, weights);
        accum += vec4f(previous, current, previous * previous, previous * current);
        deviation += vec2f(current * current, abs(current - previous));
    }
    moments[lane] = accum;
    deviations[lane] = deviation;
    for (var step = 64u; step > 0u; step >>= 1u) {
        workgroupBarrier();
        if (lane < step) { moments[lane] += moments[lane+step]; deviations[lane] += deviations[lane+step]; }
    }
    if (lane == 0u) {
        let means = moments[0] / 4096.0;
        let varA = max(0.0, means.z - means.x * means.x);
        let varB = max(0.0, deviations[0].x / 4096.0 - means.y * means.y);
        let cov = means.w - means.x * means.y;
        let gain = clamp(cov / max(0.0000001,varA), 0.0, 32.0);
        let residual = sqrt(max(0.0, varB + gain*gain*varA - 2.0*gain*cov));
        let change = abs(means.y-means.x) + abs(sqrt(varB)-sqrt(varA));
        let sameSign = abs(means.y - means.x) / max(deviations[0].y / 4096.0,0.00001);
        let strength = smoothstep(0.96,0.995,sameSign) * smoothstep(0.002,0.008,change) *
            (1.0 - smoothstep(0.4,0.8,residual / max(change,0.0001)));
        fadeStrength = strength;
    }
}
const tileStride = ${flowTileStride};
fn gridSize() -> vec2i { return (halfSize() + tileStride - 1) / tileStride; }
fn patchOrigin(tile: vec2i) -> vec2i { return tile * tileStride + (tileStride - 8) / 2; }

fn indexAt(p: vec2i, size: vec2i) -> i32 {
    let q = clamp(p, vec2i(0), size - 1);
    return q.y * size.x + q.x;
}

@compute @workgroup_size(8, 8)
fn prepare(@builtin(global_invocation_id) id: vec3u) {
    let p = vec2i(id.xy);
    if (any(p >= halfSize())) { return; }
    let uv = vec2f(p * 2 + 1) / vec2f(textureDimensions(first));
    let weights = vec3f(0.2126, 0.7152, 0.0722);
    luma[indexAt(p, halfSize())] = vec2f(dot(textureSampleLevel(first, linearSampler, uv, 0).rgb, weights),
                                        dot(textureSampleLevel(last, linearSampler, uv, 0).rgb, weights));
}

fn vectorIndex(tile: vec2i, direction: u32) -> u32 {
    return u32(indexAt(tile, gridSize())) * 2u + direction;
}

@compute @workgroup_size(8, 8)
fn estimate(@builtin(global_invocation_id) id: vec3u) {
    let tile = vec2i(id.xy);
    if (any(tile >= gridSize())) { return; }
    let size = halfSize();
    let direction = id.z;
    const patchSide = 8;
    var samples: array<f32, patchSide * patchSide>;
    for (var i = 0; i < patchSide * patchSide; i++) {
        let pos = patchOrigin(tile) + vec2i(i % patchSide, i / patchSide) * (8 / patchSide);
        samples[i] = luma[indexAt(pos, size)][direction];
    }
    var best = vec2i(0);
    var score = matchCost(tile, best, direction);
    let parentGrid = (halfSize() + 7) / 8;
    let parentOrigin = vec2i(floor((vec2f(tile) + 0.5) * f32(tileStride) / 8.0 - 0.5));
    for (var corner = 0; corner < 4; corner++) {
        let parentTile = parentOrigin + vec2i(corner % 2, corner / 2);
        let candidate = vec2i(round(parentFlow[u32(indexAt(parentTile, parentGrid)) * 2u + direction] * 2.0));
        let error = matchCost(tile, candidate, direction) + 0.001 * length(vec2f(candidate));
        if (error < score) { score = error; best = candidate; }
    }
    if (historyScale > 0.0) {
        let center = (vec2f(tile) + 0.5) * f32(tileStride * 2);
        let previousPixel = center + select(vec2f(0), vec2f(best * 2), direction == 1u);
        let older = textureSampleLevel(history, linearSampler, previousPixel / (vec2f(textureDimensions(history)) * 2.0), 0).zw;
        let candidate = vec2i(round(older * select(-0.5, 0.5, direction == 1u) * historyScale));
        let error = matchCost(tile, candidate, direction) + 0.001 * length(vec2f(candidate));
        if (error < score) { score = error; best = candidate; }
    }
    for (var step = 1; step >= 1; step /= 2) {
        let center = best;
        for (var y = -1; y <= 1; y++) {
            for (var x = -1; x <= 1; x++) {
                let candidate = center + vec2i(x, y) * step;
                var cost = length(vec2f(candidate)) * 0.001;
                for (var i = 0; i < patchSide * patchSide; i++) {
                    let pos = patchOrigin(tile) + vec2i(i % patchSide, i / patchSide) * (8 / patchSide) + candidate;
                    cost += abs(samples[i] - luma[indexAt(pos, size)][1u - direction]) * (16.0 / f32(patchSide * patchSide));
                }
                if (cost < score) { score = cost; best = candidate; }
            }
        }
    }
    rawFlow[vectorIndex(tile, direction)] = best;
}

fn matchCost(tile: vec2i, delta: vec2i, direction: u32) -> f32 {
    let size = halfSize();
    var cost = 0.0;
    const stride = 1;
    for (var y = 0; y < 8; y += stride) {
        for (var x = 0; x < 8; x += stride) {
            let p = patchOrigin(tile) + vec2i(x, y);
            cost += abs(luma[indexAt(p, size)][direction] - luma[indexAt(p + delta, size)][1u - direction]);
        }
    }
    return cost * f32(stride * stride) / 4.0;
}

fn subpixel(left: f32, center: f32, right: f32) -> f32 {
    if (center > min(left, right)) { return 0.0; }
    return clamp(0.5 * (left - right) / max(left + right - 2.0 * center, 0.00001), -0.5, 0.5);
}

fn intensity(image: texture_2d<f32>, pixel: vec2f, invSize: vec2f) -> f32 {
    return dot(textureSampleLevel(image, linearSampler, pixel * invSize, 0).rgb, vec3f(0.2126, 0.7152, 0.0722));
}

fn refine(source: texture_2d<f32>, targetImage: texture_2d<f32>, center: vec2f, initial: vec2f) -> vec2f {
    let invSize = 1.0 / vec2f(textureDimensions(source));
    var values: array<f32, 25>;
    var gradient: array<vec2f, 25>;
    var xx = 0.0002;
    var xy = 0.0;
    var yy = 0.0002;
    for (var sample = 0; sample < 25; sample++) {
        let pos = center + vec2f(vec2i(sample % 5 - 2, sample / 5 - 2)) * 2.0;
        values[sample] = intensity(source, pos, invSize);
        let grad = 0.5 * vec2f(intensity(source, pos + vec2f(1,0), invSize) - intensity(source, pos - vec2f(1,0), invSize),
                               intensity(source, pos + vec2f(0,1), invSize) - intensity(source, pos - vec2f(0,1), invSize));
        gradient[sample] = grad;
        xx += grad.x * grad.x;
        xy += grad.x * grad.y;
        yy += grad.y * grad.y;
    }
    var vector = initial;
    var best = initial;
    var bestError = 1e10;
    for (var iteration = 0; iteration < 4; iteration++) {
        var residual = vec2f(0);
        var error = 0.0;
        for (var sample = 0; sample < 25; sample++) {
            let pos = center + vec2f(vec2i(sample % 5 - 2, sample / 5 - 2)) * 2.0;
            let diff = values[sample] - intensity(targetImage, pos + vector, invSize);
            residual += gradient[sample] * diff;
            error += abs(diff);
        }
        if (error >= bestError) { break; }
        bestError = error;
        best = vector;
        let step = vec2f(yy * residual.x - xy * residual.y, xx * residual.y - xy * residual.x) / (xx * yy - xy * xy);
        vector += clamp(step, vec2f(-1), vec2f(1));
    }
    return best;
}

@compute @workgroup_size(8, 8)
fn filterVectors(@builtin(global_invocation_id) id: vec3u) {
    let tile = vec2i(id.xy);
    if (any(tile >= gridSize())) { return; }
    var field: array<vec2i, 9>;
    var sum = vec2i(0);
    for (var i = 0; i < 9; i++) {
        field[i] = rawFlow[vectorIndex(tile + vec2i(i / 3, i % 3) - 1, id.z)];
        sum += field[i];
    }
    var best = 1e10;
    var selected = field[4];
    for (var i = 0; i < 9; i++) {
        let disagreement = length(vec2f(field[i] * 9 - sum)) / 9.0;
        let score = matchCost(tile, field[i], id.z) + 0.012 * min(disagreement, 4.0);
        if (score < best) { best = score; selected = field[i]; }
    }
    for (var radius = 2; radius <= 8; radius *= 2) {
        for (var index = 0; index < 8; index++) {
            let axis = array<vec2i,8>(vec2i(1,0),vec2i(-1,0),vec2i(0,1),vec2i(0,-1),
                vec2i(1,1),vec2i(-1,1),vec2i(1,-1),vec2i(-1,-1))[index];
            let vector = rawFlow[vectorIndex(tile + radius * axis, id.z)];
            if (all(vector == selected)) { continue; }
            let cost = matchCost(tile, vector, id.z) + 0.025 + 0.002 * f32(radius);
            if (cost < best) { selected = vector; best = cost; }
        }
    }
    let center = matchCost(tile, selected, id.z);
    let dx = vec2i(1, 0);
    let dy = vec2i(0, 1);
    let offset = vec2f(subpixel(matchCost(tile, selected - dx, id.z), center, matchCost(tile, selected + dx, id.z)),
                       subpixel(matchCost(tile, selected - dy, id.z), center, matchCost(tile, selected + dy, id.z)));
    var vector = (vec2f(selected) + offset) * 2.0;
    let tileCenter = (vec2f(tile) + 0.5) * f32(tileStride * 2);
    if (id.z == 0u) { vector = refine(first, last, tileCenter, vector); }
    else { vector = refine(last, first, tileCenter, vector); }
    cleanFlow[vectorIndex(tile, id.z)] = vector;
}

fn densifyAt(pixel: vec2f, direction: u32, source: texture_2d<f32>, other: texture_2d<f32>) -> vec2f {
    let invSize = 1.0 / vec2f(textureDimensions(first));
    let grid = pixel / f32(tileStride * 2) - 0.5;
    let origin = vec2i(floor(grid));
    let fraction = fract(grid);
    let color = textureSampleLevel(source, linearSampler, pixel * invSize, 0).rgb;
    var sum = vec2f(0);
    var weights = 0.0;
    for (var corner = 0; corner < 4; corner++) {
        let delta = vec2i(corner % 2, corner / 2);
        let vector = cleanFlow[vectorIndex(origin + delta, direction)];
        let channels = abs(color - textureSampleLevel(other, linearSampler, (pixel + vector) * invSize, 0).rgb);
        let error = dot(channels, vec3f(0.25, 0.5, 0.25));
        let spatial = select(1.0 - fraction, fraction, delta != vec2i(0));
        let weight = max(0.04, spatial.x * spatial.y) / (0.0002 + error * error);
        sum += vector * weight;
        weights += weight;
    }
    return sum / weights;
}

@compute @workgroup_size(8,8)
fn densify(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(denseOut))) { return; }
    let pixel = vec2f(id.xy * 2u + 1u);
    textureStore(denseOut, id.xy, vec4f(densifyAt(pixel, 0u, first, last), densifyAt(pixel, 1u, last, first)));
}

fn vectorAt(pos: vec2f, direction: u32) -> vec2f {
    let motion = textureSampleLevel(denseMotion, linearSampler, pos / (vec2f(textureDimensions(denseMotion)) * 2.0), 0);
    return select(motion.xy, motion.zw, direction != 0u);
}

@compute @workgroup_size(8,8)
fn project(@builtin(global_invocation_id) id: vec3u) {
    let grid = textureDimensions(denseMotion);
    if (any(id.xy >= grid)) { return; }
    let source = vec2f(id.xy * 2u + 1u);
    let direction = id.z;
    let vector = vectorAt(source, direction);
    let end = source + vector;
    let cycle = length(vector + vectorAt(end, 1u - direction));
    let dst = vec2f(id.xy) + 0.5 * select(phase, 1.0 - phase, direction != 0u) * vector;
    let origin = vec2i(floor(dst));
    let part = fract(dst);
    let size = vec2f(textureDimensions(first));
    let rgbA = textureSampleLevel(first, linearSampler, select(source, end, direction != 0u) / size, 0).rgb;
    let rgbB = textureSampleLevel(last, linearSampler, select(end, source, direction != 0u) / size, 0).rgb;
    let trust = 1.0 / (1.0 + 5.0 * length(rgbA - rgbB) + 0.15 * cycle);
    let speed = min(1.0, log2(1.0 + length(vector)) / 8.0);
    let sourceIndex = id.y * grid.x + id.x;
    for (var corner = 0; corner < 4; corner++) {
        let delta = vec2i(corner % 2, corner / 2);
        let cell = origin + delta;
        if (any(cell < vec2i(0)) || any(cell >= vec2i(grid))) { continue; }
        let weight = select(1.0 - part, part, delta != vec2i(0));
        let coverage = weight.x * weight.y;
        if (coverage < 0.04) { continue; }
        let priority = u32(1.0 + 254.0 * (0.24 * trust + 0.62 * speed + 0.14 * coverage));
        let address = 2u * (u32(cell.y) * grid.x + u32(cell.x)) + direction;
        atomicMax(&projected[address], (priority << 24u) | sourceIndex);
    }
}

fn projectedVector(pixel: vec2u, direction: u32) -> vec3f {
    let grid = textureDimensions(denseMotion);
    let key = atomicLoad(&projected[2u * (pixel.y * grid.x + pixel.x) + direction]);
    let index = key & 0xffffffu;
    let vector = textureLoad(denseMotion, vec2u(index % grid.x, index / grid.x), 0);
    return vec3f(select(vector.xy, vector.zw, direction != 0u), f32(key >> 24u) / 255.0);
}
fn trajectoryError(pixel: vec2f, vector: vec2f, size: vec2f) -> f32 {
    let start = pixel - phase * vector;
    let end = start + vector;
    var difference = 0.0;
    for (var sample = 0; sample < 5; sample++) {
        let offset = array<vec2f,5>(vec2f(0),vec2f(2,0),vec2f(-2,0),vec2f(0,2),vec2f(0,-2))[sample];
        let rgbA = textureSampleLevel(first, linearSampler, (start + offset) / size, 0).rgb;
        let rgbB = textureSampleLevel(last, linearSampler, (end + offset) / size, 0).rgb;
        difference += length(rgbA - rgbB);
    }
    let outside = any(start < vec2f(0.5)) || any(start > size - 0.5) ||
                  any(end < vec2f(0.5)) || any(end > size - 0.5);
    return difference * 0.2 + select(0.0, 0.3, outside);
}

fn projectedAt(pixel: vec2f, direction: u32) -> vec3f {
    let grid = vec2i(textureDimensions(denseMotion));
    let coordinate = pixel * 0.5 - 0.5;
    let lower = vec2i(floor(coordinate));
    let part = fract(coordinate);
    let anchor = projectedVector(vec2u(clamp(vec2i(floor(coordinate + 0.5)), vec2i(0), grid - 1)), direction);
    var sum = vec2f(0);
    var total = 0.0;
    for (var corner = 0; corner < 4; corner++) {
        let delta = vec2i(corner % 2, corner / 2);
        let sample = projectedVector(vec2u(clamp(lower + delta, vec2i(0), grid - 1)), direction);
        let spatial = select(1.0 - part, part, delta != vec2i(0));
        let agreement = select(1.0, 1.0 / (1.0 + 0.15 * length(anchor.xy - sample.xy)), anchor.z > 0.0);
        let weight = spatial.x * spatial.y * sample.z * agreement;
        sum += sample.xy * weight;
        total += weight;
    }
    return vec3f(sum / max(total, 0.00001), total);
}

fn lookupProjection(pixel: vec2f, direction: u32, size: vec2f) -> vec3f {
    let center = vec2i(pixel / 2.0);
    let grid = vec2i(textureDimensions(denseMotion));
    var best = vec2f(0);
    var weight = 0.0;
    for (var row = -1; row <= 1; row++) {
        for (var col = -1; col <= 1; col++) {
            let cell = clamp(center + vec2i(col,row), vec2i(0), grid - 1);
            let candidate = projectedVector(vec2u(cell), direction);
            if (candidate.z == 0.0) { continue; }
            let vector = candidate.xy * select(1.0,-1.0,direction != 0u);
            let src = pixel + select(-phase, 1.0-phase, direction != 0u) * vector;
            let landing = length(vectorAt(src,direction) - candidate.xy) * select(phase,1.0-phase,direction != 0u);
            let consistency = 1.0 / (1.0 + 0.30 * landing);
            let error = trajectoryError(pixel, vector, size);
            let score = candidate.z * consistency / (1.0 + 5.0 * error) *
                (1.0 + 0.20 * log2(1.0 + length(vector)));
            if (score > weight) { best = candidate.xy; weight = score; }
        }
    }
    return vec3f(best, min(1.0,weight));
}

fn trajectoryColor(pixel: vec2f, vector: vec2f, size: vec2f) -> vec3f {
    let start = pixel - phase * vector;
    return mix(textureSampleLevel(first, linearSampler, start / size, 0).rgb,
               textureSampleLevel(last, linearSampler, (start + vector) / size, 0).rgb, phase);
}

fn foregroundConfidence(pixel: vec2f, vector: vec2f, direction: u32, size: vec2f, projection: f32) -> f32 {
    let start = pixel - phase * vector;
    let end = start + vector;
    let src = select(start, end, direction != 0u);
    let atSource = vectorAt(src, direction) * select(1.0, -1.0, direction != 0u);
    let landingError = length(atSource - vector) * select(phase, 1.0 - phase, direction != 0u);
    let posConfidence = 1.0 - smoothstep(0.8, 3.5, landingError);
    let colorError = trajectoryError(pixel, vector, size);
    return posConfidence * (1.0 - smoothstep(0.035,0.19,colorError)) * projection;
}
`;

const guideAt = (texture, at) => `textureSampleLevel(${texture}, linearSampler, ${at} / size, 0).rgb`;

function interpolateKernel(hdr) {
  const color = hdr ? (texture, at) => `planes(${at}, ${texture === 'last'})` : guideAt;
  const trajectory = hdr ? 'trajectoryPlanes' : 'trajectoryColor';
  const head = hdr ? `
fn synthesize(p: vec2f) -> vec3f {
    let size = vec2f(textureDimensions(first));
    if (fadeStrength > 0.90) { return vec3f(mix(planes(p, false), planes(p, true), phase), 1.0); }` : `
@compute @workgroup_size(8, 8)
fn interpolate(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(output))) { return; }
    let size = vec2f(textureDimensions(first));
    let p = vec2f(id.xy) + 0.5;
    if (fadeStrength > 0.90) {
        let directA = textureLoad(first, id.xy, 0).rgb;
        let directB = textureLoad(last, id.xy, 0).rgb;
        textureStore(output, id.xy, vec4f(mix(directA, directB, phase), 1.0));
        return;
    }`;
  return `${head}
    let forward = vectorAt(p - phase * vectorAt(p, 0u), 0u);
    let backward = vectorAt(p - (1.0 - phase) * vectorAt(p, 1u), 1u);
    let a = p - phase * forward;
    let b = p - (1.0 - phase) * backward;
    let colorA = ${color('first', 'a')};
    let colorB = ${color('last', 'b')};
    var coverage = 1.0;
    let endA = a + forward;
    let endB = b + backward;
    let errorA = length(${hdr ? guideAt('first', 'a') : 'colorA'} - ${guideAt('last', 'endA')});
    let errorB = length(${hdr ? guideAt('last', 'b') : 'colorB'} - ${guideAt('first', 'endB')});
    let cycleA = length(forward + vectorAt(endA, 1u));
    let cycleB = length(backward + vectorAt(endB, 0u));
    let trustA = 1.0 / (1.0 + 8.0 * errorA + 0.25 * cycleA);
    let trustB = 1.0 / (1.0 + 8.0 * errorB + 0.25 * cycleB);
    let weightA = (1.0 - phase) * trustA;
    let weightB = phase * trustB;
    var rgb = mix(colorA, colorB, weightB / (weightA + weightB));
    var projectedA = projectedAt(p, 0u);
    var projectedB = projectedAt(p, 1u);
    if (max(length(forward), length(backward)) > 20.0 && length(forward + backward) > 8.0) {
        projectedA = lookupProjection(p, 0u, size);
        projectedB = lookupProjection(p, 1u, size);
    }
    let projectedSpeed = max(length(projectedA.xy), length(projectedB.xy));
    let localSpeed = max(length(forward), length(backward));
    let crossing = projectedSpeed > 3.0 && (projectedSpeed > localSpeed + 1.5 ||
        max(length(projectedA.xy - forward), length(projectedB.xy - backward)) > 3.0);
    if (length(forward + backward) > 0.75 || crossing) {
        var best = forward;
        var cost = trajectoryError(p, forward, size);
        let reverseCost = trajectoryError(p, -backward, size);
        if (reverseCost < cost) { best = -backward; cost = reverseCost; }
        if (projectedA.z == 0.0 && projectedB.z == 0.0 && phase > 0.0 && phase < 1.0) { coverage = 0.0; }
        for (var side = 0; side < 2; side++) {
            let candidate = select(projectedA, vec3f(-projectedB.xy, projectedB.z), side != 0);
            if (candidate.z <= 0.0) { continue; }
            let candidateCost = trajectoryError(p, candidate.xy, size) + 0.008 * (1.0 - candidate.z);
            if (candidateCost < cost) { best = candidate.xy; cost = candidateCost; }
        }
        if (cost > 0.018) {
            for (var direction = 0u; direction < 2u; direction++) {
                let source = select(a, b, direction != 0u);
                let tile = vec2i(floor(source / f32(tileStride * 2) - 0.5));
                for (var corner = 0; corner < 4; corner++) {
                    let neighbor = tile + vec2i(corner % 2, corner / 2);
                    let vector = cleanFlow[vectorIndex(neighbor, direction)] * select(1.0, -1.0, direction != 0u);
                    if (length(vector - best) < 0.5) { continue; }
                    let candidateCost = trajectoryError(p, vector, size) + 0.006;
                    if (candidateCost < cost) { best = vector; cost = candidateCost; }
                }
            }
        }
        let staticCost = trajectoryError(p, vec2f(0), size) + 0.015;
        if (staticCost < cost) { best = vec2f(0); cost = staticCost; }
        let confidence = 1.0 - smoothstep(0.03, 0.20, cost);
        rgb = mix(rgb, ${trajectory}(p, best, size), confidence);
        if (min(projectedA.z, projectedB.z) > 0.0) {
            let guided = (projectedA.xy * projectedA.z - projectedB.xy * projectedB.z) / (projectedA.z + projectedB.z);
            let guideError = trajectoryError(p, guided, size);
            let consistent = 1.0 / (1.0 + 0.18 * length(projectedA.xy + projectedB.xy));
            let support = consistent * clamp((cost + 0.025) / (guideError + 0.025), 0.0, 1.0);
            rgb = mix(rgb, ${trajectory}(p, guided, size), support);
        }
        if (projectedA.z == 0.0 && projectedB.z > 0.0) {
            let only = ${color('last', '(p - (1.0 - phase) * projectedB.xy)')};
            rgb = mix(rgb, only, smoothstep(0.0, 0.15, phase) * projectedB.z);
        } else if (projectedB.z == 0.0 && projectedA.z > 0.0) {
            let only = ${color('first', '(p - phase * projectedA.xy)')};
            rgb = mix(rgb, only, smoothstep(0.0, 0.15, 1.0 - phase) * projectedA.z);
        }
        if (crossing) {
            let movingA = foregroundConfidence(p, projectedA.xy, 0u, size, smoothstep(0.15,0.65,projectedA.z)) *
                smoothstep(0.45,0.9,length(projectedA.xy) / projectedSpeed);
            let movingB = foregroundConfidence(p, -projectedB.xy, 1u, size, smoothstep(0.15,0.65,projectedB.z)) *
                smoothstep(0.45,0.9,length(projectedB.xy) / projectedSpeed);
            let combined = (movingA * ${trajectory}(p, projectedA.xy, size) + movingB * ${trajectory}(p, -projectedB.xy, size)) /
                max(0.00001,movingA+movingB);
            rgb = mix(rgb, combined, max(movingA,movingB));
        }
    }
    ${hdr ? 'return vec3f(rgb, coverage);' : 'textureStore(output, id.xy, vec4f(rgb, coverage));'}
}
`;
}

export const flowShader = flowCommon + interpolateKernel(false);

// 10-bit I420 output for an HDR source: every decision stays on the 8-bit guide, and the same positions and weights
// are applied to the decoded planes (two codes per u32, Y then U then V, chroma sited at the centre of its 2x2 block).
const hdrKernels = `
@group(0) @binding(15) var<storage, read> previousPlanes: array<u32>;
@group(0) @binding(16) var<storage, read> currentPlanes: array<u32>;
@group(0) @binding(17) var lumaOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var chromaOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(19) var lumaFilled: texture_2d<f32>;
@group(0) @binding(20) var chromaFilled: texture_2d<f32>;
@group(0) @binding(21) var<storage, read_write> packed: array<u32>;

var<private> chromaPass: bool;

fn planeCode(index: u32, second: bool) -> f32 {
    var word: u32;
    if (second) { word = currentPlanes[index / 2u]; } else { word = previousPlanes[index / 2u]; }
    return f32((word >> ((index % 2u) * 16u)) & 1023u);
}

fn planeSample(at: vec2f, dims: vec2u, base: u32, second: bool) -> f32 {
    let q = clamp(at, vec2f(0), vec2f(dims - 1u));
    let f = fract(q);
    let lo = vec2u(floor(q));
    let hi = min(lo + 1u, dims - 1u);
    let row0 = base + lo.y * dims.x;
    let row1 = base + hi.y * dims.x;
    return mix(mix(planeCode(row0 + lo.x, second), planeCode(row0 + hi.x, second), f.x),
               mix(planeCode(row1 + lo.x, second), planeCode(row1 + hi.x, second), f.x), f.y);
}

fn planes(pos: vec2f, second: bool) -> vec2f {
    let size = textureDimensions(lumaOut);
    if (chromaPass) {
        let at = pos * 0.5 - 0.5;
        let area = size.x * size.y;
        return vec2f(planeSample(at, size / 2u, area, second), planeSample(at, size / 2u, area + area / 4u, second)) / 1023.0;
    }
    return vec2f(planeSample(pos - 0.5, size, 0u, second) / 1023.0, 0.0);
}

fn trajectoryPlanes(pixel: vec2f, vector: vec2f, size: vec2f) -> vec2f {
    let start = pixel - phase * vector;
    return mix(planes(start, false), planes(start + vector, true), phase);
}
${interpolateKernel(true)}
@compute @workgroup_size(8, 8)
fn interpolateHdr(@builtin(global_invocation_id) id: vec3u) {
    chromaPass = id.z != 0u;
    let dims = select(textureDimensions(lumaOut), textureDimensions(chromaOut), chromaPass);
    if (any(id.xy >= dims)) { return; }
    let result = synthesize((vec2f(id.xy) + 0.5) * select(1.0, 2.0, chromaPass));
    if (chromaPass) { textureStore(chromaOut, id.xy, vec4f(result.xy, 0.0, result.z)); }
    else { textureStore(lumaOut, id.xy, vec4f(result.x, 0.0, 0.0, result.z)); }
}

fn stationaryDetail(pixel: vec2u, size: vec2u) -> bool {
    var low = 1023.0;
    var high = 0.0;
    for (var tap = 0u; tap < 5u; tap++) {
        let offset = array<vec2i,5>(vec2i(0),vec2i(-3,0),vec2i(3,0),vec2i(0,-3),vec2i(0,3))[tap];
        let coord = vec2u(clamp(vec2i(pixel) + offset, vec2i(0), vec2i(size) - 1));
        let index = coord.y * size.x + coord.x;
        let before = planeCode(index, false);
        if (abs(before - planeCode(index, true)) > 5.0) { return false; }
        low = min(low, before);
        high = max(high, before);
    }
    return high - low > 12.0;
}

fn packCode(pixel: vec2u, dims: vec2u, base: u32, step: u32, value: f32, size: vec2u) -> u32 {
    let synthesized = clamp(value * 1023.0, 0.0, 1023.0);
    let index = base + pixel.y * dims.x + pixel.x;
    let before = planeCode(index, false);
    let after = planeCode(index, true);
    let anchor = mix(before, after, phase);
    if (abs(before - after) <= 5.0 && abs(synthesized - anchor) > 1.0 && stationaryDetail(pixel * step, size)) {
        return u32(round(anchor));
    }
    return u32(round(synthesized));
}

@compute @workgroup_size(8, 8)
fn packHdr(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(lumaFilled);
    let chroma = id.z != 0u;
    let dims = select(size, size / 2u, chroma);
    let pixel = vec2u(id.x * 2u, id.y);
    if (any(pixel >= dims)) { return; }
    let area = size.x * size.y;
    let base = select(0u, area + select(0u, area / 4u, id.z == 2u), chroma);
    let channel = select(0u, id.z - 1u, chroma);
    var codes = vec2u(0);
    for (var k = 0u; k < 2u; k++) {
        let at = pixel + vec2u(k, 0u);
        var texel: vec4f;
        if (chroma) { texel = textureLoad(chromaFilled, at, 0); } else { texel = textureLoad(lumaFilled, at, 0); }
        codes[k] = packCode(at, dims, base, select(1u, 2u, chroma), texel[channel], size);
    }
    packed[(base + pixel.y * dims.x + pixel.x) / 2u] = codes.x | (codes.y << 16u);
}
`;

export const flowHdrShader = flowCommon + hdrKernels;
