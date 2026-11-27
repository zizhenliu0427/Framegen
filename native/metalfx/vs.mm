#import "FramePair.h"
#include <VapourSynth4.h>
#include <algorithm>
#include <vector>
#include <limits>
#include <numeric>
#ifdef __aarch64__
#include <arm_neon.h>
#endif

struct Filter {
    VSNode *source;
    VSVideoInfo format;
    FramePair *pair;
    int factor;
    NSArray<NSData *> *frames;
    int cached = -1;
    int last = -1;
    std::vector<uint8_t> previous, current;
};
template <class T>
static void pack(const VSFrame *frame, int w, int h, T *pixels, const VSAPI *vs) {
    const uint8_t *planes[3];
    ptrdiff_t strides[3];
    for (int c = 0; c < 3; c++) {
        planes[c] = vs->getReadPtr(frame, c);
        strides[c] = vs->getStride(frame, c);
    }
    for (int y = 0; y < h; y++) {
        const auto *r = reinterpret_cast<const T *>(planes[0] + y * strides[0]);
        const auto *g = reinterpret_cast<const T *>(planes[1] + y * strides[1]);
        const auto *b = reinterpret_cast<const T *>(planes[2] + y * strides[2]);
        constexpr T alpha = sizeof(T) == 1 ? 255 : 0x3c00;
        auto dst = pixels + 4 * y * w;
        int x = 0;
#ifdef __aarch64__
        if constexpr (sizeof(T) == 1) {
            for (; x + 16 <= w; x += 16) {
                uint8x16x4_t colors = {vld1q_u8(r + x), vld1q_u8(g + x), vld1q_u8(b + x), vdupq_n_u8(255)};
                vst4q_u8(dst + 4 * x, colors);
            }
        } else {
            for (; x + 8 <= w; x += 8) {
                uint16x8x4_t colors = {vld1q_u16(r + x), vld1q_u16(g + x), vld1q_u16(b + x), vdupq_n_u16(alpha)};
                vst4q_u16(dst + 4 * x, colors);
            }
        }
#endif
        for (; x < w; ++x) {
            dst[4 * x] = r[x];
            dst[4 * x + 1] = g[x];
            dst[4 * x + 2] = b[x];
            dst[4 * x + 3] = alpha;
        }
    }
}
template <class T>
static void unpack(const T *pixels, VSFrame *frame, int w, int h, const VSAPI *vs) {
    uint8_t *planes[3];
    ptrdiff_t strides[3];
    for (int c = 0; c < 3; c++) {
        planes[c] = vs->getWritePtr(frame, c);
        strides[c] = vs->getStride(frame, c);
    }
    for (int y = 0; y < h; y++) {
        auto *r = reinterpret_cast<T *>(planes[0] + y * strides[0]);
        auto *g = reinterpret_cast<T *>(planes[1] + y * strides[1]);
        auto *b = reinterpret_cast<T *>(planes[2] + y * strides[2]);
        const auto src = pixels + 4 * y * w;
        int x = 0;
#ifdef __aarch64__
        if constexpr (sizeof(T) == 1) {
            for (; x + 16 <= w; x += 16) {
                auto colors = vld4q_u8(src + 4 * x);
                vst1q_u8(r + x, colors.val[0]);
                vst1q_u8(g + x, colors.val[1]);
                vst1q_u8(b + x, colors.val[2]);
            }
        } else {
            for (; x + 8 <= w; x += 8) {
                auto colors = vld4q_u16(src + 4 * x);
                vst1q_u16(r + x, colors.val[0]);
                vst1q_u16(g + x, colors.val[1]);
                vst1q_u16(b + x, colors.val[2]);
            }
        }
#endif
        for (; x < w; ++x) {
            r[x] = src[4 * x];
            g[x] = src[4 * x + 1];
            b[x] = src[4 * x + 2];
        }
    }
}
static const VSFrame *VS_CC midpoint(int n, int reason, void *data, void **, VSFrameContext *ctx, VSCore *core,
                                     const VSAPI *vs) {
    auto &f = *static_cast<Filter *>(data);
    const bool expanded = f.factor == 4;
    const int index = expanded ? n / 4 : n, phase = expanded ? n % 4 : 1;
    const int next = std::min(index + 1, f.format.numFrames - 1);
    const bool interpolate = phase && next != index;
    if (reason == arInitial) {
        vs->requestFrameFilter(index, f.source, ctx);
        if (interpolate)
            vs->requestFrameFilter(next, f.source, ctx);
        return nullptr;
    }
    if (reason != arAllFramesReady)
        return nullptr;
    @autoreleasepool {
        auto left = vs->getFrameFilter(index, f.source, ctx);
        auto right = interpolate ? vs->getFrameFilter(next, f.source, ctx) : nullptr;
        const VSMap *props = vs->getFramePropertiesRO(left);
        int propError = 0;
        const bool half = f.format.format.sampleType == stFloat;
        auto validFrame = [&](const VSMap *p) {
            if (vs->mapGetInt(p, "_FieldBased", 0, &propError) > 0) return false;
            const int trc = vs->mapGetInt(p, "_Transfer", 0, &propError);
            return half ? trc == 8 && vs->mapGetInt(p, "_Primaries", 0, &propError) == 9
                        : trc != 16 && trc != 18;
        };
        if (!validFrame(props) || (right && !validFrame(vs->getFramePropertiesRO(right)))) {
            vs->setFilterError(half ? "Framegen needs progressive linear BT.2020 RGBH" : "Framegen needs progressive SDR frames", ctx);
            vs->freeFrame(left);
            if (right)
                vs->freeFrame(right);
            return nullptr;
        }
        int64_t num = vs->mapGetInt(props, "_DurationNum", 0, &propError),
                den = vs->mapGetInt(props, "_DurationDen", 0, &propError);
        if (num <= 0 || den <= 0) {
            num = f.format.fpsDen;
            den = f.format.fpsNum;
        }
        bool cut = right && (vs->mapGetInt(props, "_SceneChangeNext", 0, &propError) ||
                             vs->mapGetInt(vs->getFramePropertiesRO(right), "_SceneChangePrev", 0, &propError));
        int w = f.format.width, h = f.format.height;
        VSFrame *out = nullptr;
        if (!right || cut) {
            if (cut) {
                f.last = f.cached = -1;
                f.frames = nil;
            }
            if (right)
                vs->freeFrame(right);
            if (!expanded)
                return left;
            const VSFrame *planes[] = {left, left, left};
            const int indices[] = {0, 1, 2};
            out = vs->newVideoFrame2(&f.format.format, w, h, planes, indices, left, core);
        } else {
            if (f.cached != index) {
                bool reuse = f.last == index;
                auto packInput = [&](const VSFrame *frame, std::vector<uint8_t> &bytes) {
                    if (half) pack(frame, w, h, reinterpret_cast<uint16_t *>(bytes.data()), vs);
                    else pack(frame, w, h, bytes.data(), vs);
                };
                if (!reuse) packInput(left, f.previous);
                packInput(right, f.current);
                NSError *error = nil;
                f.frames = [f.pair framesFrom:f.previous.data()
                                           to:f.current.data()
                                       factor:f.factor
                                  consecutive:reuse
                                      seconds:(num > 0 && den > 0 ? (double)num / den : 1.0 / 30)
                                        error:&error];
                if (!f.frames) {
                    f.last = f.cached = -1;
                    vs->setFilterError((error.localizedDescription ?: @"Frame interpolation failed").UTF8String, ctx);
                    vs->freeFrame(left);
                    vs->freeFrame(right);
                    return nullptr;
                }
                f.cached = index;
                f.last = next;
            }
            out = vs->newVideoFrame(&f.format.format, w, h, left, core);
            auto pixels = (const uint8_t *)f.frames[phase - 1].bytes;
            if (half) unpack(reinterpret_cast<const uint16_t *>(pixels), out, w, h, vs);
            else unpack(pixels, out, w, h, vs);
            vs->freeFrame(right);
        }
        if (expanded && num > 0 && den > 0) {
            const auto common = std::gcd(num, int64_t(4));
            auto propsOut = vs->getFramePropertiesRW(out);
            vs->mapSetInt(propsOut, "_DurationNum", num / common, maReplace);
            vs->mapSetInt(propsOut, "_DurationDen", den * (4 / common), maReplace);
        }
        vs->freeFrame(left);
        return out;
    }
}
static void VS_CC releaseFilter(void *data, VSCore *, const VSAPI *vs) {
    auto f = static_cast<Filter *>(data);
    vs->freeNode(f->source);
    delete f;
}
static void VS_CC create(const VSMap *in, VSMap *out, void *userData, VSCore *core, const VSAPI *vs) {
    @autoreleasepool {
        VSNode *node = vs->mapGetNode(in, "clip", 0, nullptr);
        auto vi = *vs->getVideoInfo(node);
        bool supported = vi.format.sampleType == stInteger && vi.format.bitsPerSample == 8;
#ifdef FRAMEGEN_VIDEOTOOLBOX
        supported |= vi.format.sampleType == stFloat && vi.format.bitsPerSample == 16;
#endif
        if (vi.format.colorFamily != cfRGB || !supported || !vi.width || !vi.height) {
            vs->mapSetError(out, "Unsupported Framegen input pixel format or size");
            vs->freeNode(node);
            return;
        }
        NSError *error = nil;
        FramePair *pair;
#ifdef FRAMEGEN_VIDEOTOOLBOX
        if (vi.format.sampleType == stFloat)
            pair = [[FramePair alloc] initWithHDRWidth:vi.width height:vi.height error:&error];
        else
#endif
            pair = [[FramePair alloc] initWithWidth:vi.width height:vi.height error:&error];
        if (!pair) {
            vs->mapSetError(out, (error.localizedDescription ?: @"Frame interpolation failed").UTF8String);
            vs->freeNode(node);
            return;
        }
        int factor = userData ? 4 : 2;
        auto f = new Filter{node, vi, pair, factor, nil};
        if (factor == 4) {
            vi.numFrames = int(std::min<int64_t>(std::numeric_limits<int>::max(), int64_t(vi.numFrames) * 4));
            const auto common = std::gcd(vi.fpsDen, int64_t(4));
            vi.fpsNum *= 4 / common;
            vi.fpsDen /= common;
        }
        f->previous.resize(size_t(vi.width) * vi.height * 4 * vi.format.bytesPerSample, 0);
        f->current = f->previous;
        VSFilterDependency deps[] = {{node, rpGeneral}};
        vs->createVideoFilter(out, "Framegen interpolation", &vi, midpoint, releaseFilter, fmParallelRequests, deps,
                              1, f, core);
    }
}
VS_EXTERNAL_API(void) VapourSynthPluginInit2(VSPlugin *plugin, const VSPLUGINAPI *api) {
#ifdef FRAMEGEN_VIDEOTOOLBOX
    api->configPlugin("org.framegen.videotoolbox", "framegenvt", "Framegen VideoToolbox",
#else
    api->configPlugin("org.framegen.metalfx", "framegenfx", "Framegen MetalFX",
#endif
                      VS_MAKE_VERSION(0, 1),
                      VAPOURSYNTH_API_VERSION, 0, plugin);
    static int expand = 1;
    api->registerFunction("Interpolate4x", "clip:vnode;", "clip:vnode;", create, &expand, plugin);
    api->registerFunction("Midpoint", "clip:vnode;", "clip:vnode;", create, nullptr, plugin);
}
