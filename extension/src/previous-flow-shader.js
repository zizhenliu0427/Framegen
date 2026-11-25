export const flowShader = `
@group(0) @binding(0) var first: texture_2d<f32>;
@group(0) @binding(1) var last: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<storage, read_write> luma: array<vec2f>;
@group(0) @binding(4) var<storage, read_write> rawFlow: array<vec2i>;
@group(0) @binding(5) var<storage, read_write> cleanFlow: array<vec2f>;
@group(0) @binding(6) var output: texture_storage_2d<rgba8unorm, write>;

@group(0) @binding(7) var<uniform> phase: f32;
@group(0) @binding(8) var<storage, read> parentFlow: array<vec2i>;

fn halfSize() -> vec2i { return (vec2i(textureDimensions(first)) + 1) / 2; }
fn gridSize() -> vec2i { return (halfSize() + 7) / 8; }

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
    var samples: array<f32, 16>;
    for (var i = 0; i < 16; i++) {
        let pos = tile * 8 + vec2i(i % 4, i / 4) * 2;
        samples[i] = luma[indexAt(pos, size)][direction];
    }
    var best = vec2i(0);
    var score = matchCost(tile, best, direction);
    let parentGrid = (gridSize() + 1) / 2;
    let neighbor = tile % 2 * 2 - 1;
    for (var corner = 0; corner < 4; corner++) {
        let parentTile = tile / 2 + neighbor * vec2i(corner % 2, corner / 2);
        let candidate = parentFlow[u32(indexAt(parentTile, parentGrid)) * 2u + direction] * 2;
        let error = matchCost(tile, candidate, direction) + 0.001 * length(vec2f(candidate));
        if (error < score) { score = error; best = candidate; }
    }
    for (var step = 4; step >= 1; step /= 2) {
        let center = best;
        for (var y = -1; y <= 1; y++) {
            for (var x = -1; x <= 1; x++) {
                let candidate = center + vec2i(x, y) * step;
                var cost = length(vec2f(candidate)) * 0.001;
                for (var i = 0; i < 16; i++) {
                    let pos = tile * 8 + vec2i(i % 4, i / 4) * 2 + candidate;
                    cost += abs(samples[i] - luma[indexAt(pos, size)][1u - direction]);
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
    for (var y = 0; y < 8; y += 2) {
        for (var x = 0; x < 8; x += 2) {
            let p = tile * 8 + vec2i(x, y);
            cost += abs(luma[indexAt(p, size)][direction] - luma[indexAt(p + delta, size)][1u - direction]);
        }
    }
    return cost;
}

fn subpixel(left: f32, center: f32, right: f32) -> f32 {
    if (center > min(left, right)) { return 0.0; }
    return clamp(0.5 * (left - right) / max(left + right - 2.0 * center, 0.00001), -0.5, 0.5);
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
        let score = matchCost(tile, field[i], id.z) + 0.012 * disagreement;
        if (score < best) { best = score; selected = field[i]; }
    }
    let center = matchCost(tile, selected, id.z);
    let dx = vec2i(1, 0);
    let dy = vec2i(0, 1);
    let offset = vec2f(subpixel(matchCost(tile, selected - dx, id.z), center, matchCost(tile, selected + dx, id.z)),
                       subpixel(matchCost(tile, selected - dy, id.z), center, matchCost(tile, selected + dy, id.z)));
    cleanFlow[vectorIndex(tile, id.z)] = (vec2f(selected) + offset) * 2.0;
}

fn vectorAt(pos: vec2f, direction: u32) -> vec2f {
    let g = pos / 16.0 - 0.5;
    let tile = vec2i(floor(g));
    let f = fract(g);
    let a = vec2f(cleanFlow[vectorIndex(tile, direction)]);
    let b = vec2f(cleanFlow[vectorIndex(tile + vec2i(1, 0), direction)]);
    let c = vec2f(cleanFlow[vectorIndex(tile + vec2i(0, 1), direction)]);
    let d = vec2f(cleanFlow[vectorIndex(tile + 1, direction)]);
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

@compute @workgroup_size(8, 8)
fn interpolate(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(output))) { return; }
    let size = vec2f(textureDimensions(first));
    let p = vec2f(id.xy) + 0.5;
    let forward = vectorAt(p - phase * vectorAt(p, 0u), 0u);
    let backward = vectorAt(p - (1.0 - phase) * vectorAt(p, 1u), 1u);
    let a = p - phase * forward;
    let b = p - (1.0 - phase) * backward;
    let colorA = textureSampleLevel(first, linearSampler, a / size, 0).rgb;
    let colorB = textureSampleLevel(last, linearSampler, b / size, 0).rgb;
    let endA = a + forward;
    let endB = b + backward;
    let errorA = length(colorA - textureSampleLevel(last, linearSampler, endA / size, 0).rgb);
    let errorB = length(colorB - textureSampleLevel(first, linearSampler, endB / size, 0).rgb);
    let cycleA = length(forward + vectorAt(endA, 1u));
    let cycleB = length(backward + vectorAt(endB, 0u));
    let trustA = 1.0 / (1.0 + 8.0 * errorA + 0.25 * cycleA);
    let trustB = 1.0 / (1.0 + 8.0 * errorB + 0.25 * cycleB);
    let weightA = (1.0 - phase) * trustA;
    let weightB = phase * trustB;
    let rgb = mix(colorA, colorB, weightB / (weightA + weightB));
    textureStore(output, id.xy, vec4f(rgb, 1));
}
`;
