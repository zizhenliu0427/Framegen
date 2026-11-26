#import "FramePair.h"
#import <Metal/Metal.h>
#import <MetalFX/MetalFX.h>
#include <cmath>

static NSError *failure(NSString *detail) {
    return [NSError errorWithDomain:@"Framegen.MetalFX" code:1 userInfo:@{NSLocalizedDescriptionKey : detail}];
}

static const char *kernels = R"metal(
#include <metal_stdlib>
using namespace metal;
constexpr sampler linear(coord::pixel, address::clamp_to_edge, filter::linear);
float luma(texture2d<float> image, float2 p) {
    return dot(image.sample(linear,p).rgb,float3(0.2126,0.7152,0.0722));
}
kernel void blocks(texture2d<float> prev [[texture(0)]], texture2d<float> cur [[texture(1)]],
                   texture2d<float,access::write> grid [[texture(2)]], uint2 pos [[thread_position_in_grid]]) {
    if (pos.x>=grid.get_width() || pos.y>=grid.get_height()) return;
    float2 center=float2(pos)*12+6.5;
    float reference[16];
    for(int j=0;j<16;j++) reference[j]=luma(cur,center+float2((j%4)*3-5,(j/4)*3-5));
    float2 best=0; float bestCost=1e9;
    for(int step=8;step>=1;step/=2) {
        float2 base=best;
        for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++) {
            float2 d=base+float2(x,y)*step;
            float cost=0.0005*length(d);
            for(int j=0;j<16;j++) cost+=abs(reference[j]-luma(prev,center+d+float2((j%4)*3-5,(j/4)*3-5)));
            if(cost<bestCost){bestCost=cost;best=d;}
        }
    }
    grid.write(float4(best,0,0),pos);
}
kernel void guides(texture2d<float> grid [[texture(0)]], texture2d<float,access::write> motion [[texture(1)]],
                   texture2d<float,access::write> depth [[texture(2)]], uint2 p [[thread_position_in_grid]]) {
    if(p.x>=motion.get_width() || p.y>=motion.get_height()) return;
    motion.write(grid.sample(linear,(float2(p)+0.5)/12),p);
    depth.write(float4(0.5),p);
}
)metal";

@implementation FramePair {
    id<MTLCommandQueue> queue;
    MTLFXFrameInterpolatorDescriptor *descriptor;
    id<MTLFXFrameInterpolator> fx, halfRateFX;
    id<MTLTexture> quarter, threeQuarter;
    id<MTLBuffer> quarterReadback, threeQuarterReadback;
    BOOL halfHistory;
    id<MTLComputePipelineState> blockPass, guidePass;
    id<MTLTexture> left, right, grid, motion, depth, output;
    id<MTLBuffer> readback;
    NSUInteger w, h, row;
}
+ (NSString *)deviceName {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    return device && [MTLFXFrameInterpolatorDescriptor supportsDevice:device] ? device.name : nil;
}
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height error:(NSError **)error {
    self = [super init];
    if (!self)
        return nil;
    w = width;
    h = height;
    if (!w || !h || w > 4096 || h > 4096 || w * h > 3840 * 2160) {
        *error = failure(@"Unsupported frame size");
        return nil;
    }
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (!device || ![MTLFXFrameInterpolatorDescriptor supportsDevice:device]) {
        *error = failure(@"MetalFX frame interpolation is unavailable on this GPU");
        return nil;
    }
    queue = [device newCommandQueue];
    MTLFXFrameInterpolatorDescriptor *d = [MTLFXFrameInterpolatorDescriptor new];
    d.inputWidth = d.outputWidth = w;
    d.inputHeight = d.outputHeight = h;
    d.colorTextureFormat = d.outputTextureFormat = MTLPixelFormatRGBA8Unorm;
    d.motionTextureFormat = MTLPixelFormatRG16Float;
    d.depthTextureFormat = MTLPixelFormatR32Float;
    descriptor = d;
    fx = [d newFrameInterpolatorWithDevice:device];
    if (!fx) {
        *error = failure(@"MetalFX rejected the frame format");
        return nil;
    }
    id<MTLLibrary> library = [device newLibraryWithSource:[NSString stringWithUTF8String:kernels]
                                                  options:nil
                                                    error:error];
    if (!library)
        return nil;
    blockPass = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"blocks"]
                                                      error:error];
    if (!blockPass)
        return nil;
    guidePass = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"guides"]
                                                      error:error];
    if (!guidePass)
        return nil;
    auto texture = [&](MTLPixelFormat format, NSUInteger width, NSUInteger height, MTLTextureUsage usage,
                       MTLStorageMode storage) {
        auto desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format
                                                                       width:width
                                                                      height:height
                                                                   mipmapped:NO];
        desc.storageMode = storage;
        desc.usage = usage;
        return [device newTextureWithDescriptor:desc];
    };
    auto inputs = fx.colorTextureUsage | MTLTextureUsageShaderRead;
    left = texture(d.colorTextureFormat, w, h, inputs, MTLStorageModeShared);
    right = texture(d.colorTextureFormat, w, h, inputs, MTLStorageModeShared);
    grid = texture(d.motionTextureFormat, (w + 11) / 12, (h + 11) / 12,
                   MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite, MTLStorageModePrivate);
    motion = texture(d.motionTextureFormat, w, h, fx.motionTextureUsage | MTLTextureUsageShaderWrite,
                     MTLStorageModePrivate);
    depth = texture(d.depthTextureFormat, w, h, fx.depthTextureUsage | MTLTextureUsageShaderWrite,
                    MTLStorageModePrivate);
    output = texture(d.outputTextureFormat, w, h, fx.outputTextureUsage | inputs, MTLStorageModePrivate);
    row = (w * 4 + 255) & ~NSUInteger(255);
    readback = [device newBufferWithLength:row * h options:MTLResourceStorageModeShared];
    if (!queue || !left || !right || !grid || !motion || !depth || !output || !readback) {
        *error = failure(@"Metal allocation failed");
        return nil;
    }
    fx.nearPlane = 0.1f;
    fx.farPlane = 100;
    fx.fieldOfView = 60;
    fx.aspectRatio = (float)w / h;
    fx.depthReversed = NO;
    fx.motionVectorScaleX = fx.motionVectorScaleY = 1;
    fx.motionTexture = motion;
    fx.depthTexture = depth;
    fx.outputTexture = output;
    return self;
}
- (BOOL)prepareQuarters:(NSError **)error {
    if (halfRateFX)
        return YES;
    id<MTLDevice> device = queue.device;
    id<MTLFXFrameInterpolator> half = [descriptor newFrameInterpolatorWithDevice:device];
    auto desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:fx.outputTextureFormat
                                                                   width:w
                                                                  height:h
                                                               mipmapped:NO];
    desc.storageMode = MTLStorageModePrivate;
    desc.usage = half.outputTextureUsage;
    quarter = [device newTextureWithDescriptor:desc];
    threeQuarter = [device newTextureWithDescriptor:desc];
    quarterReadback = [device newBufferWithLength:row * h options:MTLResourceStorageModeShared];
    threeQuarterReadback = [device newBufferWithLength:row * h options:MTLResourceStorageModeShared];
    if (!half || !quarter || !threeQuarter || !quarterReadback || !threeQuarterReadback) {
        *error = failure(@"MetalFX could not allocate 4× outputs");
        return NO;
    }
    half.nearPlane = fx.nearPlane;
    half.farPlane = fx.farPlane;
    half.fieldOfView = fx.fieldOfView;
    half.aspectRatio = fx.aspectRatio;
    half.depthReversed = fx.depthReversed;
    half.depthTexture = depth;
    half.motionTexture = motion;
    half.motionVectorScaleX = half.motionVectorScaleY = 0.5f;
    halfRateFX = half;
    return YES;
}
- (NSArray<NSData *> *)framesFrom:(const uint8_t *)previous
                               to:(const uint8_t *)current
                           factor:(NSUInteger)factor
                      consecutive:(BOOL)consecutive
                          seconds:(float)seconds
                            error:(NSError **)error {
    if (factor != 2 && factor != 4) {
        *error = failure(@"Expected 2× or 4×");
        return nil;
    }
    if (factor == 4 && ![self prepareQuarters:error])
        return nil;
    MTLRegion region = MTLRegionMake2D(0, 0, w, h);
    if (consecutive) {
        id<MTLTexture> swap = left;
        left = right;
        right = swap;
    } else
        [left replaceRegion:region mipmapLevel:0 withBytes:previous bytesPerRow:w * 4];
    [right replaceRegion:region mipmapLevel:0 withBytes:current bytesPerRow:w * 4];
    id<MTLCommandBuffer> cb = [queue commandBuffer];
    auto dispatch = [&](id<MTLComputePipelineState> pipe, NSArray<id<MTLTexture>> *textures,
                        id<MTLTexture> target) {
        auto enc = [cb computeCommandEncoder];
        [enc setComputePipelineState:pipe];
        for (NSUInteger i = 0; i < textures.count; i++)
            [enc setTexture:textures[i] atIndex:i];
        [enc dispatchThreads:MTLSizeMake(target.width, target.height, 1)
            threadsPerThreadgroup:MTLSizeMake(8, 8, 1)];
        [enc endEncoding];
    };
    auto interpolate = [&](id<MTLFXFrameInterpolator> engine, id<MTLTexture> a, id<MTLTexture> b,
                           id<MTLTexture> target, float dt, bool reset) {
        engine.deltaTime = dt;
        engine.outputTexture = target;
        if (reset) {
            engine.prevColorTexture = a;
            engine.colorTexture = a;
            engine.shouldResetHistory = YES;
            [engine encodeToCommandBuffer:cb];
            engine.shouldResetHistory = NO;
            // After discontinuities MetalFX on M4 Pro copies an endpoint until its temporal history is primed.
            for (int warm = 0; warm < 2; ++warm)
                [engine encodeToCommandBuffer:cb];
        }
        engine.prevColorTexture = a;
        engine.colorTexture = b;
        engine.shouldResetHistory = NO;
        [engine encodeToCommandBuffer:cb];
    };
    dispatch(blockPass, @[ left, right, grid ], grid);
    dispatch(guidePass, @[ grid, motion, depth ], motion);
    interpolate(fx, left, right, output, seconds, !consecutive);
    if (factor == 4) {
        interpolate(halfRateFX, left, output, quarter, seconds / 2, !consecutive || !halfHistory);
        interpolate(halfRateFX, output, right, threeQuarter, seconds / 2, false);
    }
    auto blit = [cb blitCommandEncoder];
    auto copy = [&](id<MTLTexture> tex, id<MTLBuffer> buffer) {
        [blit copyFromTexture:tex
                         sourceSlice:0
                         sourceLevel:0
                        sourceOrigin:MTLOriginMake(0, 0, 0)
                          sourceSize:MTLSizeMake(w, h, 1)
                            toBuffer:buffer
                   destinationOffset:0
              destinationBytesPerRow:row
            destinationBytesPerImage:row * h];
    };
    copy(output, readback);
    if (factor == 4) {
        copy(quarter, quarterReadback);
        copy(threeQuarter, threeQuarterReadback);
    }
    [blit endEncoding];
    [cb commit];
    [cb waitUntilCompleted];
    if (!cb || cb.status != MTLCommandBufferStatusCompleted) {
        *error = cb.error ?: failure(@"Metal command failed");
        return nil;
    }
    halfHistory = factor == 4;
    auto packed = [&](id<MTLBuffer> buffer) -> NSData * {
        if (row == w * 4)
            return [NSData dataWithBytes:buffer.contents length:row * h];
        NSMutableData *data = [NSMutableData dataWithLength:w * h * 4];
        for (NSUInteger y = 0; y < h; ++y)
            memcpy((uint8_t *)data.mutableBytes + y * w * 4, (uint8_t *)buffer.contents + y * row, w * 4);
        return data;
    };
    if (factor == 4)
        return @[ packed(quarterReadback), packed(readback), packed(threeQuarterReadback) ];
    return @[ packed(readback) ];
}
@end
