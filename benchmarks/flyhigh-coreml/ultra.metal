#include <metal_stdlib>
using namespace metal;

// The Ultra fixture has 3840x2160 RGBA inputs, padded to 3840x2176.
// Both resize passes renormalize truncated triangle taps at the padded boundary.
kernel void halfSize(texture2d<float, access::read> src [[texture(0)]],
                     texture2d<half, access::write> dst [[texture(1)]],
                     uint2 p [[thread_position_in_grid]]) {
    if (p.x >= dst.get_width() || p.y >= dst.get_height()) return;
    const int2 size = int2(dst.get_width(), dst.get_height()) * 2;
    const int2 edge = int2(src.get_width(), src.get_height()) - 1;
    float4 sum = 0;
    float norm = 0;
    for (int j = -1; j <= 2; ++j) {
        for (int i = -1; i <= 2; ++i) {
            int2 q = int2(p) * 2 + int2(i,j);
            if (any(q < 0) || any(q >= size)) continue;
            float2 w = 1 - abs(float2(i,j) - 0.5f) / 2;
            sum += src.read(uint2(min(q, edge))) * w.x * w.y;
            norm += w.x * w.y;
        }
    }
    dst.write(half4(sum / norm), p);
}

kernel void quarterSize(texture2d<half, access::read> src [[texture(0)]],
                        device half *dst [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
    const int2 size = int2(src.get_width(), src.get_height());
    const uint2 shape = uint2(size) / 4;
    if (any(p >= shape)) return;
    float3 sum = 0;
    float norm = 0;
    for (int j = -2; j <= 5; ++j) {
        for (int i = -2; i <= 5; ++i) {
            int2 q = int2(p) * 4 + int2(i,j);
            if (any(q < 0) || any(q >= size)) continue;
            float2 w = 1 - abs(float2(i,j) - 1.5f) / 4;
            sum += float3(src.read(uint2(q)).bgr) * w.x * w.y;
            norm += w.x * w.y;
        }
    }
    uint offset = p.y * shape.x + p.x;
    for (uint ch = 0; ch < 3; ++ch) dst[offset + ch * shape.x * shape.y] = half(sum[ch] / norm);
}

float mapValue(device const half *maps, uint ch, float2 f, uint4 taps) {
    device const half *base = maps + ch * 480 * 272;
    return mix(mix(float(base[taps.x]), float(base[taps.y]), f.x),
               mix(float(base[taps.z]), float(base[taps.w]), f.x), f.y);
}

float4 cubicWeights(float fraction) {
    const float a = -0.75f;
    float4 x = float4(fraction + 1, fraction, 1 - fraction, 2 - fraction);
    return select(((a + 2) * x - (a + 3)) * x * x + 1,
                  ((a * x - 5 * a) * x + 8 * a) * x - 4 * a, x > 1);
}

float3 sourcePixel(texture2d<float, access::sample> tex, float2 xy, bool cubic) {
    constexpr sampler linear(coord::pixel, address::clamp_to_edge, filter::linear);
    if (!cubic) return tex.sample(linear, xy + 0.5f).rgb;
    float4 wx = cubicWeights(fract(xy.x)), wy = cubicWeights(fract(xy.y));
    int2 origin = int2(floor(xy)) - 1;
    int2 edge = int2(tex.get_width(), tex.get_height()) - 1;
    float3 value = 0;
    for (int j = 0; j < 4; ++j) {
        for (int i = 0; i < 4; ++i)
            value += tex.read(uint2(clamp(origin + int2(i,j), int2(0), edge))).rgb * wx[i] * wy[j];
    }
    return value;
}

kernel void renderPhase(texture2d<float, access::sample> a [[texture(0)]],
                        texture2d<float, access::sample> b [[texture(1)]],
                        texture2d<float, access::write> dst [[texture(2)]],
                        device const half *flow [[buffer(0)]], device const half *vis [[buffer(1)]],
                        device const half *res [[buffer(2)]], constant float &t [[buffer(3)]],
                        constant uint &cubic [[buffer(4)]], uint2 p [[thread_position_in_grid]]) {
    if (p.x >= dst.get_width() || p.y >= dst.get_height()) return;
    float2 coord = (float2(p) + 0.5f) / 8 - 0.5f;
    int2 lo = int2(floor(coord));
    uint2 uv0 = uint2(clamp(lo, int2(0), int2(479,271)));
    uint2 uv1 = uint2(clamp(lo+1, int2(0), int2(479,271)));
    uint4 taps = uint4(uv0.y, uv0.y, uv1.y, uv1.y) * 480 + uint4(uv0.x, uv1.x, uv0.x, uv1.x);
    float2 f = fract(coord);
    float2 deltaA = float2(mapValue(flow,0,f,taps), mapValue(flow,1,f,taps));
    float2 deltaB = float2(mapValue(flow,2,f,taps), mapValue(flow,3,f,taps));
    float3 v, r;
    for (uint ch = 0; ch < 3; ++ch) {
        v[ch] = mapValue(vis,ch,f,taps);
        r[2-ch] = mapValue(res,ch,f,taps);
    }
    float3 e = exp(v - max(v.x,max(v.y,v.z)));
    float wa = (e.x + 0.5f * e.z) * (1 - t), wb = (e.y + 0.5f * e.z) * t;
    float3 ca = sourcePixel(a,float2(p) + deltaA * (4*t),cubic != 0);
    float3 cb = sourcePixel(b,float2(p) + deltaB * (4*(1-t)),cubic != 0);
    float3 color = (ca * wa + cb * wb) / (wa + wb) + r * (1 - abs(2*t - 1));
    dst.write(float4(saturate(color),1),p);
}
