#import <Foundation/Foundation.h>

@interface FGHDRBridge : NSObject
- (instancetype)initWithWidth:(int)width height:(int)height hlg:(BOOL)hlg fullRange:(BOOL)fullRange;
- (NSData *)decodeKeyframe:(NSString *)encoded;
- (NSData *)encodePhase:(NSData *)linearRGBA;
@end
