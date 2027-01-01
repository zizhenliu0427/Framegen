// Raw vector textures stack the two search directions vertically. Filtered vectors
// share one RGBA texel per tile so interpolation can sample both directions.
export const vertex = `#version 300 es
void main() {
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const common = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform float motionStep;
ivec2 pixel() { return ivec2(gl_FragCoord.xy); }
vec4 fetchFloat(highp usampler2D tex, ivec2 pos) {
    return uintBitsToFloat(texelFetch(tex, pos, 0));
}
vec4 fetchAt(highp usampler2D tex, ivec2 pos) {
    return fetchFloat(tex, clamp(pos, ivec2(0), textureSize(tex, 0) - 1));
}
`;
const header = common + 'out vec4 result;\n';
const floatBitsHeader = common + 'out highp uvec4 result;\n';
const vectorHeader = common + 'out highp ivec2 result;\n';

const packedCoords = `
ivec2 rowStart(ivec2 encoded, int height, out int dir) {
    dir = int(encoded.y >= height);
    return ivec2((encoded.x / 2 - 1) * 8 + encoded.x % 2, encoded.y - dir * height);
}
`;

export const prepare = legacy => floatBitsHeader + packedCoords + `
uniform sampler2D first, last;
uniform ivec2 levelSize;
float luminance(sampler2D frame, ivec2 pos, ivec2 halfSize) {
    vec2 uv = ((vec2(clamp(pos, ivec2(0), halfSize-1)) + 0.5) * motionStep) / vec2(textureSize(frame, 0));
    vec3 weights = vec3(0.2126, 0.7152, 0.0722);
    return dot(textureLod(frame, uv, 0.0).rgb, weights);
}
vec4 lumaWord(sampler2D frame, ivec2 start, ivec2 halfSize) {
    return vec4(luminance(frame,start,halfSize), luminance(frame,start+ivec2(2,0),halfSize),
                luminance(frame,start+ivec2(4,0),halfSize), luminance(frame,start+ivec2(6,0),halfSize));
}
void main() {
    ivec2 halfSize = levelSize;
    int dir;
    ivec2 start = rowStart(pixel(),halfSize.y,dir);
    vec4 word = dir == 0 ? lumaWord(first,start,halfSize) : lumaWord(last,start,halfSize);
    result = ${legacy ? 'floatBitsToUint(word)' : 'uvec4(round(word * 65535.0))'};
}`;

// The reference path preserves the float rounding boundaries used by WebGPU Legacy.
const pyramidFormat = legacy => legacy ? `
#define LUMA float
#define WORD vec4
#define LOAD(p) fetchFloat(finer, p)
#define STORE(w) floatBitsToUint(w)
#define AVERAGE(a,b,c,d) (0.25 * (abs(abs(a + b) + c) + d))
` : `
#define LUMA uint
#define WORD uvec4
#define LOAD(p) texelFetch(finer, p, 0)
#define STORE(w) (w)
#define AVERAGE(a,b,c,d) ((a + b + c + d + 2u) >> 2u)
`;

export const downsample = legacy => floatBitsHeader + packedCoords + pyramidFormat(legacy) + `
uniform highp usampler2D finer;
uniform ivec2 levelSize;
LUMA finerAt(ivec2 pos, int dir) {
    ivec2 src = clamp(pos,ivec2(0),levelSize-1);
    ivec2 packed = ivec2((src.x >> 3)*2+2+(src.x&1),src.y+dir*levelSize.y);
    return LOAD(packed)[(src.x & 7) >> 1];
}
LUMA shrink(ivec2 pos, int dir) {
    ivec2 src = clamp(pos,ivec2(0),(levelSize+1)/2-1)*2;
    return AVERAGE(finerAt(src,dir), finerAt(src+ivec2(1,0),dir),
                   finerAt(src+ivec2(0,1),dir), finerAt(src+1,dir));
}
WORD gatherColumns(ivec2 word, bool odd) {
    WORD left = LOAD(word);
    WORD right = LOAD(word+ivec2(2,0));
    return odd ? WORD(left.yw,right.yw) : WORD(left.xz,right.xz);
}
void main() {
    int dir;
    ivec2 start = rowStart(pixel(),(levelSize.y+1)/2,dir);
    if (start.x < 0 || start.x+6 >= (levelSize.x+1)/2) {
        result = STORE(WORD(shrink(start,dir),shrink(start+ivec2(2,0),dir),
                            shrink(start+ivec2(4,0),dir),shrink(start+ivec2(6,0),dir)));
        return;
    }
    ivec2 top = ivec2((start.x >> 3)*4+2,start.y*2 + dir*levelSize.y);
    ivec2 bottom = ivec2(top.x,min(start.y*2+1,levelSize.y-1) + dir*levelSize.y);
    bool odd = (start.x & 1) != 0;
    WORD mean = AVERAGE(gatherColumns(top,odd),gatherColumns(top+ivec2(1,0),odd),
                        gatherColumns(bottom,odd),gatherColumns(bottom+ivec2(1,0),odd));
    result = STORE(mean);
}`;

const matching = legacy => `
uniform ivec2 levelSize;
uniform highp usampler2D packedLuma;
ivec2 rawDirectionAt(highp isampler2D tex, ivec2 tile, int dir) {
    ivec2 grid = textureSize(tex, 0) / ivec2(1, 2);
    return texelFetch(tex, clamp(tile, ivec2(0), grid - 1) + ivec2(0, dir * grid.y), 0).xy;
}
vec4 referenceBlock[4];
vec4 lumaAt(ivec2 pos) {
    return ${legacy ? 'fetchFloat(packedLuma,pos)' : 'vec4(texelFetch(packedLuma,pos,0)) * (1.0 / 65535.0)'};
}
int columnOffset(int row) { return ${legacy ? '0' : 'row & 1'}; }
void loadReference(ivec2 tile, int dir) {
    for (int row=0; row<4; row++) {
        int sourceRow = min(tile.y*8+2*row, levelSize.y-1)+dir*levelSize.y;
        referenceBlock[row] = lumaAt(ivec2(tile.x*2+2+columnOffset(row),sourceRow));
    }
}
float matchCost(ivec2 tile, ivec2 delta, int dir, float penalty, float limit) {
    float score = penalty;
    ivec2 origin = tile * 8 + delta;
    for (int sampleRow=0; sampleRow<4; sampleRow++) {
        int start = clamp(origin.x + columnOffset(sampleRow), -7, levelSize.x);
        int word = ((start + 8) >> 3) * 2 + (start & 1);
        int lane = (start & 7) >> 1;
        int row = clamp(origin.y+sampleRow*2,0,levelSize.y-1)+(1-dir)*levelSize.y;
        vec4 values = lumaAt(ivec2(word,row));
        if (lane != 0) {
            vec4 next = lumaAt(ivec2(word+2,row));
            if (lane == 1) values = vec4(values.yzw,next.x);
            else if (lane == 2) values = vec4(values.zw,next.xy);
            else values = vec4(values.w,next.xyz);
        }
        vec4 errors = abs(referenceBlock[sampleRow] - values);
        score += errors.x;
        score += errors.y;
        score += errors.z;
        score += errors.w;
        if (score >= limit) break;
    }
    return score;
}
float matchCost(ivec2 tile, ivec2 delta, int dir, float penalty) {
    return matchCost(tile, delta, dir, penalty, 1e10);
}
`;

// The coarse and final searches use different neighborhoods in the reference implementation.
export function search(fine, splitRows, legacy) {
    const output = splitRows ? common + 'out highp uvec2 result;\n' : vectorHeader;
    return output + matching(legacy) + `
uniform highp isampler2D parentField;
uniform bool hasParent;
ivec2 searchTile(ivec2 tile, int dir, out float score) {
    ivec2 best = ivec2(0);
    score = matchCost(tile, best, dir, 0.0);
    // Zero is the lower bound for the sum of absolute differences plus the displacement penalty.
    if (score == 0.0) return best;
    if (hasParent) {
        ivec2 neighbor = (tile % 2) * 2 - 1;
        for (int corner = 0; corner < 4; corner++) {
            ivec2 parentTile = tile / 2 + neighbor * ivec2(corner % 2, corner / 2);
            ivec2 candidate = 2 * ivec2(rawDirectionAt(parentField, parentTile, dir));
            if (all(equal(candidate, best))) continue;
            float penalty = 0.001 * length(vec2(candidate));
            float cost = ${fine ? 'matchCost(tile, candidate, dir, 0.0, score) + penalty' : 'matchCost(tile, candidate, dir, penalty, score)'};
            if (cost < score) { score = cost; best = candidate; }
        }
    }
    ${fine ? 'for (int stepSize = 4; stepSize >= 1; stepSize /= 2) {' : '{ const int stepSize = 1;'}
        ivec2 seed = best;
        const int radius = ${fine ? 1 : 3};
        ${splitRows ? '{ int y = pixel().x % 7 - 3;' : 'for (int y = -radius; y <= radius; y++) {'}
            for (int x = -radius; x <= radius; x++) {
                ivec2 candidate = seed + ivec2(x, y) * stepSize;
                ${fine ? '' : 'if (all(equal(candidate, best))) continue;'}
                float cost = matchCost(tile, candidate, dir, 0.001 * length(vec2(candidate)), score);
                if (cost < score) { score = cost; best = candidate; }
            }
        }
    }
    return best;
}
void main() {
    int rows = (levelSize.y + 7) / 8;
    ivec2 tile = pixel();
    ${splitRows ? 'tile.x /= 7;' : ''}
    int dir = int(tile.y >= rows);
    tile.y -= dir * rows;
    loadReference(tile,dir);
    float score;
    ivec2 winner = searchTile(tile, dir, score);
    result = ${splitRows ? 'uvec2((uint(winner.x) & 65535u) | (uint(winner.y) << 16u), floatBitsToUint(score))' : 'winner'};
}`;
}

export const chooseRow = vectorHeader + `
uniform highp usampler2D rowWinners;
void main() {
    ivec2 start = pixel()*ivec2(7,1);
    uvec2 best = texelFetch(rowWinners,start,0).xy;
    for (int col=1; col<7; col++) {
        uvec2 candidate = texelFetch(rowWinners,start+ivec2(col,0),0).xy;
        if (uintBitsToFloat(candidate.y) < uintBitsToFloat(best.y)) best = candidate;
    }
    result = ivec2(int(best.x << 16u) >> 16,int(best.x) >> 16);
}`;

export const filter = legacy => floatBitsHeader + matching(legacy) + `
uniform highp isampler2D rawField;
uniform bool reversed;
float subpixel(float left, float center, float right) {
    if (center > min(left, right)) return 0.0;
    return clamp(0.5 * (left - right) / max(left + right - 2.0 * center, 0.00001), -0.5, 0.5);
}
vec2 refine(int dir) {
    ivec2 tile = pixel(), field[9], sum = ivec2(0);
    for (int i = 0; i < 9; i++) {
        field[i] = ivec2(rawDirectionAt(rawField, tile + ivec2(i / 3, i % 3) - 1, dir));
        sum += field[i];
    }
    float best = 1e10, center = 0.0;
    ivec2 selected = field[4];
    for (int i = 0; i < 9; i++) {
        if (i > 0 && all(equal(field[i], selected))) continue;
        float disagreement = length(vec2(field[i] * 9 - sum)) / 9.0;
        float cost = matchCost(tile, field[i], dir, 0.0, best);
        float score = cost + 0.012 * disagreement;
        if (score < best) { best = score; selected = field[i]; center = cost; }
    }
    ivec2 dx = ivec2(1, 0), dy = ivec2(0, 1);
    vec2 offset = vec2(subpixel(matchCost(tile, selected-dx, dir, 0.0), center, matchCost(tile, selected+dx, dir, 0.0)),
                       subpixel(matchCost(tile, selected-dy, dir, 0.0), center, matchCost(tile, selected+dy, dir, 0.0)));
    return motionStep * (vec2(selected) + offset);
}
void main() {
    loadReference(pixel(),0);
    vec2 forward = refine(0);
    loadReference(pixel(),1);
    vec4 field = vec4(forward,refine(1));
    result = floatBitsToUint(reversed ? field.zwxy : field);
}`;

const legacyBlend = `
    float errorA = length(colorA - textureLod(last, endA / size, 0.0).rgb);
    float errorB = length(colorB - textureLod(first, endB / size, 0.0).rgb);
    float trustA = 1.0 / (1.0 + 8.0 * errorA + 0.25 * length(forward + fieldAt(endA).zw));
    float trustB = 1.0 / (1.0 + 8.0 * errorB + 0.25 * length(backward + fieldAt(endB).xy));
    float wa = (1.0-phase) * trustA, wb = phase * trustB;
    return vec4(mix(colorA, colorB, wb / (wa + wb)), 1);`;

const trajectoryBlend = hdr => `
    vec3 matchedB = textureLod(last, endA / size, 0.0).rgb;
    vec3 matchedA = textureLod(first, endB / size, 0.0).rgb;
    vec3 diffA = colorA - matchedB, diffB = colorB - matchedA;
    float costA = 0.002 + dot(diffA, diffA), costB = 0.002 + dot(diffB, diffB);
    float wa = (1.0-phase) * costB, wb = phase * costA;
    ${hdr ? 'vec3 viaA = mix(planes(a, false), planes(endA, true), phase), viaB = mix(planes(endB, false), planes(b, true), phase);'
      : 'vec3 viaA = mix(colorA, matchedB, phase), viaB = mix(matchedA, colorB, phase);'}
    return vec4(mix(viaA, viaB, wb / (wa + wb)), 1);`;

export const guide = header + `
uniform sampler2D first, last;
uniform highp usampler2D cleanField;
void main() {
    vec2 pos = gl_FragCoord.xy * (2.0 * motionStep);
    vec2 invSize = 1.0 / vec2(textureSize(first,0));
    vec2 grid = pos / (8.0 * motionStep) - 0.5;
    ivec2 origin = ivec2(floor(grid));
    vec2 frac = fract(grid);
    vec4 vectors[4];
    for (int i=0; i<4; ++i) vectors[i] = fetchAt(cleanField,origin+ivec2(i&1,i>>1));
    if (all(equal(vectors[0],vectors[1])) && all(equal(vectors[0],vectors[2])) && all(equal(vectors[0],vectors[3]))) {
        result = vectors[0];
        return;
    }
    vec3 a = textureLod(first,pos*invSize,0.0).rgb;
    vec3 b = textureLod(last,pos*invSize,0.0).rgb;
    vec4 sum = vec4(0);
    vec2 total = vec2(0);
    for (int i=0; i<4; ++i) {
        ivec2 offset = ivec2(i&1,i>>1);
        vec4 flow = vectors[i];
        vec3 da = a - textureLod(last,(pos+flow.xy)*invSize,0.0).rgb;
        vec3 db = b - textureLod(first,(pos+flow.zw)*invSize,0.0).rgb;
        vec2 spatial = mix(1.0-frac,frac,vec2(offset));
        vec2 weights = max(0.04,spatial.x*spatial.y) / (0.001 + vec2(dot(da,da),dot(db,db)));
        sum += flow*weights.xxyy;
        total += weights;
    }
    result = sum/total.xxyy;
}`;

const manualField = `
uniform highp usampler2D cleanField;
ivec2 baseTile;
vec4 corner00, corner10, corner01, corner11;
vec4 baseAt(vec2 frac) {
    return mix(mix(corner00,corner10,frac.x),mix(corner01,corner11,frac.x),frac.y);
}
vec4 loadBase(vec2 pos) {
    vec2 grid = pos / (8.0 * motionStep) - 0.5;
    baseTile = ivec2(floor(grid));
    corner00 = fetchAt(cleanField, baseTile);
    corner10 = fetchAt(cleanField, baseTile + ivec2(1,0));
    corner01 = fetchAt(cleanField, baseTile + ivec2(0,1));
    corner11 = fetchAt(cleanField, baseTile + 1);
    return baseAt(fract(grid));
}
vec4 fieldAt(vec2 pos) {
    vec2 g = pos / (8.0 * motionStep) - 0.5;
    ivec2 tile = ivec2(floor(g));
    vec2 f = fract(g);
    if (all(equal(tile,baseTile))) return baseAt(f);
    return mix(mix(fetchAt(cleanField, tile), fetchAt(cleanField, tile + ivec2(1, 0)), f.x),
               mix(fetchAt(cleanField, tile + ivec2(0, 1)), fetchAt(cleanField, tile + 1), f.x), f.y);
}`;

const guidedField = `
uniform sampler2D cleanField;
vec4 fieldAt(vec2 pos) {
    return textureLod(cleanField, pos / (2.0 * motionStep * vec2(textureSize(cleanField,0))), 0.0);
}
vec4 loadBase(vec2 pos) { return fieldAt(pos); }`;

const synthesis = (blend, guided) => `
uniform sampler2D first, last;
${guided ? guidedField : manualField}
vec4 warpedColor(vec2 pos, vec4 field, float phase) {
    vec2 size = vec2(textureSize(first, 0));
    vec2 forward = fieldAt(pos - phase * field.xy).xy;
    vec2 backward = fieldAt(pos - (1.0-phase) * field.zw).zw;
    vec2 a = pos - phase * forward, b = pos - (1.0-phase) * backward;
    vec3 colorA = textureLod(first, a / size, 0.0).rgb, colorB = textureLod(last, b / size, 0.0).rgb;
    vec2 endA = a + forward, endB = b + backward;
    ${blend}
}
vec4 stationaryColor(vec3 colorA, vec3 colorB, float trust, float phase) {
    float weightA = (1.0 - phase) * trust, weightB = phase * trust;
    return vec4(mix(colorA, colorB, weightB / (weightA + weightB)), 1);
}
float stationaryInputs(vec2 pos, out vec3 colorA, out vec3 colorB) {
    vec2 uv = pos / vec2(textureSize(first, 0));
    colorA = textureLod(first, uv, 0.0).rgb;
    colorB = textureLod(last, uv, 0.0).rgb;
    return 1.0 / (1.0 + 8.0 * length(colorA - colorB));
}`;

export const interpolate = (useLegacyBlend, guided) => header + synthesis(useLegacyBlend ? legacyBlend : trajectoryBlend(false), guided) + `
uniform float phase;
void main() {
    vec2 pos = gl_FragCoord.xy;
    vec4 base = loadBase(pos);
    if (all(equal(base,vec4(0)))) {
        vec3 colorA, colorB;
        float trust = stationaryInputs(pos,colorA,colorB);
        result = stationaryColor(colorA,colorB,trust,phase);
    } else result = warpedColor(pos, base, phase);
}`;

export const interpolate4x = (useLegacyBlend, guided) => common + synthesis(useLegacyBlend ? legacyBlend : trajectoryBlend(false), guided) + `
layout(location=0) out vec4 quarter;
layout(location=1) out vec4 midpoint;
layout(location=2) out vec4 threeQuarters;
void main() {
    vec2 pos = gl_FragCoord.xy;
    vec4 field = loadBase(pos);
    if (all(equal(field, vec4(0)))) {
        vec3 colorA, colorB;
        float trust = stationaryInputs(pos,colorA,colorB);
        quarter = stationaryColor(colorA, colorB, trust, 0.25);
        midpoint = stationaryColor(colorA, colorB, trust, 0.5);
        threeQuarters = stationaryColor(colorA, colorB, trust, 0.75);
    } else {
        quarter = warpedColor(pos, field, 0.25);
        midpoint = warpedColor(pos, field, 0.5);
        threeQuarters = warpedColor(pos, field, 0.75);
    }
}`;

// 10-bit codes from R16UI planes, sampled like CLAMP_TO_EDGE linear filtering. The outputs are RGBA8 texels holding two
// little-endian codes each, so one readback of the luma and chroma targets is an I420P10 frame.
const hdrPlanes = chroma => `
uniform highp usampler2D firstY, lastY${chroma ? ', firstU, firstV, lastU, lastV' : ''};
float code(highp usampler2D plane, ivec2 at) {
    return float(texelFetch(plane, clamp(at, ivec2(0), textureSize(plane, 0) - 1), 0).r);
}
float planeAt(highp usampler2D plane, vec2 at) {
    vec2 q = at - 0.5, f = fract(q);
    ivec2 lo = ivec2(floor(q));
    return mix(mix(code(plane, lo), code(plane, lo + ivec2(1, 0)), f.x),
               mix(code(plane, lo + ivec2(0, 1)), code(plane, lo + 1), f.x), f.y);
}
vec3 planes(vec2 pos, bool second) {
    ${chroma ? `vec2 at = pos * 0.5;
    if (second) return vec3(planeAt(lastU, at), planeAt(lastV, at), 0.0);
    return vec3(planeAt(firstU, at), planeAt(firstV, at), 0.0);`
    : 'return vec3(second ? planeAt(lastY, pos) : planeAt(firstY, pos), 0.0, 0.0);'}
}`;

export const interpolateHdr = (guided, chroma) => common + hdrPlanes(chroma) + synthesis(trajectoryBlend(true), guided) + `
uniform float phase;
uniform bool blending;
layout(location=0) out vec4 lowPlane;
${chroma ? 'layout(location=1) out vec4 highPlane;' : ''}
vec3 synthesize(vec2 pos) {
    if (!blending) {
        vec4 field = loadBase(pos);
        if (any(notEqual(field, vec4(0)))) return warpedColor(pos, field, phase).rgb;
    }
    return mix(planes(pos, false), planes(pos, true), phase);
}
bool stationaryDetail(ivec2 pixel) {
    float low = 1023.0, high = 0.0;
    for (int tap = 0; tap < 5; tap++) {
        ivec2 at = pixel + ivec2(tap == 1 ? -3 : tap == 2 ? 3 : 0, tap == 3 ? -3 : tap == 4 ? 3 : 0);
        float before = code(firstY, at);
        if (abs(before - code(lastY, at)) > 5.0) return false;
        low = min(low, before);
        high = max(high, before);
    }
    return high - low > 12.0;
}
uint guarded(float value, float before, float after, ivec2 lumaPixel) {
    float synthesized = clamp(value, 0.0, 1023.0), anchor = mix(before, after, phase);
    if (abs(before - after) <= 5.0 && abs(synthesized - anchor) > 1.0 && stationaryDetail(lumaPixel)) return uint(round(anchor));
    return uint(round(synthesized));
}
vec4 packCodes(uint a, uint b) { return vec4(uvec4(a & 255u, a >> 8u, b & 255u, b >> 8u)) / 255.0; }
void main() {
    ivec2 texel = ivec2(gl_FragCoord.xy);
    ${chroma ? `uvec2 u, v;
    for (int k = 0; k < 2; k++) {
        ivec2 pixel = ivec2(texel.x * 2 + k, texel.y);
        vec3 value = synthesize(vec2(pixel) * 2.0 + 1.0);
        u[k] = guarded(value.x, code(firstU, pixel), code(lastU, pixel), pixel * 2);
        v[k] = guarded(value.y, code(firstV, pixel), code(lastV, pixel), pixel * 2);
    }
    lowPlane = packCodes(u.x, u.y);
    highPlane = packCodes(v.x, v.y);` : `uvec2 y;
    for (int k = 0; k < 2; k++) {
        ivec2 pixel = ivec2(texel.x * 2 + k, texel.y);
        y[k] = guarded(synthesize(vec2(pixel) + 0.5).x, code(firstY, pixel), code(lastY, pixel), pixel);
    }
    lowPlane = packCodes(y.x, y.y);`}
}`;

const dissolveInputs = `
uniform sampler2D first, last;
void sources(out vec4 a, out vec4 b) {
    a = vec4(texelFetch(first, pixel(), 0).rgb, 1.0);
    b = vec4(texelFetch(last, pixel(), 0).rgb, 1.0);
}`;

export const dissolve = header + dissolveInputs + `
uniform float phase;
void main() {
    vec4 a,b;
    sources(a,b);
    result = mix(a,b,phase);
}`;

export const dissolve4x = common + dissolveInputs + `
layout(location=0) out vec4 quarter;
layout(location=1) out vec4 midpoint;
layout(location=2) out vec4 threeQuarters;
void main() {
    vec4 a,b;
    sources(a,b);
    quarter = mix(a,b,0.25);
    midpoint = mix(a,b,0.5);
    threeQuarters = mix(a,b,0.75);
}`;

// A display framebuffer has its origin at the bottom left. Row zero in the
// offscreen flow textures corresponds to the top of the decoded video.
export const present = header + `
uniform sampler2D source;
void main() {
    ivec2 p = pixel();
    result = texelFetch(source, ivec2(p.x, textureSize(source, 0).y - 1 - p.y), 0);
}`;

// The sharpening of present.js.
export const presentSharp = header + `
uniform sampler2D source;
uniform float sharpness;
void main() {
    ivec2 last = textureSize(source, 0) - 1, p = ivec2(pixel().x, last.y - pixel().y);
    vec3 c = texelFetch(source, p, 0).rgb;
    vec3 blur = (texelFetch(source, ivec2(min(p.x + 1, last.x), p.y), 0).rgb
        + texelFetch(source, ivec2(max(p.x - 1, 0), p.y), 0).rgb
        + texelFetch(source, ivec2(p.x, min(p.y + 1, last.y)), 0).rgb
        + texelFetch(source, ivec2(p.x, max(p.y - 1, 0)), 0).rgb) * 0.25;
    result = vec4(clamp(c + (c - blur) * sharpness, 0.0, 1.0), 1.0);
}`;

// An 8-bit I420 frame scaled to an input texture; plane row zero is the top of the picture, as in an uploaded video.
export const fromPlanes = `#version 300 es
precision highp float;
uniform sampler2D lumaPlane, bluePlane, redPlane;
uniform mat3 toRgb;
uniform vec3 offset;
uniform vec2 targetSize;
out vec4 result;
void main() {
    vec2 uv = gl_FragCoord.xy / targetSize;
    vec3 yuv = vec3(texture(lumaPlane, uv).r, texture(bluePlane, uv).r, texture(redPlane, uv).r);
    result = vec4(clamp(toRgb * (yuv - offset), 0.0, 1.0), 1.0);
}`;
