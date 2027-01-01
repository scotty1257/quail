import Foundation

/// The cards a tool result carries for the clients beside its text: a search's sources, a forecast (1.18), prices or a
/// company (1.23) and a display card (1.24). They mirror sourcesSchema, weatherDisplaySchema, financeDisplaySchema and
/// cardDisplaySchema in src/engine/protocol/events.ts, whose limits are in src/interaction. Strict all the way down,
/// like the map: a client draws these, so an unknown key, a list over its cap or a string with a control character
/// refuses the frame.
enum CardShapes {
    // MARK: What the cards share

    /// One line of plain text that is not empty.
    private static func words(_ max: Int) -> Rule {
        .plainText(max: max, min: 1)
    }

    /// A calendar day as YYYY-MM-DD.
    private static let date: Rule = .refined(.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}"), isRealDay)
    /// The address of a source or a page. PlaceDetails' website is held to it too.
    static let sourceUrl: Rule = .refined(.text(min: 1, max: 2048), isSourceUrl)

    // MARK: Sources

    static let sources: Rule = .arrayOf(
        .strict([req("title", .plainText(max: 200)), req("url", sourceUrl)]), min: 1, max: 20
    )

    // MARK: Weather

    private static let temperature: Rule = .numberIn(-200...200)
    /// A WMO weather code.
    private static let weatherCode = whole(0...99)
    private static let chance: Rule = .numberIn(0...100)
    /// HH:MM on a 24-hour clock.
    private static let sunTime: Rule = .matches("(?:[01][0-9]|2[0-3]):[0-5][0-9]")

    private static let weatherNow: [Field] = [
        req("temp", temperature), req("feels", temperature), req("code", weatherCode), req("wind", .numberIn(0...500)),
        req("day", .bool),
    ]
    private static let weatherDay: [Field] = [
        req("date", date), req("code", weatherCode), req("hi", temperature), req("lo", temperature),
        opt("rain", chance), opt("sunrise", sunTime), req("sunset", sunTime),
    ]
    private static let weatherHour: [Field] = [
        req("hour", whole(0...23)), req("temp", temperature), req("code", weatherCode), opt("rain", chance),
        req("day", .bool),
    ]
    /// The hours of a part of one day.
    private static let weatherHours: [Field] = [
        req("date", date), req("part", .oneOf(["rest", "morning", "afternoon", "evening", "night"])),
        req("list", .refined(.arrayOf(.strict(weatherHour), min: 1, max: 24), areHoursInOrder)),
    ]

    static let weather: Rule = .refined(
        .strict([
            req("kind", .literal("weather")), req("place", .plainText(max: 80)), req("imperial", .bool),
            req("at", .count), opt("now", .strict(weatherNow)),
            req("days", .arrayOf(.strict(weatherDay), min: 1, max: 7)), opt("hours", .strict(weatherHours)),
        ]),
        hasDayOfItsHours
    )

    // MARK: Finance

    /// A moment in milliseconds that a JavaScript Date holds.
    private static let time = whole(0...8.64e15)
    /// The same moments in seconds, on both sides of 1970.
    private static let seconds: Rule = .numberIn(-8.64e12...8.64e12)
    private static let symbol: Rule = .matches("[A-Z0-9.^=-]{1,16}")
    private static let currency: Rule = .matches("[A-Za-z]{3,4}")
    private static let zoneName: Rule = .matches("(?=.{1,64}\\z)[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+){0,2}")
    private static let range: Rule = .oneOf(["1d", "5d", "1mo", "6mo", "ytd", "1y", "5y", "max"])

    /// One quote of the assets in `asset`, whose every price (its closes and its bounds included) is a `price`.
    private static func quote(_ asset: Rule, price: Rule) -> Rule {
        let series: [Field] = [
            req("range", range), req("t", .arrayOf(seconds, min: 2, max: 300)),
            req("c", .arrayOf(price, min: 2, max: 300)),
        ]
        return .strict([
            req("symbol", symbol), req("name", words(80)), req("exchange", words(40)), req("asset", asset),
            req("currency", currency), req("decimals", whole(0...6)), req("price", price),
            req("previousClose", price), req("marketTime", time), opt("zone", zoneName),
            req("state", .oneOf(["open", "pre", "post", "closed"])), opt("dayLow", price), opt("dayHigh", price),
            opt("yearLow", price), opt("yearHigh", price), opt("volume", .share),
            req("series", .arrayOf(.refined(.strict(series), hasTimeForEachClose), min: 0, max: 5)),
        ])
    }

    private static let quotes: Rule = .strict([
        req("kind", .literal("quote")), req("at", time), req("range", range),
        req(
            "quotes",
            .arrayOf(
                .anyOf([
                    // Only a future's price may be zero or below, as oil's was in April 2020.
                    quote(.literal("future"), price: .number),
                    quote(.oneOf(["stock", "etf", "fund", "index", "currency", "crypto"]), price: .positive),
                ]),
                min: 1, max: 4
            )
        ),
    ])

    private static let periods: Rule = .arrayOf(
        .strict([req("label", words(40)), req("revenue", .number), req("earnings", .number)]), min: 0, max: 4
    )
    private static let facts: [Field] = [
        opt("marketCap", .number), opt("pe", .number), opt("forwardPe", .number), opt("eps", .number),
        opt("dividendYield", .number), opt("beta", .number), opt("profitMargin", .number),
        opt("revenueGrowth", .number), opt("yearLow", .positive), opt("yearHigh", .positive),
    ]
    private static let company: Rule = .strict([
        req("kind", .literal("company")), req("at", time), req("symbol", symbol), req("name", words(80)),
        req("exchange", words(40)), req("currency", currency), req("price", .positive),
        req("previousClose", .positive), opt("sector", .plainText(max: 80)), opt("industry", .plainText(max: 80)),
        opt("country", .plainText(max: 80)), opt("employees", .count), opt("summary", .plainText(max: 600)),
        opt("website", .refined(.plainText(max: 2048), isWebsite)), req("facts", .strict(facts)),
        opt("nextEarnings", date), opt("financialCurrency", currency), req("years", periods),
        req("quarters", periods),
    ])

    static let finance: Rule = .anyOf([quotes, company])

    // MARK: Display cards

    /// How many a card leaves out. It says so only when there are some.
    private static let more = opt("more", .sequence)

    private static let table: Rule = .refined(
        .strict([
            req("kind", .literal("table")), opt("title", words(80)),
            req("columns", .arrayOf(.strict([req("label", words(40)), opt("numeric", .trueValue)]), min: 1, max: 12)),
            req(
                "rows",
                .arrayOf(
                    .arrayOf(.anyOf([.null, .bool, .number, .plainText(max: 200)]), min: 0, max: 12), min: 0, max: 200
                )
            ),
            more,
        ]),
        isWholeTable
    )

    private static let calc: Rule = .strict([
        req("kind", .literal("calc")),
        req("lines", .arrayOf(.strict([req("expression", words(200)), req("result", words(200))]), min: 1, max: 8)),
        more,
    ])

    private static let page: Rule = .strict([
        req("kind", .literal("page")), req("url", sourceUrl), req("site", words(200)), req("title", words(200)),
        opt("description", words(300)), req("words", .count), req("minutes", .count), opt("published", date),
        opt("cut", .trueValue),
    ])

    private static let listItem: [Field] = [
        req("id", .count), req("text", words(500)), opt("due", words(80)), opt("done", .trueValue),
        opt("created", .count),
    ]
    private static let list: Rule = .strict([
        req("kind", .literal("list")), req("of", .oneOf(["todos", "notes", "memories"])),
        req("items", .arrayOf(.strict(listItem), min: 0, max: 50)), opt("changed", .count), more,
    ])

    /// A matched line; `spans` are its matched stretches as UTF-16 offsets.
    private static let hit: Rule = .refined(
        .strict([
            req("line", .sequence), req("text", .plainText(max: 300)), opt("spans", .array(.tuple([.count, .count]))),
        ]),
        hasSpansInOrder
    )
    private static let matches: Rule = .refined(
        .strict([
            req("kind", .literal("matches")), opt("query", words(200)),
            req(
                "files",
                .arrayOf(
                    .strict([req("path", words(1024)), req("hits", .arrayOf(hit, min: 1, max: 200))]), min: 1, max: 30
                )
            ),
            req("total", .count), more, opt("partial", .trueValue),
        ]),
        addsUpItsHits
    )

    private static let problem: [Field] = [
        req("file", words(1024)), opt("line", .sequence), opt("column", .sequence),
        req("severity", .oneOf(["error", "warning"])), req("message", words(300)), opt("code", words(80)),
    ]
    private static let problems: Rule = .strict([
        req("kind", .literal("problems")), req("items", .arrayOf(.strict(problem), min: 1, max: 50)), more,
    ])

    private static let json: Rule = .strict([
        req("kind", .literal("json")), req("text", .refined(.string, isPlainJSON)),
    ])

    private static let clock: Rule = .strict([
        req("kind", .literal("clock")), req("at", time),
        req(
            "zones",
            .arrayOf(
                .strict([req("label", words(80)), req("timeZone", .refined(words(80), isTimeZone))]), min: 1, max: 3
            )
        ),
    ])

    /// Two ends of a graph's axis, `most` from 0 at the furthest (isSpan in src/interaction/graphmath.ts).
    private static func span(_ most: Double) -> Rule {
        .refined(.tuple([.numberIn(-most...most), .numberIn(-most...most)]), isSpan)
    }
    /// A graph (1.41). Whether a formula can be drawn is the engine's to say: there is no reader of them here.
    private static let graph: Rule = .strict([
        req("kind", .literal("graph")), req("formulas", .arrayOf(words(200), min: 1, max: 4)),
        req("x", span(1e6)), req("y", span(1e100)),
    ])

    static let card: Rule = .anyOf([table, calc, page, list, matches, problems, json, clock, graph])
}

// MARK: - The checks a field list can't say. Each is given a value whose own shape has passed.

extension JSONValue {
    /// The items of a list field, or none.
    fileprivate func list(_ key: String) -> [JSONValue] {
        objectValue?[key]?.arrayValue ?? []
    }
}

/// Whether a YYYY-MM-DD names a day there is: 2026-02-30 does not.
private func isRealDay(_ value: JSONValue) -> Bool {
    let parts = (value.stringValue ?? "").split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3 else { return false }
    return DateComponents(year: parts[0], month: parts[1], day: parts[2])
        .isValidDate(in: Calendar(identifier: .gregorian))
}

/// Whether an address can be a source's link (isSourceUrl in src/interaction/citations.ts): http or https, with no user
/// name or password, since `https://bank.example@evil.example/` reads as one site and goes to another. There it must
/// also be written exactly as the URL parser writes it. Foundation has no such writer, so this refuses what the parser
/// would have rewritten and could mislead (a space, an invisible or non-ASCII character, a host in capitals) and lets
/// the rest through, such as a default port or a `..`.
private func isSourceUrl(_ value: JSONValue) -> Bool {
    let text = value.stringValue ?? ""
    guard text.utf8.allSatisfy({ (0x21...0x7E).contains($0) }), !text.contains(where: { "\"<>".contains($0) }),
        let url = URLComponents(string: text), url.scheme == "http" || url.scheme == "https"
    else { return false }
    return hasPlainHost(url) && url.host == url.host?.lowercased() && url.path.hasPrefix("/")
}

/// Whether an address can be a company's link (isFinanceWebsite): https, with no user name or password.
private func isWebsite(_ value: JSONValue) -> Bool {
    guard let url = URLComponents(string: value.stringValue ?? "") else { return false }
    return url.scheme?.lowercased() == "https" && hasPlainHost(url)
}

/// Whether an address names a host and no user before it.
private func hasPlainHost(_ url: URLComponents) -> Bool {
    !(url.host ?? "").isEmpty && url.user == nil && url.password == nil
}

/// Whether each hour comes after the one before it.
private func areHoursInOrder(_ value: JSONValue) -> Bool {
    let hours = (value.arrayValue ?? []).compactMap { $0.objectValue?.whole("hour") }
    return zip(hours, hours.dropFirst()).allSatisfy { $0 < $1 }
}

/// Whether a forecast with hours has the day they are of.
private func hasDayOfItsHours(_ forecast: JSONValue) -> Bool {
    guard let hours = forecast.objectValue?["hours"]?.objectValue else { return true }
    return forecast.list("days").contains { $0.objectValue?["date"] == hours["date"] }
}

private func hasTimeForEachClose(_ series: JSONValue) -> Bool {
    series.list("t").count == series.list("c").count
}

/// Whether every row is as long as the columns, and the cells' text together fits a frame.
private func isWholeTable(_ table: JSONValue) -> Bool {
    let width = table.list("columns").count
    let rows = table.list("rows").compactMap(\.arrayValue)
    let length = rows.joined().reduce(0) { $0 + ($1.stringValue?.utf16.count ?? 0) }
    return rows.allSatisfy { $0.count == width } && length <= 100_000
}

/// Whether a line's spans are in order, apart and within its text.
private func hasSpansInOrder(_ hit: JSONValue) -> Bool {
    let length = hit.objectValue?.text("text").utf16.count ?? 0
    var from = 0
    for span in hit.list("spans") {
        let ends = (span.arrayValue ?? []).compactMap(\.numberValue).map(clampedInteger)
        guard ends[0] >= from, ends[1] > ends[0], ends[1] <= length else { return false }
        from = ends[1]
    }
    return true
}

/// Whether a search card shows at most 200 lines in all, and its total is those and the ones it leaves out.
private func addsUpItsHits(_ card: JSONValue) -> Bool {
    let hits = card.list("files").reduce(0) { $0 + $1.list("hits").count }
    let fields = card.objectValue ?? [:]
    return hits <= 200 && fields.whole("total") == hits + fields.whole("more")
}

/// Whether text is JSON a tree can be drawn from: at most 65,536 UTF-16 units, 100 levels, and plain lines alone.
private func isPlainJSON(_ value: JSONValue) -> Bool {
    guard let text = value.stringValue, text.utf16.count <= 65_536 else { return false }
    return JSONValue.parse(text).map { isPlainTree($0, levels: 100) } ?? false
}

private func isPlainTree(_ value: JSONValue, levels: Int) -> Bool {
    switch value {
    case .string:
        return satisfies(value, .plainText(max: .max))
    case .array(let items):
        return levels > 0 && items.allSatisfy { isPlainTree($0, levels: levels - 1) }
    case .object(let members):
        return levels > 0
            && members.allSatisfy {
                isPlainTree(.string($0.key), levels: 0) && isPlainTree($0.value, levels: levels - 1)
            }
    case .null, .bool, .number:
        return true
    }
}

/// Whether two ends are in order and far enough apart to draw between.
private func isSpan(_ value: JSONValue) -> Bool {
    let ends = (value.arrayValue ?? []).compactMap(\.numberValue)
    guard ends.count == 2 else { return false }
    return ends[1] - ends[0] >= max(1e-9 * max(abs(ends[0]), abs(ends[1])), 1e-100)
}

/// Whether the clock can be read in this zone. Foundation's list is all but the same as the engine's (Intl's).
private func isTimeZone(_ value: JSONValue) -> Bool {
    TimeZone(identifier: value.stringValue ?? "") != nil
}
