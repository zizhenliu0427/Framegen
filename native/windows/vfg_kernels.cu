#include <stdint.h>

struct Coding {
  float kr, kb;
  float yMul, yAdd, cMul, cAdd;
  float yOut, yOutAdd, cOut, cOutAdd;
  int maxCode, shift;
};

template <typename T>
__device__ __forceinline__ float sample(const uint8_t* base, int pitch, int x, int y, int step, int shift) {
  return float(reinterpret_cast<const T*>(base + size_t(y) * pitch)[x * step] >> shift);
}

__device__ __forceinline__ unsigned quantize10(float v) {
  v = fminf(fmaxf(v, 0.f), 1.f);
  return unsigned(v * 1023.f + .5f);
}

template <typename T>
__device__ void toRgb(const uint8_t* luma, int lumaPitch, const uint8_t* cb, const uint8_t* cr, int chromaPitch,
                      int chromaStep, uint32_t* out, int width, int height, Coding c) {
  const int x = blockIdx.x * blockDim.x + threadIdx.x;
  const int y = blockIdx.y * blockDim.y + threadIdx.y;
  if (x >= width || y >= height) return;
  const float yy = sample<T>(luma, lumaPitch, x, y, 1, c.shift) * c.yMul + c.yAdd;
  const int cw = width >> 1, ch = height >> 1;
  const float fx = x * .5f;
  const float fy = fmaxf(y * .5f - .25f, 0.f);
  const int x0 = min(int(fx), cw - 1), y0 = min(int(fy), ch - 1);
  const int x1 = min(x0 + 1, cw - 1), y1 = min(y0 + 1, ch - 1);
  const float ax = fx - x0, ay = fy - y0;
  const auto bilinear = [&](const uint8_t* plane) {
    const float a = sample<T>(plane, chromaPitch, x0, y0, chromaStep, c.shift);
    const float b = sample<T>(plane, chromaPitch, x1, y0, chromaStep, c.shift);
    const float d = sample<T>(plane, chromaPitch, x0, y1, chromaStep, c.shift);
    const float e = sample<T>(plane, chromaPitch, x1, y1, chromaStep, c.shift);
    return ((a + (b - a) * ax) * (1.f - ay) + (d + (e - d) * ax) * ay) * c.cMul + c.cAdd;
  };
  const float u = bilinear(cb), v = bilinear(cr);
  const float r = yy + 2.f * (1.f - c.kr) * v;
  const float b = yy + 2.f * (1.f - c.kb) * u;
  const float g = (yy - c.kr * r - c.kb * b) / (1.f - c.kr - c.kb);
  out[size_t(y) * width + x] = quantize10(r) | (quantize10(g) << 10) | (quantize10(b) << 20) | (3u << 30);
}

__device__ __forceinline__ void unpack(uint32_t p, float& r, float& g, float& b) {
  r = (p & 1023u) * (1.f / 1023.f);
  g = ((p >> 10) & 1023u) * (1.f / 1023.f);
  b = ((p >> 20) & 1023u) * (1.f / 1023.f);
}

template <typename T>
__device__ __forceinline__ void store(uint8_t* base, int pitch, int x, int y, float v, const Coding& c) {
  const int code = min(max(int(v + .5f), 0), c.maxCode);
  reinterpret_cast<T*>(base + size_t(y) * pitch)[x] = T(code << c.shift);
}

template <typename T>
__device__ void toYuv(const uint32_t* in, int width, int height, uint8_t* luma, int lumaPitch, uint8_t* chroma,
                      int chromaPitch, Coding c) {
  const int cx = blockIdx.x * blockDim.x + threadIdx.x;
  const int cy = blockIdx.y * blockDim.y + threadIdx.y;
  if (cx >= (width >> 1) || cy >= (height >> 1)) return;
  const float kg = 1.f - c.kr - c.kb;
  float sr = 0.f, sg = 0.f, sb = 0.f;
  for (int row = 0; row < 2; row++) {
    const int y = 2 * cy + row;
    const uint32_t* line = in + size_t(y) * width;
    for (int col = -1; col <= 1; col++) {
      const int x = min(max(2 * cx + col, 0), width - 1);
      float r, g, b;
      unpack(line[x], r, g, b);
      const float w = col == 0 ? .25f : .125f;
      sr += r * w;
      sg += g * w;
      sb += b * w;
      if (col >= 0) store<T>(luma, lumaPitch, x, y, (c.kr * r + kg * g + c.kb * b) * c.yOut + c.yOutAdd, c);
    }
  }
  const float yy = c.kr * sr + kg * sg + c.kb * sb;
  const float u = (sb - yy) / (2.f * (1.f - c.kb));
  const float v = (sr - yy) / (2.f * (1.f - c.kr));
  T* line = reinterpret_cast<T*>(chroma + size_t(cy) * chromaPitch);
  line[2 * cx] = T(min(max(int(u * c.cOut + c.cOutAdd + .5f), 0), c.maxCode) << c.shift);
  line[2 * cx + 1] = T(min(max(int(v * c.cOut + c.cOutAdd + .5f), 0), c.maxCode) << c.shift);
}

__device__ __forceinline__ int luma10(uint32_t p) {
  return int(((p & 1023u) * 54u + ((p >> 10) & 1023u) * 183u + ((p >> 20) & 1023u) * 19u) >> 8);
}

extern "C" __global__ void yuv8_to_rgb10(const uint8_t* luma, int lumaPitch, const uint8_t* cb, const uint8_t* cr,
                                         int chromaPitch, int chromaStep, uint32_t* out, int width, int height,
                                         Coding c) {
  toRgb<uint8_t>(luma, lumaPitch, cb, cr, chromaPitch, chromaStep, out, width, height, c);
}

extern "C" __global__ void yuv16_to_rgb10(const uint8_t* luma, int lumaPitch, const uint8_t* cb, const uint8_t* cr,
                                          int chromaPitch, int chromaStep, uint32_t* out, int width, int height,
                                          Coding c) {
  toRgb<uint16_t>(luma, lumaPitch, cb, cr, chromaPitch, chromaStep, out, width, height, c);
}

extern "C" __global__ void rgb10_to_nv12(const uint32_t* in, int width, int height, uint8_t* luma, int lumaPitch,
                                         uint8_t* chroma, int chromaPitch, Coding c) {
  toYuv<uint8_t>(in, width, height, luma, lumaPitch, chroma, chromaPitch, c);
}

extern "C" __global__ void rgb10_to_p010(const uint32_t* in, int width, int height, uint8_t* luma, int lumaPitch,
                                         uint8_t* chroma, int chromaPitch, Coding c) {
  toYuv<uint16_t>(in, width, height, luma, lumaPitch, chroma, chromaPitch, c);
}

extern "C" __global__ void rgb10_difference(const uint32_t* a, const uint32_t* b, int width, int height,
                                            unsigned long long* sum) {
  const int x = (blockIdx.x * blockDim.x + threadIdx.x) * 8;
  const int y = (blockIdx.y * blockDim.y + threadIdx.y) * 8;
  unsigned d = 0;
  if (x < width && y < height) {
    const size_t i = size_t(y) * width + x;
    d = unsigned(abs(luma10(a[i]) - luma10(b[i])));
  }
  for (int o = 16; o > 0; o >>= 1) d += __shfl_down_sync(0xffffffffu, d, o);
  if (threadIdx.x % 32 == 0 && d) atomicAdd(sum, (unsigned long long)d);
}
