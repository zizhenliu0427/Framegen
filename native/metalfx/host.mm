#import "FramePair.h"
#ifdef FRAMEGEN_VIDEOTOOLBOX
#import "HDRBridge.h"
#import <VideoToolbox/VideoToolbox.h>
#endif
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

#ifdef FRAMEGEN_TURBOJPEG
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
#ifdef FRAMEGEN_VIDEOTOOLBOX
    FGHDRBridge *bridge;
    NSString *transfer;
    BOOL fullRange;
#endif
}
- (NSDictionary *)handle:(NSDictionary *)request {
    if ([request[@"op"] isEqual:@"probe"]) {
        NSString *device = [FramePair deviceName];
        NSMutableDictionary *reply = [@{@"version" : @2, @"factors" : @[ @2, @4 ]} mutableCopy];
#ifdef FRAMEGEN_VIDEOTOOLBOX
        BOOL frc = [VTFrameRateConversionConfiguration isSupported];
        reply[@"hdrVP9"] = @(frc);
        if (!device && frc) device = @"VideoToolbox FRC";
#endif
        if (!device) return reject(@"Native frame interpolation is unavailable");
        reply[@"device"] = device;
        return reply;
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
    BOOL hdr = NO, change = NO;
#ifdef FRAMEGEN_VIDEOTOOLBOX
    hdr = [request[@"encoding"] isEqual:@"vp9-hdr"];
    NSString *curve = request[@"transfer"];
    BOOL full = [request[@"fullRange"] isEqual:@YES];
    if (hdr && ((![curve isEqual:@"pq"] && ![curve isEqual:@"hlg"]) ||
                ![request[@"fullRange"] isKindOfClass:NSNumber.class] || ((w | h) & 1)))
        return reject(@"Invalid HDR color or dimensions");
    change = hdr ? !bridge || ![transfer isEqual:curve] || fullRange != full : bridge != nil;
#endif
    NSNumber *requested = request[@"factor"] ?: @2;
    if (![requested isEqual:@2] && ![requested isEqual:@4])
        return reject(@"Unsupported factor");
    NSUInteger factor = requested.unsignedIntegerValue;
    if (factor == 4 && !jpeg && !hdr)
        return reject(@"4× requires JPEG transport");
    NSUInteger side = jpeg || hdr ? 1280 : 640, area = jpeg || hdr ? 1280 * 720 : 640 * 360;
    if (!w || !h || w > side || h > side || w * h > area || !(dt > 0 && dt <= 1))
        return reject(@"Invalid frame dimensions or duration");
    NSError *error = nil;
    if (!pair || width != w || height != h || change) {
        lastFrame = nil;
        width = w;
        height = h;
#ifdef FRAMEGEN_VIDEOTOOLBOX
        bridge = nil;
        if (hdr) {
            transfer = [curve copy];
            fullRange = full;
            bridge = [[FGHDRBridge alloc] initWithWidth:(int)w height:(int)h hlg:[curve isEqual:@"hlg"] fullRange:full];
            pair = bridge ? [[FramePair alloc] initWithHDRWidth:w height:h error:&error] : nil;
        } else
#endif
            pair = [[FramePair alloc] initWithWidth:w height:h error:&error];
        if (!pair)
            return reject(error.localizedDescription ?: @"Unable to initialize interpolation");
    }
    BOOL reuse = [lastFrame isEqual:request[@"from"]];
    auto decode = [&](id text) -> NSData * {
#ifdef FRAMEGEN_VIDEOTOOLBOX
        if (hdr) return [bridge decodeKeyframe:text];
#endif
        return jpeg ? decodeJPEG(text, w, h) : pixels(text, w * h * 4);
    };
    NSData *prev = reuse ? nil : decode(request[@"previous"]), *cur = decode(request[@"current"]);
    if (!cur || (!reuse && !prev)) return reject(@"Missing or invalid input frame");
    NSArray<NSData *> *frames = [pair framesFrom:(const uint8_t *)prev.bytes
                                              to:(const uint8_t *)cur.bytes
                                          factor:factor
                                     consecutive:reuse
                                         seconds:dt
                                           error:&error];
    lastFrame = frames ? request[@"to"] : nil;
    if (!frames)
        return reject(error.localizedDescription ?: @"Frame interpolation failed");
#ifdef FRAMEGEN_VIDEOTOOLBOX
    if (hdr) {
        NSMutableArray *phases = [NSMutableArray new];
        for (NSData *frame in frames) {
            NSData *data = [bridge encodePhase:frame];
            if (!data) return reject(@"Unable to return HDR phase");
            [phases addObject:[data base64EncodedStringWithOptions:0]];
        }
        return @{@"hdrPhases": phases};
    }
#endif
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

static bool writeReply(NSDictionary *reply) {
    NSData *json = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
    uint32_t length = (uint32_t)json.length;
    return length && length < 1024 * 1024 && fwrite(&length, 1, 4, stdout) == 4 &&
           fwrite(json.bytes, 1, length, stdout) == length && fflush(stdout) == 0;
}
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
                NSArray<NSString *> *phases = reply[@"hdrPhases"];
                if (phases) {
                    for (NSUInteger index = 0; index < phases.count; ++index) {
                        NSString *phase = phases[index];
                        for (NSUInteger offset = 0; offset < phase.length; offset += 900000) {
                            NSRange range = NSMakeRange(offset, MIN(phase.length - offset, 900000));
                            if (!writeReply(@{@"phase": @(index), @"chunk": [phase substringWithRange:range]})) return 1;
                        }
                    }
                    reply = @{@"parts": @(phases.count)};
                }
                if (!writeReply(reply)) return 1;
            }
        }
    }
}
