#include <turbojpeg.h>
static NSData *decodeJPEG(id text, NSUInteger w, NSUInteger h) {
    if (![text isKindOfClass:NSString.class] || [text length] > 1400000)
        return nil;
    NSData *data = [[NSData alloc] initWithBase64EncodedString:text options:0];
    if (!data.length)
        return nil;
    static tjhandle decoder = tj3Init(TJINIT_DECOMPRESS);
    if (!decoder || tj3DecompressHeader(decoder, (const unsigned char *)data.bytes, data.length) < 0 ||
        tj3Get(decoder, TJPARAM_JPEGWIDTH) != (int)w || tj3Get(decoder, TJPARAM_JPEGHEIGHT) != (int)h)
        return nil;
    NSMutableData *pixels = [NSMutableData dataWithLength:w * h * 4];
    if (tj3Decompress8(decoder, (const unsigned char *)data.bytes, data.length,
                       (unsigned char *)pixels.mutableBytes, (int)w * 4, TJPF_RGBA) < 0)
        return nil;
    return pixels;
}
static NSData *encodeJPEG(NSData *rgba, NSUInteger w, NSUInteger h, double quality) {
    static tjhandle encoder = tj3Init(TJINIT_COMPRESS);
    unsigned char *out = nullptr;
    size_t size = 0;
    if (!encoder || tj3Set(encoder, TJPARAM_QUALITY, (int)(quality * 100 + 0.5)) < 0 ||
        tj3Set(encoder, TJPARAM_SUBSAMP, TJSAMP_420) < 0)
        return nil;
    int result = tj3Compress8(encoder, (const unsigned char *)rgba.bytes, (int)w, (int)w * 4, (int)h,
                              TJPF_RGBA, &out, &size);
    NSData *data = result < 0 ? nil : [NSData dataWithBytes:out length:size];
    tj3Free(out);
    return data;
}
