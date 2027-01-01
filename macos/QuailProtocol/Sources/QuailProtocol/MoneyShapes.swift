import Foundation

/// The Money page's shapes (1.36, for the desktop app alone), mirroring moneyMethodSchemas in
/// src/engine/protocol/intents.ts and the lists in src/money/types.ts. Amounts are whole cents, negative for money out
/// and for what is owed.
enum MoneyShapes {
    /// MAX_CENTS, either side of zero.
    static let cents = whole(-1_000_000_000_000...1_000_000_000_000)
    static let centsFromZero = whole(0...1_000_000_000_000)
    static let day: Rule = .refined(.matches("(?:19|[2-9][0-9])[0-9]{2}-(?:0[1-9]|1[0-2])-[0-9]{2}"), isCalendarDay)
    /// From FIRST_BALANCE_DAY on. Days written like this sort as text.
    static let balanceDay: Rule = .refined(day) { ($0.stringValue ?? "") >= "1970-01-01" }
    static let month: Rule = .matches("(?:19|[2-9][0-9])[0-9]{2}-(?:0[1-9]|1[0-2])")

    /// CATEGORIES.
    static let category: Rule = .oneOf([
        "Groceries", "Eating out", "Housing", "Utilities", "Transport", "Health", "Shopping", "Entertainment",
        "Travel", "Subscriptions", "Insurance", "Fees", "Gifts", "Education", "Income", "Other",
    ])
    static let accountKind: Rule = .oneOf(["checking", "savings", "card", "cash", "loan", "property", "investment"])
    /// The zod schema trims the name before it measures it.
    static let accountName: Rule = .refined(.string) { value in
        let name = (value.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return (1...100).contains(name.unicodeScalars.count)
    }

    static let upload = req("upload", .text(min: 1, max: 64))
    /// UPLOAD_LIMITS.partBytes, in UTF-8.
    static let part: Rule = .refined(.string) { ($0.stringValue ?? "").utf8.count <= 262_144 }

    private static let column = whole(0...999)
    private static let mapping: Rule = .strict([
        req("date", column), req("description", .arrayOf(column, min: 1, max: 20)),
        req("dateOrder", .oneOf(["ymd", "dmy", "mdy"])), req("decimal", .oneOf([".", ","])),
        req("amount", .anyOf([
            .strict([req("column", column), req("flip", .bool)]),
            .strict([req("debit", column), req("credit", column)]),
        ])),
    ])
    static let statement = [upload, req("accountId", .sequence), opt("mapping", mapping)]

    private static let fee: Rule = .text(min: 0, max: 20)
    /// What an investment without a ticker follows.
    static let fund: Rule = .strict([
        req("name", .text(min: 0, max: 100)), req("balanceCents", cents), req("on", day), req("fee", fee),
        req("followedFee", fee),
    ])

    /// The ids of DEFAULT_LAYOUT.
    static let widgetIds = [
        "networth", "in", "out", "left", "rate", "cashflow", "pace", "categories", "budgets", "upcoming", "calendar",
        "merchants", "unusual", "accounts", "investments",
    ]
    static let widget: Rule = .strict([
        req("id", .oneOf(widgetIds)),
        req("columns", .refined(whole(1...4)) { $0.numberValue != 3 }),
    ])
}

/// Whether the calendar has the day, once it looks like one.
private func isCalendarDay(_ value: JSONValue) -> Bool {
    let parts = (value.stringValue ?? "").split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3 else { return false }
    let (year, month, day) = (parts[0], parts[1], parts[2])
    let isLeap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
    let days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    return (1...days[month - 1]).contains(day)
}
