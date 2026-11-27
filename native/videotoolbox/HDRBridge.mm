#import "HDRBridge.h"
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <zimg.h>
#include <zlib.h>
extern "C" {
#include <libavcodec/avcodec.h>
}

@implementation FGHDRBridge {
    AVCodecContext *decoder;
    AVFrame *decoded;
    zimg_filter_graph *toLinear, *toYUV;
    uint8_t *memory;
    zimg_image_buffer yuv, rgb;
    void *scratch;
    int width, height;
}
- (instancetype)initWithWidth:(int)w height:(int)h hlg:(BOOL)hlg fullRange:(BOOL)fullRange {
    if (!(self = [super init])) return nil;
    width = w;
    height = h;
    auto codec = avcodec_find_decoder(AV_CODEC_ID_VP9);
    if (!codec || !(decoder = avcodec_alloc_context3(codec))) return nil;
    decoder->max_pixels = ((w + 63) & ~63) * ((h + 63) & ~63);
    decoder->thread_count = 1;
    if (avcodec_open2(decoder, codec, nullptr) < 0 || !(decoded = av_frame_alloc())) return nil;
    zimg_image_format encoded, linear;
    zimg_image_format_default(&encoded, ZIMG_API_VERSION);
    encoded.width = w;
    encoded.height = h;
    encoded.pixel_type = ZIMG_PIXEL_WORD;
    encoded.depth = 10;
    encoded.color_family = ZIMG_COLOR_YUV;
    encoded.subsample_w = encoded.subsample_h = 1;
    encoded.matrix_coefficients = ZIMG_MATRIX_BT2020_NCL;
    encoded.color_primaries = ZIMG_PRIMARIES_BT2020;
    encoded.transfer_characteristics = hlg ? ZIMG_TRANSFER_ARIB_B67 : ZIMG_TRANSFER_ST2084;
    encoded.pixel_range = fullRange ? ZIMG_RANGE_FULL : ZIMG_RANGE_LIMITED;
    linear = encoded;
    linear.pixel_type = ZIMG_PIXEL_HALF;
    linear.depth = 16;
    linear.color_family = ZIMG_COLOR_RGB;
    linear.subsample_w = linear.subsample_h = 0;
    linear.matrix_coefficients = ZIMG_MATRIX_RGB;
    linear.transfer_characteristics = ZIMG_TRANSFER_LINEAR;
    linear.pixel_range = ZIMG_RANGE_FULL;
    toLinear = zimg_filter_graph_build(&encoded, &linear, nullptr);
    toYUV = zimg_filter_graph_build(&linear, &encoded, nullptr);
    size_t forward, backward;
    if (!toLinear || !toYUV || zimg_filter_graph_get_tmp_size(toLinear, &forward) ||
        zimg_filter_graph_get_tmp_size(toYUV, &backward)) return nil;
    int stride = (w * 2 + 63) & ~63, chromaStride = (w + 63) & ~63;
    size_t plane = size_t(stride) * h, chroma = size_t(chromaStride) * (h / 2);
    void *allocation = nullptr;
    if (posix_memalign(&allocation, 64, 4 * plane + 2 * chroma + std::max(forward, backward))) return nil;
    memory = static_cast<uint8_t *>(allocation);
    rgb.version = yuv.version = ZIMG_API_VERSION;
    for (int channel = 0; channel < 3; ++channel)
        rgb.plane[channel] = {memory + channel * plane, stride, ZIMG_BUFFER_MAX};
    yuv.plane[0] = {memory + 3 * plane, stride, ZIMG_BUFFER_MAX};
    yuv.plane[1] = {memory + 4 * plane, chromaStride, ZIMG_BUFFER_MAX};
    yuv.plane[2] = {memory + 4 * plane + chroma, chromaStride, ZIMG_BUFFER_MAX};
    scratch = memory + 4 * plane + 2 * chroma;
    return self;
}
- (void)dealloc {
    avcodec_free_context(&decoder);
    av_frame_free(&decoded);
    zimg_filter_graph_free(toLinear);
    zimg_filter_graph_free(toYUV);
    free(memory);
}
- (BOOL)convert:(zimg_filter_graph *)graph from:(const zimg_image_buffer &)src to:(const zimg_image_buffer &)dst {
    zimg_image_buffer_const input = {ZIMG_API_VERSION};
    for (unsigned channel = 0; channel < 3; ++channel)
        input.plane[channel] = {src.plane[channel].data, src.plane[channel].stride, ZIMG_BUFFER_MAX};
    return zimg_filter_graph_process(graph, &input, &dst, scratch, nullptr, nullptr, nullptr, nullptr) == 0;
}
- (NSData *)decodeKeyframe:(NSString *)encoded {
    if (![encoded isKindOfClass:NSString.class] || !encoded.length || encoded.length > 1400000) return nil;
    NSData *bytes = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    if (!bytes.length) return nil;
    AVPacket *packet = av_packet_alloc();
    if (!packet) return nil;
    bool valid = av_new_packet(packet, (int)bytes.length) == 0;
    if (valid) {
        memcpy(packet->data, bytes.bytes, bytes.length);
        avcodec_flush_buffers(decoder);
        valid = avcodec_send_packet(decoder, packet) == 0 && avcodec_receive_frame(decoder, decoded) == 0 &&
                decoded->format == AV_PIX_FMT_YUV420P10LE && decoded->width == width && decoded->height == height;
    }
    av_packet_free(&packet);
    if (valid) {
        for (int channel = 0; channel < 3; ++channel) {
            auto &plane = yuv.plane[channel];
            for (int row = 0; row < (channel ? height / 2 : height); ++row)
                memcpy((uint8_t *)plane.data + row * plane.stride,
                       decoded->data[channel] + row * decoded->linesize[channel], channel ? width : width * 2);
        }
    }
    av_frame_unref(decoded);
    if (!valid || ![self convert:toLinear from:yuv to:rgb]) return nil;
    NSMutableData *data = [NSMutableData dataWithLength:size_t(width) * height * 8];
    auto *packed = (uint16_t *)data.mutableBytes;
    for (int row = 0; row < height; ++row) {
        const uint16_t *planes[3];
        for (int channel = 0; channel < 3; ++channel)
            planes[channel] = (uint16_t *)((uint8_t *)rgb.plane[channel].data + rgb.plane[channel].stride * row);
        for (int x = 0; x < width; ++x, packed += 4) {
            for (int channel = 0; channel < 3; ++channel) packed[channel] = planes[channel][x];
            packed[3] = 0x3c00;
        }
    }
    return data;
}
- (NSData *)encodePhase:(NSData *)linearRGBA {
    if (linearRGBA.length != size_t(width) * height * 8) return nil;
    const auto *packed = (const uint16_t *)linearRGBA.bytes;
    for (int row = 0; row < height; ++row) {
        uint16_t *planes[3];
        for (int channel = 0; channel < 3; ++channel)
            planes[channel] = (uint16_t *)((uint8_t *)rgb.plane[channel].data + rgb.plane[channel].stride * row);
        for (int x = 0; x < width; ++x, packed += 4)
            for (int channel = 0; channel < 3; ++channel) planes[channel][x] = packed[channel];
    }
    if (![self convert:toYUV from:rgb to:yuv]) return nil;
    NSMutableData *raw = [NSMutableData dataWithLength:size_t(width) * height * 3];
    auto *next = (uint8_t *)raw.mutableBytes;
    for (int channel = 0; channel < 3; ++channel) {
        size_t rowBytes = channel ? width : width * 2;
        for (int row = 0; row < (channel ? height / 2 : height); ++row, next += rowBytes)
            memcpy(next, (uint8_t *)yuv.plane[channel].data + row * yuv.plane[channel].stride, rowBytes);
    }
    uLongf length = compressBound(raw.length);
    NSMutableData *compressed = [NSMutableData dataWithLength:length];
    if (compress2((Bytef *)compressed.mutableBytes, &length, (const Bytef *)raw.bytes, raw.length, Z_BEST_SPEED) != Z_OK)
        return nil;
    compressed.length = length;
    return compressed;
}
@end
