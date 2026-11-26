#import "FramePair.h"
#import <ImageIO/ImageIO.h>
#import <CoreGraphics/CoreGraphics.h>
#include <initializer_list>

static NSDictionary *reject(NSString *reason) { return @{@"error" : reason}; }
static NSData *pixels(id encoded, NSUInteger bytes) {
    if (![encoded isKindOfClass:NSString.class] || [encoded length] != 4 * ((bytes + 2) / 3))
        return nil;
    NSData *data = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    return data.length == bytes ? data : nil;
}

#ifdef FRAMEGEN_BENCH_TURBOJPEG
#include "turbo-jpeg.inc"
#else
static NSData *decodeJPEG(id text, NSUInteger w, NSUInteger h) {
    if (![text isKindOfClass:NSString.class] || [text length] > 1400000)
        return nil;
    NSData *data = [[NSData alloc] initWithBase64EncodedString:text options:0];
    if (!data || data.length < 2 || ((const uint8_t *)data.bytes)[0] != 0xff ||
        ((const uint8_t *)data.bytes)[1] != 0xd8)
        return nil;
    CGImageSourceRef src = CGImageSourceCreateWithData((__bridge CFDataRef)data, nullptr);
    if (!src)
        return nil;
    NSDictionary *props = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(src, 0, nullptr));
    BOOL matches = [props[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedIntegerValue] == w &&
                   [props[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedIntegerValue] == h;
    CGImageRef image = matches ? CGImageSourceCreateImageAtIndex(src, 0, nullptr) : nullptr;
    CFRelease(src);
    if (!image)
        return nil;
    NSMutableData *rgba = [NSMutableData dataWithLength:w * h * 4];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(rgba.mutableBytes, w, h, 8, w * 4, space,
                                                 kCGImageAlphaNoneSkipLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(space);
    if (context) {
        CGContextDrawImage(context, CGRectMake(0, 0, w, h), image);
        CGContextRelease(context);
    }
    CGImageRelease(image);
    return context ? rgba : nil;
}
static NSData *encodeJPEG(NSData *rgba, NSUInteger w, NSUInteger h, double quality) {
    CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)rgba);
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef image =
        CGImageCreate(w, h, 8, 32, w * 4, space, kCGImageAlphaNoneSkipLast | kCGBitmapByteOrder32Big, provider,
                      nullptr, false, kCGRenderingIntentDefault);
    CGDataProviderRelease(provider);
    CGColorSpaceRelease(space);
    if (!image)
        return nil;
    NSMutableData *encoded = [NSMutableData new];
    CGImageDestinationRef dst =
        CGImageDestinationCreateWithData((__bridge CFMutableDataRef)encoded, CFSTR("public.jpeg"), 1, nullptr);
    BOOL ok = NO;
    if (dst) {
        NSDictionary *props = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality : @(quality)};
        CGImageDestinationAddImage(dst, image, (__bridge CFDictionaryRef)props);
        ok = CGImageDestinationFinalize(dst);
        CFRelease(dst);
    }
    CGImageRelease(image);
    return ok ? encoded : nil;
}

#endif

@interface Host : NSObject
- (NSDictionary *)handle:(NSDictionary *)request;
@end
@implementation Host {
    FramePair *pair;
    NSUInteger width, height;
    NSString *lastFrame;
}
- (NSDictionary *)handle:(NSDictionary *)request {
    if ([request[@"op"] isEqual:@"probe"]) {
        NSString *device = [FramePair deviceName];
        return device ? @{@"device" : device, @"version" : @2, @"factors" : @[ @2, @4 ]}
                      : reject(@"MetalFX frame interpolation is unavailable");
    }
    if (![request[@"op"] isEqual:@"mid"])
        return reject(@"Unknown request");
    for (NSString *key in @[ @"width", @"height", @"seconds" ])
        if (![request[key] isKindOfClass:NSNumber.class])
            return reject(@"Invalid dimensions or time");
    for (NSString *key in @[ @"from", @"to" ])
        if (![request[key] isKindOfClass:NSString.class] || ![request[key] length] ||
            [request[key] length] > 128)
            return reject(@"Invalid frame ID");
    NSUInteger w = [request[@"width"] unsignedIntegerValue], h = [request[@"height"] unsignedIntegerValue];
    float dt = [request[@"seconds"] floatValue];
    BOOL jpeg = [request[@"encoding"] isEqual:@"jpeg"];
    NSNumber *requested = request[@"factor"] ?: @2;
    if (![requested isEqual:@2] && ![requested isEqual:@4])
        return reject(@"Unsupported factor");
    NSUInteger factor = requested.unsignedIntegerValue;
    if (factor == 4 && !jpeg)
        return reject(@"4× requires JPEG transport");
    NSUInteger side = jpeg ? 1280 : 640, area = jpeg ? 1280 * 720 : 640 * 360;
    if (!w || !h || w > side || h > side || w * h > area || !(dt > 0 && dt <= 1))
        return reject(@"Invalid frame dimensions or duration");
    BOOL reuse = pair && width == w && height == h && [lastFrame isEqual:request[@"from"]];
    auto decode = [&](id text) { return jpeg ? decodeJPEG(text, w, h) : pixels(text, w * h * 4); };
    NSData *prev = reuse ? nil : decode(request[@"previous"]), *cur = decode(request[@"current"]);
    if (!cur || (!reuse && !prev))
        return reject(@"Missing or invalid input frame");
    NSError *error = nil;
    if (!pair || width != w || height != h) {
        width = w;
        height = h;
        pair = [[FramePair alloc] initWithWidth:w height:h error:&error];
        if (!pair)
            return reject(error.localizedDescription ?: @"Unable to initialize interpolation");
    }
    NSArray<NSData *> *frames = [pair framesFrom:(const uint8_t *)prev.bytes
                                              to:(const uint8_t *)cur.bytes
                                          factor:factor
                                     consecutive:reuse
                                         seconds:dt
                                           error:&error];
    lastFrame = frames ? request[@"to"] : nil;
    if (!frames)
        return reject(error.localizedDescription ?: @"Frame interpolation failed");
    if (jpeg) {
        NSMutableArray *images = [NSMutableArray arrayWithCapacity:frames.count];
        NSUInteger budget = 760000 / frames.count;
        for (NSData *frame in frames) {
            NSData *data = nil;
            for (double quality : {0.90, 0.65, 0.40, 0.20}) {
                data = encodeJPEG(frame, w, h, quality);
                if (data.length && data.length <= budget)
                    break;
            }
            if (!data.length || data.length > budget)
                return reject(@"JPEG exceeds the native-message limit");
            [images addObject:[data base64EncodedStringWithOptions:0]];
        }
        return factor == 2 ? @{@"jpeg" : images[0]} : @{@"phases" : images};
    }
    NSData *mid = frames.firstObject;
    NSMutableData *rgb = [NSMutableData dataWithLength:w * h * 3];
    const uint8_t *src = (const uint8_t *)mid.bytes;
    uint8_t *dst = (uint8_t *)rgb.mutableBytes;
    for (NSUInteger i = 0; i < w * h; i++) {
        dst[i * 3] = src[i * 4];
        dst[i * 3 + 1] = src[i * 4 + 1];
        dst[i * 3 + 2] = src[i * 4 + 2];
    }
    return @{@"rgb" : [rgb base64EncodedStringWithOptions:0]};
}
@end

int main() {
    @autoreleasepool {
        Host *host = [Host new];
        for (;;) {
            @autoreleasepool {
                uint32_t length;
                size_t got = fread(&length, 1, sizeof(length), stdin);
                if (!got && feof(stdin))
                    return 0;
                if (got != sizeof(length) || !length || length > 3 * 1024 * 1024)
                    return 1;
                NSMutableData *payload = [NSMutableData dataWithLength:length];
                if (fread(payload.mutableBytes, 1, length, stdin) != length)
                    return 1;
                id req = [NSJSONSerialization JSONObjectWithData:payload options:0 error:nil];
                NSDictionary *reply =
                    [req isKindOfClass:NSDictionary.class] ? [host handle:req] : reject(@"Expected an object");
                NSData *json = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
                length = (uint32_t)json.length;
                if (!length || length >= 1024 * 1024 || fwrite(&length, 1, 4, stdout) != 4 ||
                    fwrite(json.bytes, 1, length, stdout) != length || fflush(stdout))
                    return 1;
            }
        }
    }
}
