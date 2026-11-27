#import "FramePair.h"
#import <Metal/Metal.h>
#include <algorithm>
#include <cmath>
#import <VideoToolbox/VideoToolbox.h>
extern "C" {
#include <libswscale/swscale.h>
}
@implementation FramePair {
    VTFrameProcessor *processor;
    CVPixelBufferRef input[2], output[3];
    SwsContext *toNV12, *fromNV12;
    BOOL hdr;
    int width, height, paddedWidth, paddedHeight, slot;
    double time;
}
+ (NSString *)deviceName {
    if (![VTLowLatencyFrameInterpolationConfiguration isSupported] || !MTLCreateSystemDefaultDevice())
        return nil;
    return [@"VideoToolbox / " stringByAppendingString:MTLCreateSystemDefaultDevice().name];
}
- (instancetype)initWithWidth:(NSUInteger)w height:(NSUInteger)h error:(NSError **)err {
    if (!(self = [super init]))
        return nil;
    if (!w || !h || w > 4096 || h > 4096 || w * h > 3840 * 2160 || ![FramePair deviceName]) {
        if (err) *err = [NSError errorWithDomain:@"Framegen.VideoToolbox" code:1
            userInfo:@{NSLocalizedDescriptionKey: @"Unsupported VideoToolbox device or work size"}];
        return nil;
    }
    width = (int)w;
    height = (int)h;
    int dimensionLimit = 1920, pixelLimit = 1920 * 1080;
    if (@available(macOS 27.0, *)) {
        dimensionLimit = (int)[VTLowLatencyFrameInterpolationConfiguration maximumDimensionForSpatialScaleFactor:1];
        pixelLimit = (int)[VTLowLatencyFrameInterpolationConfiguration maximumPixelCountForSpatialScaleFactor:1];
    }
    if (dimensionLimit < 16 || pixelLimit < 256) return nil;
    double scale = std::min({1., (double)dimensionLimit / std::max(width, height),
                             std::sqrt((double)pixelLimit / (width * height))});
    // VT accepts the exact 1080 raster. Other sizes such as 640x360 need 16-aligned surfaces.
    auto align = [](int side) { return side == 1080 ? side : std::max(16, (side + 15) & ~15); };
    paddedWidth = align((int)std::round(width * scale));
    paddedHeight = align((int)std::round(height * scale));
    while (paddedWidth > dimensionLimit || paddedHeight > dimensionLimit ||
           (int64_t)paddedWidth * paddedHeight > pixelLimit) {
        int &side = paddedWidth >= paddedHeight ? paddedWidth : paddedHeight;
        side = (side - 1) & ~15;
    }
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
- (instancetype)initWithHDRWidth:(NSUInteger)w height:(NSUInteger)h error:(NSError **)error {
    if (!(self = [super init]))
        return nil;
    if (!w || !h || w > 8192 || h > 4320 || ![VTFrameRateConversionConfiguration isSupported]) {
        if (error) *error = [NSError errorWithDomain:@"Framegen.VideoToolbox.HDR" code:1
            userInfo:@{NSLocalizedDescriptionKey: @"HDR VideoToolbox frame-rate conversion is unavailable for this size"}];
        return nil;
    }
    hdr = YES;
    width = (int)w;
    height = (int)h;
    VTFrameRateConversionConfiguration *configuration =
        [[VTFrameRateConversionConfiguration alloc] initWithFrameWidth:width
                                                            frameHeight:height
                                                     usePrecomputedFlow:NO
                                              qualityPrioritization:VTFrameRateConversionConfigurationQualityPrioritizationNormal
                                                               revision:VTFrameRateConversionConfiguration.defaultRevision];
    if (!configuration || ![configuration.frameSupportedPixelFormats containsObject:@(kCVPixelFormatType_64RGBAHalf)]) {
        if (error) *error = [NSError errorWithDomain:@"Framegen.VideoToolbox.HDR" code:2
            userInfo:@{NSLocalizedDescriptionKey: @"This VideoToolbox device does not accept RGBA half-float HDR frames"}];
        return nil;
    }
    processor = [VTFrameProcessor new];
    if (![processor startSessionWithConfiguration:configuration error:error])
        return nil;
    NSDictionary *attributes = @{
        (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (id)kCVPixelBufferMetalCompatibilityKey: @YES,
        (id)kCVPixelBufferBytesPerRowAlignmentKey: @64,
    };
    for (int i = 0; i < 5; ++i) {
        CVPixelBufferRef *destination = i < 2 ? &input[i] : &output[i - 2];
        if (CVPixelBufferCreate(NULL, width, height, kCVPixelFormatType_64RGBAHalf,
                                (__bridge CFDictionaryRef)attributes, destination)) {
            if (error) *error = [NSError errorWithDomain:@"Framegen.VideoToolbox.HDR" code:3
                userInfo:@{NSLocalizedDescriptionKey: @"Unable to allocate HDR frame surfaces"}];
            return nil;
        }
        CVBufferSetAttachment(*destination, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_2020,
                              kCVAttachmentMode_ShouldPropagate);
        CVBufferSetAttachment(*destination, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_Linear,
                              kCVAttachmentMode_ShouldPropagate);
    }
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
- (BOOL)convert:(const uint8_t *)pixels to:(CVPixelBufferRef)b {
    if (CVPixelBufferLockBaseAddress(b, 0) != kCVReturnSuccess) return NO;
    if (hdr) {
        auto *dst = static_cast<uint8_t *>(CVPixelBufferGetBaseAddress(b));
        const size_t pitch = CVPixelBufferGetBytesPerRow(b), row = size_t(width) * 8;
        for (int y = 0; y < height; ++y) memcpy(dst + y * pitch, pixels + y * row, row);
        CVPixelBufferUnlockBaseAddress(b, 0);
        return YES;
    }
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
    return YES;
}
- (NSArray<NSData *> *)framesFrom:(const uint8_t *)previous
                               to:(const uint8_t *)current
                           factor:(NSUInteger)factor
                      consecutive:(BOOL)consecutive
                          seconds:(float)seconds
                            error:(NSError **)err {
    if ((!consecutive && ![self convert:previous to:input[slot]]) || ![self convert:current to:input[1 - slot]])
        return nil;
    auto frame = [&](CVPixelBufferRef b, double fraction) {
        return [[VTFrameProcessorFrame alloc]
                   initWithBuffer:b
            presentationTimeStamp:CMTimeMakeWithSeconds(time + seconds * fraction, 1000000)];
    };
    NSArray *phases = factor == 4 ? @[ @.25, @.5, @.75 ] : @[ @.5 ];
    NSMutableArray *dst = [NSMutableArray new];
    for (NSUInteger i = 0; i < phases.count; i++) {
        auto image = frame(output[i], [phases[i] doubleValue]);
        if (!image) return nil;
        [dst addObject:image];
    }
    auto left = frame(input[slot], 0);
    auto right = frame(input[1-slot], 1);
    if (!left || !right) return nil;
    id<VTFrameProcessorParameters> params;
    if (hdr) {
        auto mode = consecutive ? VTFrameRateConversionParametersSubmissionModeSequential
                                : VTFrameRateConversionParametersSubmissionModeRandom;
        params = [[VTFrameRateConversionParameters alloc] initWithSourceFrame:left nextFrame:right opticalFlow:nil
            interpolationPhase:phases submissionMode:mode destinationFrames:dst];
    } else {
        params = [[VTLowLatencyFrameInterpolationParameters alloc] initWithSourceFrame:right previousFrame:left
            interpolationPhase:phases destinationFrames:dst];
    }
    if (!params || ![processor processWithParameters:params error:err])
        return nil;
    time += seconds;
    slot = 1 - slot;
    NSMutableArray *images = [NSMutableArray new];
    for (NSUInteger i = 0; i < phases.count; i++) {
        auto b = output[i];
        if (CVPixelBufferLockBaseAddress(b, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return nil;
        if (hdr) {
            const auto *src = static_cast<const uint8_t *>(CVPixelBufferGetBaseAddress(b));
            const size_t pitch = CVPixelBufferGetBytesPerRow(b), row = size_t(width) * 8;
            NSMutableData *rgba = [NSMutableData dataWithLength:row * height];
            for (int y = 0; y < height; ++y)
                memcpy((uint8_t *)rgba.mutableBytes + y * row, src + y * pitch, row);
            CVPixelBufferUnlockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
            [images addObject:rgba];
            continue;
        }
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
