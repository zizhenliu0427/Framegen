#import <Foundation/Foundation.h>

@interface FramePair : NSObject
+ (NSString *)deviceName;
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height error:(NSError **)error;
- (NSArray<NSData *> *)framesFrom:(const uint8_t *)previous
                               to:(const uint8_t *)current
                           factor:(NSUInteger)factor
                      consecutive:(BOOL)consecutive
                          seconds:(float)seconds
                            error:(NSError **)error;
@end
