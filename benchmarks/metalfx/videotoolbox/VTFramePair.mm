#import "FramePair.h"
#import <Metal/Metal.h>
#import <VideoToolbox/VideoToolbox.h>
extern "C" {
#include <libswscale/swscale.h>
}
@implementation FramePair {
    VTFrameProcessor *processor;
    CVPixelBufferRef input[2], output[3];
    SwsContext *toNV12, *fromNV12;
    int width, height, paddedWidth, paddedHeight, slot;
    double time;
}
+ (NSString *)deviceName {
    if (![VTLowLatencyFrameInterpolationConfiguration isSupported])
        return nil;
    return [@"VideoToolbox / " stringByAppendingString:MTLCreateSystemDefaultDevice().name];
}
- (instancetype)initWithWidth:(NSUInteger)w height:(NSUInteger)h error:(NSError **)err {
    if (!(self = [super init]))
        return nil;
    width = (int)w;
    height = (int)h;
    paddedWidth = (width + 15) & ~15;
    paddedHeight = (height + 15) & ~15;
    VTLowLatencyFrameInterpolationConfiguration *cfg =
        [[VTLowLatencyFrameInterpolationConfiguration alloc] initWithFrameWidth:paddedWidth
                                                                    frameHeight:paddedHeight
                                                     numberOfInterpolatedFrames:2];
    processor = [VTFrameProcessor new];
    if (!cfg || ![processor startSessionWithConfiguration:cfg error:err])
        return nil;
    NSDictionary *attrs =
        @{(id)kCVPixelBufferIOSurfacePropertiesKey : @{}, (id)kCVPixelBufferMetalCompatibilityKey : @YES};
    for (int i = 0; i < 5; i++) {
        CVPixelBufferRef *dest = i < 2 ? &input[i] : &output[i - 2];
        if (CVPixelBufferCreate(NULL, paddedWidth, paddedHeight,
                                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                                (__bridge CFDictionaryRef)attrs, dest))
            return nil;
        CVBufferSetAttachment(*dest, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2,
                              kCVAttachmentMode_ShouldPropagate);
    }
    toNV12 = sws_getContext(width, height, AV_PIX_FMT_RGBA, paddedWidth, paddedHeight, AV_PIX_FMT_NV12,
                            SWS_BILINEAR, NULL, NULL, NULL);
    fromNV12 = sws_getContext(paddedWidth, paddedHeight, AV_PIX_FMT_NV12, width, height, AV_PIX_FMT_RGBA,
                              SWS_BILINEAR, NULL, NULL, NULL);
    if (!toNV12 || !fromNV12)
        return nil;
    const int *coeff = sws_getCoefficients(SWS_CS_ITU709);
    sws_setColorspaceDetails(toNV12, coeff, 1, coeff, 0, 0, 1 << 16, 1 << 16);
    sws_setColorspaceDetails(fromNV12, coeff, 0, coeff, 1, 0, 1 << 16, 1 << 16);
    return self;
}
- (void)dealloc {
    [processor endSession];
    for (auto b : input)
        if (b)
            CVPixelBufferRelease(b);
    for (auto b : output)
        if (b)
            CVPixelBufferRelease(b);
    sws_free_context(&toNV12);
    sws_free_context(&fromNV12);
}
- (void)convert:(const uint8_t *)pixels to:(CVPixelBufferRef)b {
    CVPixelBufferLockBaseAddress(b, 0);
    const uint8_t *src[4] = {pixels};
    int srcPitch[4] = {width * 4};
    uint8_t *dst[4] = {};
    int pitch[4] = {};
    for (int i = 0; i < 2; i++) {
        dst[i] = (uint8_t *)CVPixelBufferGetBaseAddressOfPlane(b, i);
        pitch[i] = (int)CVPixelBufferGetBytesPerRowOfPlane(b, i);
    }
    sws_scale(toNV12, src, srcPitch, 0, height, dst, pitch);
    CVPixelBufferUnlockBaseAddress(b, 0);
}
- (NSArray<NSData *> *)framesFrom:(const uint8_t *)previous
                               to:(const uint8_t *)current
                           factor:(NSUInteger)factor
                      consecutive:(BOOL)consecutive
                          seconds:(float)seconds
                            error:(NSError **)err {
    if (!consecutive)
        [self convert:previous to:input[slot]];
    [self convert:current to:input[1 - slot]];
    auto frame = [&](CVPixelBufferRef b, double fraction) {
        return [[VTFrameProcessorFrame alloc]
                   initWithBuffer:b
            presentationTimeStamp:CMTimeMakeWithSeconds(time + seconds * fraction, 1000000)];
    };
    NSArray *phases = factor == 4 ? @[ @.25, @.5, @.75 ] : @[ @.5 ];
    NSMutableArray *dst = [NSMutableArray new];
    for (NSUInteger i = 0; i < phases.count; i++)
        [dst addObject:frame(output[i], [phases[i] doubleValue])];
    auto params =
        [[VTLowLatencyFrameInterpolationParameters alloc] initWithSourceFrame:frame(input[1 - slot], 1)
                                                                previousFrame:frame(input[slot], 0)
                                                           interpolationPhase:phases
                                                            destinationFrames:dst];
    if (!params || ![processor processWithParameters:params error:err])
        return nil;
    time += seconds;
    slot = 1 - slot;
    NSMutableArray *images = [NSMutableArray new];
    for (NSUInteger i = 0; i < phases.count; i++) {
        auto b = output[i];
        CVPixelBufferLockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
        const uint8_t *src[4] = {};
        int pitch[4] = {};
        for (int j = 0; j < 2; j++) {
            src[j] = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(b, j);
            pitch[j] = (int)CVPixelBufferGetBytesPerRowOfPlane(b, j);
        }
        NSMutableData *rgba = [NSMutableData dataWithLength:width * height * 4 + 64];
        uint8_t *ptr[4] = {(uint8_t *)rgba.mutableBytes};
        int stride[4] = {width * 4};
        sws_scale(fromNV12, src, pitch, 0, paddedHeight, ptr, stride);
        CVPixelBufferUnlockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
        rgba.length = width * height * 4;
        [images addObject:rgba];
    }
    return images;
}
@end
