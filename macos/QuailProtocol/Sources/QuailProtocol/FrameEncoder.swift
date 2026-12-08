import Foundation

extension JSONValue {
    /// Compact JSON text with sorted keys, one line, no trailing newline. A string's newline comes out as the two
    /// characters `\n`, so the result is always a single protocol line. A non-finite number, which parsing never
    /// produces, becomes `null`: JSON has no NaN or infinity, and a trap here would crash the app on a bad value.
    public func serialized() -> String {
        // Every node of a JSONValue is a JSON type, so JSONSerialization can't throw on it; `null` is the fallback
        // that keeps this function total.
        guard
            let data = try? JSONSerialization.data(
                withJSONObject: foundationObject(),
                options: [.sortedKeys, .fragmentsAllowed, .withoutEscapingSlashes]
            ),
            let text = String(data: data, encoding: .utf8)
        else {
            return "null"
        }
        return text
    }

    /// The Foundation tree JSONSerialization writes. Booleans are wrapped as NSNumber(Bool) so they encode as
    /// true and false, not as 1 and 0.
    fileprivate func foundationObject() -> Any {
        switch self {
        case .null:
            return NSNull()
        case .bool(let flag):
            return NSNumber(value: flag)
        case .number(let number):
            return Self.foundationNumber(number)
        case .string(let text):
            return text
        case .array(let items):
            return items.map { $0.foundationObject() }
        case .object(let members):
            return members.mapValues { $0.foundationObject() }
        }
    }

    /// A whole number inside the safe-integer range is written without a decimal point, so the helper's zod `.int()`
    /// fields accept it. Everything else keeps its Double form, and a non-finite value is written as null.
    private static func foundationNumber(_ number: Double) -> Any {
        guard number.isFinite else { return NSNull() }
        let safeIntegerLimit = 9_007_199_254_740_992.0
        if number.rounded() == number, abs(number) <= safeIntegerLimit {
            return NSNumber(value: Int64(number))
        }
        return NSNumber(value: number)
    }
}

/// Builds the lines the app sends to the helper. Each line is checked with FrameDecoder before it is returned, as the
/// helper's transport checks its own output, so a frame the helper would refuse never leaves the app.
public enum FrameEncoder {
    /// The hello the app sends first. Always valid: its only fields are the protocol version this build speaks, the
    /// client's name and version, and the capabilities it requires.
    public static func hello(clientName: String, clientVersion: String, requires: [String] = []) -> String {
        JSONValue.object([
            "kind": .string("hello"),
            "protocol": .object([
                "major": .number(Double(ProtocolVersion.major)),
                "minor": .number(Double(ProtocolVersion.minor)),
            ]),
            "client": .object(["name": .string(clientName), "version": .string(clientVersion)]),
            "requires": .array(requires.map { .string($0) }),
        ]).serialized()
    }

    /// A request line. A refusal comes back as the decoder's error, so a bad param, a bad method or an oversized
    /// frame is caught at the point the app builds it, not as an `invalid` reply after the user has clicked.
    public static func request(
        requestId: String,
        method: String,
        params: [String: JSONValue]
    ) -> Result<String, DecodeError> {
        let text = JSONValue.object([
            "kind": .string("request"),
            "requestId": .string(requestId),
            "method": .string(method),
            "params": .object(params),
        ]).serialized()
        switch FrameDecoder.decode(text) {
        case .success:
            return .success(text)
        case .failure(let error):
            return .failure(error)
        }
    }
}
