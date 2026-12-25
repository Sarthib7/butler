/* The one C helper butler-capture needs: ImageIO's JPEG quality key
   (kCGImageDestinationLossyCompressionQuality, the documented replacement for the removed
   kCGImagePropertyJPEGQuality) and the CFType dictionary callbacks are C data symbols, which
   Blood's `extern service` symbol binding cannot address. Returns an owned CFDictionaryRef
   { quality-key: CFNumber(quality) }, or NULL on allocation failure. */
#include <CoreFoundation/CoreFoundation.h>
#include <ImageIO/ImageIO.h>

CFDictionaryRef butler_capture_jpeg_props(double quality) {
    CFNumberRef q = CFNumberCreate(NULL, kCFNumberDoubleType, &quality);
    if (!q) { return NULL; }
    const void *keys[1] = { (const void *)kCGImageDestinationLossyCompressionQuality };
    const void *values[1] = { (const void *)q };
    CFDictionaryRef props = CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFRelease(q);
    return props;
}
