#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <stdio.h>
#include <time.h>
static VTFrameProcessorFrame *make(int w, int h, int t, BOOL input) {
    CVPixelBufferRef b = NULL;
    NSDictionary *a =
        @{(id)kCVPixelBufferIOSurfacePropertiesKey : @{},
          (id)kCVPixelBufferMetalCompatibilityKey : @YES};
    if (CVPixelBufferCreate(NULL, w, h, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                            (__bridge CFDictionaryRef)a, &b))
        return nil;
    if (input) {
        CVPixelBufferLockBaseAddress(b, 0);
        for (int p = 0; p < 2; p++) {
            int rows = (int)CVPixelBufferGetHeightOfPlane(b, p);
            uint8_t *d = CVPixelBufferGetBaseAddressOfPlane(b, p);
            size_t pitch = CVPixelBufferGetBytesPerRowOfPlane(b, p);
            for (int y = 0; y < rows; y++) {
                if (fread(d + y * pitch, 1, w, stdin) != w)
                    exit(5);
            }
        }
        CVPixelBufferUnlockBaseAddress(b, 0);
    }
    VTFrameProcessorFrame *f = [[VTFrameProcessorFrame alloc] initWithBuffer:b
                                                       presentationTimeStamp:CMTimeMake(t, 120)];
    CVPixelBufferRelease(b);
    return f;
}
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 3)
            return 1;
        int w = atoi(argv[1]), h = atoi(argv[2]);
        if (!((w == 1280 && h == 720) || (w == 1920 && h == 1080)))
            return 1;
        NSError *e = nil;
        id c = [[VTLowLatencyFrameInterpolationConfiguration alloc] initWithFrameWidth:w
                                                                           frameHeight:h
                                                            numberOfInterpolatedFrames:2];
        VTFrameProcessor *v = [VTFrameProcessor new];
        if (!c || ![v startSessionWithConfiguration:c error:&e]) {
            NSLog(@"%@", e);
            return 2;
        }
        VTFrameProcessorFrame *prev = make(w, h, 0, YES);
        for (int i = 0; i < 9; i++) {
            @autoreleasepool {
                int t = 4 * i;
                id curr = make(w, h, t + 4, YES);
                if (!prev || !curr)
                    return 2;
                NSMutableArray *out = [NSMutableArray new];
                for (int phase = 1; phase <= 3; phase++) {
                    id dest = make(w, h, t + phase, NO);
                    if (!dest)
                        return 2;
                    [out addObject:dest];
                }
                id params =
                    [[VTLowLatencyFrameInterpolationParameters alloc] initWithSourceFrame:curr
                                                                            previousFrame:prev
                                                                       interpolationPhase:@[ @.25, @.5, @.75 ]
                                                                        destinationFrames:out];
                uint64_t start = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
                if (!params || ![v processWithParameters:params error:&e]) {
                    NSLog(@"%@", e);
                    return 3;
                }
                fprintf(stderr, "%.3f\n", (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - start) * 1.0e-6);
                for (VTFrameProcessorFrame *f in out) {
                    CVPixelBufferRef b = f.buffer;
                    CVPixelBufferLockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
                    int p = 0;
                    uint8_t *d = CVPixelBufferGetBaseAddressOfPlane(b, p);
                    size_t pitch = CVPixelBufferGetBytesPerRowOfPlane(b, p);
                    for (int y = 0; y < h; y++)
                        if (fwrite(d + y * pitch, 1, w, stdout) != w)
                            return 4;
                    CVPixelBufferUnlockBaseAddress(b, kCVPixelBufferLock_ReadOnly);
                }
                prev = curr;
            }
        }
        [v endSession];
        return 0;
    }
}
