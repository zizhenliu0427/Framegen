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

export const prepare = floatBitsHeader + packedCoords + `
uniform sampler2D first, last;
float luminance(sampler2D frame, ivec2 pos, ivec2 halfSize) {
    vec2 uv = vec2(clamp(pos, ivec2(0), halfSize-1) * 2 + 1) / vec2(textureSize(frame, 0));
    vec3 weights = vec3(0.2126, 0.7152, 0.0722);
    return dot(textureLod(frame, uv, 0.0).rgb, weights);
}
vec4 lumaWord(sampler2D frame, ivec2 start, ivec2 halfSize) {
    return vec4(luminance(frame,start,halfSize), luminance(frame,start+ivec2(2,0),halfSize),
                luminance(frame,start+ivec2(4,0),halfSize), luminance(frame,start+ivec2(6,0),halfSize));
}
void main() {
    ivec2 halfSize = (textureSize(first,0)+1)/2;
    int dir;
    ivec2 start = rowStart(pixel(),halfSize.y,dir);
    result = floatBitsToUint(dir == 0 ? lumaWord(first,start,halfSize) : lumaWord(last,start,halfSize));
}`;

export const downsample = floatBitsHeader + packedCoords + `
uniform highp usampler2D finer;
uniform ivec2 levelSize;
float finerAt(ivec2 pos, int dir) {
    ivec2 src = clamp(pos,ivec2(0),levelSize-1);
    ivec2 packed = ivec2((src.x >> 3)*2+2+(src.x&1),src.y+dir*levelSize.y);
    return fetchFloat(finer, packed)[(src.x & 7) >> 1];
}
float shrink(ivec2 pos, int dir) {
    ivec2 src = clamp(pos,ivec2(0),(levelSize+1)/2-1)*2;
    float top = abs(finerAt(src,dir) + finerAt(src+ivec2(1,0),dir));
    float firstThree = abs(top + finerAt(src+ivec2(0,1),dir));
    return 0.25*(firstThree + finerAt(src+1,dir));
}
vec4 gatherColumns(ivec2 word, bool odd) {
    vec4 left = fetchFloat(finer, word);
    vec4 right = fetchFloat(finer, word+ivec2(2,0));
    return odd ? vec4(left.yw,right.yw) : vec4(left.xz,right.xz);
}
void main() {
    int dir;
    ivec2 start = rowStart(pixel(),(levelSize.y+1)/2,dir);
    if (start.x < 0 || start.x+6 >= (levelSize.x+1)/2) {
        result = floatBitsToUint(vec4(shrink(start,dir),shrink(start+ivec2(2,0),dir),
                                      shrink(start+ivec2(4,0),dir),shrink(start+ivec2(6,0),dir)));
        return;
    }
    ivec2 top = ivec2((start.x >> 3)*4+2,start.y*2 + dir*levelSize.y);
    ivec2 bottom = ivec2(top.x,min(start.y*2+1,levelSize.y-1) + dir*levelSize.y);
    bool odd = (start.x & 1) != 0;
    vec4 topSum = abs(gatherColumns(top,odd)+gatherColumns(top+ivec2(1,0),odd));
    vec4 firstThree = abs(topSum+gatherColumns(bottom,odd));
    result = floatBitsToUint(0.25*(firstThree+gatherColumns(bottom+ivec2(1,0),odd)));
}`;

const matching = `
uniform ivec2 levelSize;
uniform highp usampler2D packedLuma;
ivec2 rawDirectionAt(highp isampler2D tex, ivec2 tile, int dir) {
    ivec2 grid = textureSize(tex, 0) / ivec2(1, 2);
    return texelFetch(tex, clamp(tile, ivec2(0), grid - 1) + ivec2(0, dir * grid.y), 0).xy;
}
vec4 referenceBlock[4];
void loadReference(ivec2 tile, int dir) {
    for (int row=0; row<4; row++) {
        int sourceRow = min(tile.y*8+2*row, levelSize.y-1)+dir*levelSize.y;
        referenceBlock[row] = fetchFloat(packedLuma,ivec2(tile.x*2+2,sourceRow));
    }
}
float matchCost(ivec2 tile, ivec2 delta, int dir, float penalty, float limit) {
    float score = penalty;
    ivec2 origin = tile * 8 + delta;
    int start = clamp(origin.x, -7, levelSize.x);
    int word = ((start + 8) >> 3) * 2 + (start & 1);
    int lane = (start & 7) >> 1;
    for (int sampleRow=0; sampleRow<4; sampleRow++) {
        int row = clamp(origin.y+sampleRow*2,0,levelSize.y-1)+(1-dir)*levelSize.y;
        vec4 values = fetchFloat(packedLuma,ivec2(word,row));
        if (lane != 0) {
            vec4 next = fetchFloat(packedLuma,ivec2(word+2,row));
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
export function search(fine, splitRows = false) {
    const output = splitRows ? common + 'out highp uvec2 result;\n' : vectorHeader;
    return output + matching + `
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

export const filter = floatBitsHeader + matching + `
uniform highp isampler2D rawField;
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
    return 2.0 * (vec2(selected) + offset);
}
void main() {
    loadReference(pixel(),0);
    vec2 forward = refine(0);
    loadReference(pixel(),1);
    result = floatBitsToUint(vec4(forward,refine(1)));
}`;

const legacyBlend = `
    float errorA = length(colorA - textureLod(last, endA / size, 0.0).rgb);
    float errorB = length(colorB - textureLod(first, endB / size, 0.0).rgb);
    float trustA = 1.0 / (1.0 + 8.0 * errorA + 0.25 * length(forward + fieldAt(endA).zw));
    float trustB = 1.0 / (1.0 + 8.0 * errorB + 0.25 * length(backward + fieldAt(endB).xy));
    float wa = (1.0-phase) * trustA, wb = phase * trustB;
    return vec4(mix(colorA, colorB, wb / (wa + wb)), 1);`;

const trajectoryBlend = `
    vec3 matchedB = textureLod(last, endA / size, 0.0).rgb;
    vec3 matchedA = textureLod(first, endB / size, 0.0).rgb;
    vec3 diffA = colorA - matchedB, diffB = colorB - matchedA;
    float costA = 0.002 + dot(diffA, diffA), costB = 0.002 + dot(diffB, diffB);
    float wa = (1.0-phase) * costB, wb = phase * costA;
    vec3 viaA = mix(colorA, matchedB, phase), viaB = mix(matchedA, colorB, phase);
    return vec4(mix(viaA, viaB, wb / (wa + wb)), 1);`;

const synthesis = blend => `
uniform sampler2D first, last;
uniform highp usampler2D cleanField;
ivec2 baseTile;
vec4 corner00, corner10, corner01, corner11;
vec4 baseAt(vec2 frac) {
    return mix(mix(corner00,corner10,frac.x),mix(corner01,corner11,frac.x),frac.y);
}
vec4 loadBase(vec2 pos) {
    vec2 grid = pos / 16.0 - 0.5;
    baseTile = ivec2(floor(grid));
    corner00 = fetchAt(cleanField, baseTile);
    corner10 = fetchAt(cleanField, baseTile + ivec2(1,0));
    corner01 = fetchAt(cleanField, baseTile + ivec2(0,1));
    corner11 = fetchAt(cleanField, baseTile + 1);
    return baseAt(fract(grid));
}
vec4 fieldAt(vec2 pos) {
    vec2 g = pos / 16.0 - 0.5;
    ivec2 tile = ivec2(floor(g));
    vec2 f = fract(g);
    if (all(equal(tile,baseTile))) return baseAt(f);
    return mix(mix(fetchAt(cleanField, tile), fetchAt(cleanField, tile + ivec2(1, 0)), f.x),
               mix(fetchAt(cleanField, tile + ivec2(0, 1)), fetchAt(cleanField, tile + 1), f.x), f.y);
}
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

export const interpolate = useLegacyBlend => header + synthesis(useLegacyBlend ? legacyBlend : trajectoryBlend) + `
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

export const interpolate4x = useLegacyBlend => common + synthesis(useLegacyBlend ? legacyBlend : trajectoryBlend) + `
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

// A display framebuffer has its origin at the bottom left. Row zero in the
// offscreen flow textures corresponds to the top of the decoded video.
export const present = header + `
uniform sampler2D source;
void main() {
    ivec2 p = pixel();
    result = texelFetch(source, ivec2(p.x, textureSize(source, 0).y - 1 - p.y), 0);
}`;
