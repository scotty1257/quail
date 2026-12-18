/// The Mockups pane's shapes (1.9, hub only), mirroring mockupSummarySchema in src/mockup/store.ts and the limits in
/// src/mockup/limits.ts. Strict, as there: a summary carries names, letters, widths, change times and picks, and a
/// summary with a page in it (or any field neither side knows) is refused.
enum MockupShapes {
    static let letter: Rule = .oneOf(["A", "B", "C"])
    static let width: Rule = .oneOf(["phone", "tablet", "desktop"])
    /// MAX_SET_NAME.
    static let setName: Rule = .text(min: 1, max: 60)

    static let open: Rule = .anyOf([.strict([req("set", setName), req("letter", letter)]), .null])

    static let summary: Rule = .strict([
        req(
            "sets",
            .arrayOf(
                .strict([
                    req("name", setName),
                    req(
                        "versions",
                        .arrayOf(
                            .strict([req("letter", letter), req("width", width), req("changedAt", .number)]),
                            min: 0, max: 3
                        )
                    ),
                    req("pick", .anyOf([letter, .null])),
                ]),
                min: 0, max: 20
            )
        ),
        req("open", open),
    ])
}
