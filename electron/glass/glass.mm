// The sidebar's Liquid Glass: macOS 26's NSGlassEffectView, put into an app window behind the web page, over the
// sidebar's column. Electron's vibrancy offers only the older NSVisualEffectView materials, and a page can't sample
// what is behind its window, so the glass has to be a native view. The page stays clear over it (app.css).
//
// It is a Node-API module, so it loads in any Electron without a rebuild against Electron's headers. Electron runs
// the main process's JavaScript on the Cocoa main thread, so these calls may touch AppKit directly.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>

/** The key the window's glass view is kept under, so a later call finds and moves or removes the same view. */
static char kGlassKey;

/** The NSView an Electron window's getNativeWindowHandle() buffer points at, or nil for anything else. */
static NSView *viewFromHandle(napi_env env, napi_value value) {
  bool isBuffer = false;
  if (napi_is_buffer(env, value, &isBuffer) != napi_ok || !isBuffer) return nil;
  void *data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok || length != sizeof(void *)) return nil;
  void *pointer = *static_cast<void **>(data);
  if (!pointer) return nil;
  id object = (__bridge id)pointer;
  return [object isKindOfClass:[NSView class]] ? (NSView *)object : nil;
}

/** A number property of `object`, or `fallback` when it is missing or not a finite number. */
static double numberProperty(napi_env env, napi_value object, const char *name, double fallback) {
  napi_value value;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return fallback;
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return fallback;
  double number = fallback;
  napi_get_value_double(env, value, &number);
  return isfinite(number) ? number : fallback;
}

/** An sRGB colour from a property holding [r, g, b, a], each 0 to 1, or nil when it is missing or malformed. */
static NSColor *colorProperty(napi_env env, napi_value object, const char *name) {
  napi_value value;
  bool has = false;
  if (napi_has_named_property(env, object, name, &has) != napi_ok || !has) return nil;
  if (napi_get_named_property(env, object, name, &value) != napi_ok) return nil;
  bool isArray = false;
  uint32_t length = 0;
  if (napi_is_array(env, value, &isArray) != napi_ok || !isArray) return nil;
  if (napi_get_array_length(env, value, &length) != napi_ok || length != 4) return nil;
  double c[4];
  for (uint32_t i = 0; i < 4; i++) {
    napi_value element;
    if (napi_get_element(env, value, i, &element) != napi_ok) return nil;
    if (napi_get_value_double(env, element, &c[i]) != napi_ok || !isfinite(c[i]) || c[i] < 0 || c[i] > 1) return nil;
  }
  return [NSColor colorWithSRGBRed:c[0] green:c[1] blue:c[2] alpha:c[3]];
}

/**
 * setGlass(handle, glass | null): puts the glass over the window's left column, `glass.width` points wide, inset
 * `glass.inset` points from the window's edges with corners of `glass.radius`, tinted `glass.tintLight` in light
 * mode and `glass.tintDark` in dark ([r, g, b, a], 0 to 1) when both are given; null takes it away. It follows the window's height as the window resizes.
 */
static napi_value SetGlass(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_get_boolean(env, false, &result);
  if (argc < 2) return result;
  if (@available(macOS 26.0, *)) {
    NSView *handle = viewFromHandle(env, argv[0]);
    NSWindow *window = handle.window;
    NSView *content = window.contentView;
    if (!content) return result;
    NSGlassEffectView *glass = objc_getAssociatedObject(window, &kGlassKey);
    napi_valuetype type;
    napi_typeof(env, argv[1], &type);
    if (type != napi_object) {
      [glass removeFromSuperview];
      objc_setAssociatedObject(window, &kGlassKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      napi_get_boolean(env, true, &result);
      return result;
    }
    double width = numberProperty(env, argv[1], "width", 0);
    double inset = numberProperty(env, argv[1], "inset", 0);
    double radius = numberProperty(env, argv[1], "radius", 0);
    if (width <= 0) return result;
    if (!glass) {
      glass = [[NSGlassEffectView alloc] initWithFrame:NSZeroRect];
      glass.autoresizingMask = NSViewHeightSizable | NSViewMaxXMargin;
      // Over Electron's vibrancy view, if the window has one, and under the page.
      NSView *under = nil;
      for (NSView *view in content.subviews) {
        if ([view isKindOfClass:[NSVisualEffectView class]]) under = view;
      }
      if (under) [content addSubview:glass positioned:NSWindowAbove relativeTo:under];
      else [content addSubview:glass positioned:NSWindowBelow relativeTo:nil];
      objc_setAssociatedObject(window, &kGlassKey, glass, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    NSRect bounds = content.bounds;
    glass.frame = NSMakeRect(inset, inset, width - inset * 2, NSHeight(bounds) - inset * 2);
    glass.cornerRadius = radius;
    NSColor *light = colorProperty(env, argv[1], "tintLight");
    NSColor *dark = colorProperty(env, argv[1], "tintDark");
    glass.tintColor = light && dark ? [NSColor colorWithName:nil
                                             dynamicProvider:^NSColor *(NSAppearance *appearance) {
                                               NSAppearanceName match = [appearance
                                                   bestMatchFromAppearancesWithNames:@[
                                                     NSAppearanceNameAqua, NSAppearanceNameDarkAqua
                                                   ]];
                                               return [match isEqualToString:NSAppearanceNameDarkAqua] ? dark : light;
                                             }]
                                    : nil;
    napi_get_boolean(env, true, &result);
  }
  return result;
}

/** Whether this Mac has Liquid Glass: macOS 26 or later. */
static napi_value Supported(napi_env env, napi_callback_info info) {
  napi_value result;
  bool supported = false;
  if (@available(macOS 26.0, *)) supported = true;
  napi_get_boolean(env, supported, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "setGlass", NAPI_AUTO_LENGTH, SetGlass, nullptr, &fn);
  napi_set_named_property(env, exports, "setGlass", fn);
  napi_create_function(env, "supported", NAPI_AUTO_LENGTH, Supported, nullptr, &fn);
  napi_set_named_property(env, exports, "supported", fn);
  return exports;
}
