/// The 3D viewer's shapes (1.4, hub only), mirroring cameraSchema, clipSchema and sceneSchema in src/model3d/scene.ts.
/// Strict all the way down, as there: a scene comes from the engine and a camera or clip from a viewer, and a field
/// neither side knows is refused rather than carried along. JSON numbers are always finite, so zod's finite checks
/// need nothing here.
enum ViewerShapes {
    /// A piece name as a viewer sends it (`f12`): only its length, since the engine checks it against the open part.
    static let piece: Rule = .text(min: 1, max: 16)

    /// The longest flag text (MAX_FLAG_TEXT).
    static let maxFlagText = 120

    static let numbers: Rule = .oneOf(["faces", "edges", "vertices", "none"])

    static let camera: Rule = .strict([
        req("azimuth", .number),
        req("elevation", .numberIn(-90...90)),
        req("distance", .positive),
        req("target", .tuple([.number, .number, .number])),
        req("projection", .oneOf(["perspective", "orthographic"])),
    ])

    static let clip: Rule = .strict([
        req("axis", .oneOf(["x", "y", "z"])),
        req("position", .numberIn(0...1)),
        req("flip", .bool),
    ])

    /// A note pinned to a piece; its id is never reused in a scene.
    static let flag: Rule = .strict([
        req("id", .sequence), req("target", .pieceName), req("text", .text(min: 1, max: maxFlagText)),
    ])

    static let scene: Rule = .strict([
        // Absolute: the engine resolves a path before it opens it. `openedAt`: when the part was opened.
        req(
            "file",
            .strict([
                req("path", .absolutePath), req("size", .count), req("mtimeMs", .number), opt("openedAt", .count),
            ])
        ),
        req("camera", camera),
        opt("clip", clip),
        req("partColor", .hexColor),
        req("colors", .recordOf(key: .pieceName, value: .hexColor)),
        req("selection", .array(.pieceName)),
        req("flags", .array(flag)),
        req("nextFlagId", .sequence),
        req("numbers", numbers),
    ])
}
