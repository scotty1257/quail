// Draws Quail.app's icon into an .iconset folder: `swift scripts/mac-app-icon.swift <out.iconset>`, then
// `iconutil -c icns <out.iconset>`. scripts/build-mac-app.mjs runs both, so no binary icon lives in the repo.
//
// The drawing is original (SF Symbols may not be used in app icons): a round quail with its curled topknot, on the
// macOS icon grid (a 1024 canvas with an 824-point rounded square, so it sits with other apps in the Dock).

import AppKit

let arguments = CommandLine.arguments
guard arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: swift scripts/mac-app-icon.swift <out.iconset>\n".utf8))
    exit(2)
}
let output = URL(fileURLWithPath: arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
        blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

/// Draws the icon in a 1024-point space; the caller scales the context to the target size.
func drawIcon() {
    // The tile: a warm dusk gradient on the standard rounded square, with a soft drop shadow.
    let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
    let tilePath = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
    shadow.shadowBlurRadius = 24
    shadow.shadowOffset = NSSize(width: 0, height: -10)
    shadow.set()
    color(0x2b3a55).setFill()
    tilePath.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(colors: [color(0xf6c177), color(0xe07a5f), color(0x3d405b)])?.draw(in: tilePath, angle: -90)

    // Ground line the bird stands on.
    color(0x2b2d42, 0.35).setFill()
    NSBezierPath(ovalIn: NSRect(x: 270, y: 228, width: 500, height: 60)).fill()

    let ink = color(0x3b2f2f)
    let body = color(0x6b4f3f)
    let cream = color(0xf4e9d8)

    // Body: a plump oval, darker back.
    let bodyRect = NSRect(x: 250, y: 260, width: 500, height: 380)
    body.setFill()
    NSBezierPath(ovalIn: bodyRect).fill()

    // Wing: a darker teardrop on the back, behind the breast.
    let wing = NSBezierPath()
    wing.move(to: NSPoint(x: 270, y: 500))
    wing.curve(to: NSPoint(x: 470, y: 420), controlPoint1: NSPoint(x: 330, y: 360), controlPoint2: NSPoint(x: 450, y: 350))
    wing.curve(to: NSPoint(x: 280, y: 470), controlPoint1: NSPoint(x: 440, y: 470), controlPoint2: NSPoint(x: 330, y: 520))
    color(0x4a3a30).setFill()
    wing.fill()

    // Breast: a cream oval with scaled speckles, the quail's spotted front.
    let breast = NSRect(x: 420, y: 280, width: 300, height: 280)
    cream.setFill()
    NSBezierPath(ovalIn: breast).fill()
    ink.withAlphaComponent(0.55).setFill()
    for (x, y) in [(500, 470), (560, 430), (620, 470), (520, 370), (590, 340), (650, 395), (470, 410)] {
        NSBezierPath(ovalIn: NSRect(x: x, y: y, width: 26, height: 18)).fill()
    }

    // Head.
    let head = NSRect(x: 560, y: 560, width: 200, height: 190)
    body.setFill()
    NSBezierPath(ovalIn: head).fill()

    // Face: the cream cheek stripe.
    let cheek = NSBezierPath()
    cheek.move(to: NSPoint(x: 640, y: 600))
    cheek.curve(to: NSPoint(x: 752, y: 640), controlPoint1: NSPoint(x: 690, y: 585), controlPoint2: NSPoint(x: 735, y: 600))
    cheek.curve(to: NSPoint(x: 640, y: 600), controlPoint1: NSPoint(x: 720, y: 630), controlPoint2: NSPoint(x: 680, y: 625))
    cream.setFill()
    cheek.fill()

    // Topknot: the curled plume that makes it a quail, leaning forward over the beak.
    let plume = NSBezierPath()
    plume.move(to: NSPoint(x: 655, y: 735))
    plume.curve(to: NSPoint(x: 760, y: 845), controlPoint1: NSPoint(x: 640, y: 800), controlPoint2: NSPoint(x: 690, y: 860))
    plume.curve(to: NSPoint(x: 790, y: 790), controlPoint1: NSPoint(x: 805, y: 835), controlPoint2: NSPoint(x: 810, y: 800))
    plume.curve(to: NSPoint(x: 680, y: 742), controlPoint1: NSPoint(x: 760, y: 815), controlPoint2: NSPoint(x: 700, y: 800))
    plume.close()
    ink.setFill()
    plume.fill()

    // Beak and eye.
    let beak = NSBezierPath()
    beak.move(to: NSPoint(x: 752, y: 668))
    beak.line(to: NSPoint(x: 800, y: 650))
    beak.line(to: NSPoint(x: 748, y: 636))
    beak.close()
    ink.setFill()
    beak.fill()
    NSBezierPath(ovalIn: NSRect(x: 690, y: 665, width: 26, height: 26)).fill()
    cream.setFill()
    NSBezierPath(ovalIn: NSRect(x: 699, y: 677, width: 8, height: 8)).fill()

    // Legs.
    ink.setStroke()
    for x in [440.0, 520.0] {
        let leg = NSBezierPath()
        leg.lineWidth = 14
        leg.lineCapStyle = .round
        leg.move(to: NSPoint(x: x, y: 290))
        leg.line(to: NSPoint(x: x - 10, y: 252))
        leg.line(to: NSPoint(x: x + 22, y: 252))
        leg.stroke()
    }
}

/// One PNG of the icon at `pixels` square.
func render(pixels: Int) throws -> Data {
    guard
        let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
        let context = NSGraphicsContext(bitmapImageRep: bitmap)
    else { throw CocoaError(.fileWriteUnknown) }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    let scale = CGFloat(pixels) / 1024
    context.cgContext.scaleBy(x: scale, y: scale)
    drawIcon()
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    return png
}

// The sizes iconutil expects in an .iconset.
for points in [16, 32, 128, 256, 512] {
    try render(pixels: points).write(to: output.appendingPathComponent("icon_\(points)x\(points).png"))
    try render(pixels: points * 2).write(to: output.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
