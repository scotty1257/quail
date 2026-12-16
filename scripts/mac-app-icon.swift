// Draws Quail.app's icon into an .iconset folder: `swift scripts/mac-app-icon.swift <icon.svg> <out.iconset>`, then
// `iconutil -c icns <out.iconset>`. scripts/mac-icon.mjs runs both for the desktop builds, so no binary icon lives in
// the repo.
//
// The drawing is quail's logo (web/src/logo.ts), read back out of the favicon's path data, so the Dock and the browser
// tab show the same mark: the letter in the page's light ink on its dark background, on the macOS icon grid (a 1024
// canvas with an 824-point rounded square, so it sits with other apps in the Dock).

import AppKit

let arguments = CommandLine.arguments
guard arguments.count == 3 else {
    FileHandle.standardError.write(Data("usage: swift scripts/mac-app-icon.swift <icon.svg> <out.iconset>\n".utf8))
    exit(2)
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("mac-app-icon: \(message)\n".utf8))
    exit(1)
}

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
        blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

/// The `d` of every <path> in the SVG: the logo's parts, in its own frame with y downwards.
func pathData(_ svg: String) -> [String] {
    let regex = try! NSRegularExpression(pattern: #"<path[^>]*\sd="([^"]+)""#)
    let range = NSRange(svg.startIndex..., in: svg)
    return regex.matches(in: svg, range: range).compactMap { match in
        Range(match.range(at: 1), in: svg).map { String(svg[$0]) }
    }
}

/// One path's data as a Bezier path, still y downwards. The favicon uses only absolute M, L, Q, C and Z
/// (test/web-logo.test.ts holds it to that), so anything else stops the build rather than drawing a broken icon.
func bezier(_ d: String) -> NSBezierPath {
    let path = NSBezierPath()
    let scanner = Scanner(string: d)
    scanner.charactersToBeSkipped = CharacterSet(charactersIn: " ,\n")
    var command: Character = "M"
    func number() -> CGFloat {
        guard let value = scanner.scanDouble() else { fail("expected a number at \(scanner.currentIndex) in \(d)") }
        return CGFloat(value)
    }
    func point() -> NSPoint { NSPoint(x: number(), y: number()) }
    while !scanner.isAtEnd {
        let before = scanner.currentIndex
        if let next = scanner.scanCharacter(), next.isLetter {
            command = next
        } else {
            scanner.currentIndex = before
        }
        switch command {
        case "M":
            path.move(to: point())
            command = "L"  // Further pairs after a move are lines, as SVG reads them.
        case "L":
            path.line(to: point())
        case "C":
            let (c1, c2, end) = (point(), point(), point())
            path.curve(to: end, controlPoint1: c1, controlPoint2: c2)
        case "Q":
            // A quadratic as the cubic that draws the same curve: each control point two thirds of the way to it.
            let (control, end) = (point(), point())
            let start = path.currentPoint
            func toward(_ from: NSPoint) -> NSPoint {
                NSPoint(x: from.x + 2 / 3 * (control.x - from.x), y: from.y + 2 / 3 * (control.y - from.y))
            }
            path.curve(to: end, controlPoint1: toward(start), controlPoint2: toward(end))
        case "Z":
            path.close()
            command = "?"  // Z takes no numbers: one after it is malformed, not a repeat.
        default:
            fail("cannot read the path data at \(scanner.currentIndex.utf16Offset(in: d)) in \(d)")
        }
    }
    return path
}

/// Draws the icon in a 1024-point space; the caller scales the context to the target size.
func drawIcon(_ logo: [NSBezierPath]) {
    // The tile: the page's dark background, a shade lighter at the top, on the standard rounded square with a soft
    // drop shadow.
    let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
    let tilePath = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
    shadow.shadowBlurRadius = 24
    shadow.shadowOffset = NSSize(width: 0, height: -10)
    shadow.set()
    color(0x161411).setFill()
    tilePath.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(starting: color(0x2c2823), ending: color(0x161411))?.draw(in: tilePath, angle: -90)

    // The logo, centred on the tile at 560 points tall, flipped from the SVG's y-down frame into AppKit's y-up one.
    let bounds = logo.reduce(NSRect.null) { $0.union($1.bounds) }
    let scale = 560 / bounds.height
    var place = AffineTransform(translationByX: 512, byY: 512)
    place.scale(x: scale, y: -scale)
    place.translate(x: -bounds.midX, y: -bounds.midY)
    color(0xece7df).setFill()
    for part in logo {
        let drawn = part.copy() as! NSBezierPath
        drawn.transform(using: place)
        drawn.fill()
    }
}

/// One PNG of the icon at `pixels` square.
func render(_ logo: [NSBezierPath], pixels: Int) throws -> Data {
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
    drawIcon(logo)
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    return png
}

guard let svg = try? String(contentsOfFile: arguments[1], encoding: .utf8) else { fail("cannot read \(arguments[1])") }
let logo = pathData(svg).map(bezier)
if logo.isEmpty { fail("\(arguments[1]) has no paths to draw") }

let output = URL(fileURLWithPath: arguments[2], isDirectory: true)
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

// The sizes iconutil expects in an .iconset.
for points in [16, 32, 128, 256, 512] {
    try render(logo, pixels: points).write(to: output.appendingPathComponent("icon_\(points)x\(points).png"))
    try render(logo, pixels: points * 2).write(to: output.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}
