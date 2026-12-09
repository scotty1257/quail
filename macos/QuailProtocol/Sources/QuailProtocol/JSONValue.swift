import Foundation

/// A decoded JSON value. Foundation's JSONSerialization returns NSNumber for both numbers and booleans, so `from(_:)`
/// tells them apart by their Core Foundation type: a `true` must never pass where the protocol wants a count.
public indirect enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    /// Parses one complete JSON text of any top-level kind. Nil when the text isn't JSON, so the caller reports
    /// `invalid` rather than guessing at a value.
    public static func parse(_ text: String) -> JSONValue? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]) else {
            return nil
        }
        return from(object)
    }

    /// Converts a Foundation object tree; nil if it holds anything JSON can't produce.
    static func from(_ value: Any) -> JSONValue? {
        switch value {
        case is NSNull:
            return .null
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
            return .number(number.doubleValue)
        case let string as String:
            return .string(string)
        case let items as [Any]:
            return fromAll(items).map { .array($0) }
        case let members as [String: Any]:
            return fromMembers(members).map { .object($0) }
        default:
            return nil
        }
    }

    private static func fromAll(_ items: [Any]) -> [JSONValue]? {
        var values: [JSONValue] = []
        for item in items {
            guard let value = from(item) else { return nil }
            values.append(value)
        }
        return values
    }

    private static func fromMembers(_ members: [String: Any]) -> [String: JSONValue]? {
        var values: [String: JSONValue] = [:]
        for (key, item) in members {
            guard let value = from(item) else { return nil }
            values[key] = value
        }
        return values
    }

    public var stringValue: String? {
        if case .string(let text) = self { return text }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let flag) = self { return flag }
        return nil
    }

    public var numberValue: Double? {
        if case .number(let number) = self { return number }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let items) = self { return items }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let members) = self { return members }
        return nil
    }
}

extension Dictionary where Key == String, Value == JSONValue {
    /// Field accessors for a decoded object. They return a neutral default for a missing or mistyped field, which is
    /// only ever read after the shape check has passed, so the default is never what the app shows.
    func text(_ key: String) -> String {
        self[key]?.stringValue ?? ""
    }

    func optionalText(_ key: String) -> String? {
        self[key]?.stringValue
    }

    func flag(_ key: String) -> Bool {
        self[key]?.boolValue ?? false
    }

    func whole(_ key: String) -> Int {
        clampedInteger(self[key]?.numberValue ?? 0)
    }

    func object(_ key: String) -> [String: JSONValue] {
        self[key]?.objectValue ?? [:]
    }

    func texts(_ key: String) -> [String] {
        (self[key]?.arrayValue ?? []).compactMap(\.stringValue)
    }
}

/// A whole number as an Int. Values beyond Int's range (which the protocol never sends) are clamped, not trapped.
func clampedInteger(_ number: Double) -> Int {
    if number >= 9.0e18 { return Int.max }
    if number <= -9.0e18 { return Int.min }
    return Int(number)
}
