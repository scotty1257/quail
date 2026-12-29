import Foundation

/// A small schema language, one for one with the zod schemas in src/engine/protocol. Each object is a list of fields,
/// and a field is a name, the rule its value must meet, and whether it may be absent. Keeping the rules this close to
/// zod is what lets the app refuse exactly what the helper refuses; a change to one side should be made to both.
struct Field: Sendable {
    let name: String
    let rule: Rule
    let optional: Bool
}

func req(_ name: String, _ rule: Rule) -> Field {
    Field(name: name, rule: rule, optional: false)
}

func opt(_ name: String, _ rule: Rule) -> Field {
    Field(name: name, rule: rule, optional: true)
}

/// The value rules. `count` and `sequence` are the protocol's integers: JSON numbers with no fraction, so 1.5 and a
/// boolean are refused just as zod's `z.number().int()` refuses them.
indirect enum Rule: Sendable {
    case string
    case nonEmptyString
    /// A request id: one to 64 code points, the length zod measures.
    case requestId
    case bool
    /// The literal `true`, as zod's `z.literal(true)`.
    case trueValue
    case record
    case count
    case sequence
    case number
    /// A number from zero up, fraction or not, as zod's `z.number().nonnegative()`: a share such as 0.867.
    case share
    case literal(String)
    case oneOf([String])
    case absolutePath
    case array(Rule)
    /// An object with exactly these fields and no others (zod's strictObject).
    case strict([Field])
    /// An object with at least these fields; extra keys are allowed (zod's looseObject).
    case loose([Field])
    case anyOf([Rule])
    /// JSON null, as zod's `.nullable()` allows alongside another rule.
    case null
    case agentEvent
    case controllerEvent
    /// A JSON number within a closed range, as zod's `z.number().min(a).max(b)`.
    case numberIn(ClosedRange<Double>)
    /// An array of `min` to `max` items that each meet the rule (zod's `.min()` and `.max()` on an array).
    case arrayOf(Rule, min: Int, max: Int)
    /// An array of exactly these items in order (zod's tuple).
    case tuple([Rule])
    /// One line of plain text: at most `max` UTF-16 code units (a JavaScript string's `length`, which the schema's
    /// own check and `readMapDisplay` measure; zod's `.max()` would count code points), no control characters, and
    /// none of the marks that turn the reading direction round; at least `min` long.
    case plainText(max: Int, min: Int = 0)
    /// The map a place or route result carries (isMapDisplay).
    case mapDisplay
    /// A string of `min` to `max` code points, the length zod's `.min()` and `.max()` measure on a string.
    case text(min: Int, max: Int)
    /// A number above zero, as zod's `.refine((d) => d > 0)`.
    case positive
    /// A colour as `#rrggbb` in lower case (the scene's `HEX`).
    case hexColor
    /// A piece of a 3D part as the scene names it: `f`, `e` or `v`, then a whole number from 1 (the scene's `PIECE`).
    case pieceName
    /// An object used as a map: every key meets the first rule as a string, every value the second (zod's record).
    case recordOf(key: Rule, value: Rule)
    /// A string the whole of which meets the pattern (zod's `.regex()` with `^` and `$`, which the pattern leaves out).
    case matches(String)
    /// The rule, and then a check that no rule says (zod's `.refine()`). The check is asked only once the rule is met.
    case refined(Rule, @Sendable (JSONValue) -> Bool)
}

/// A whole number within a closed range, as zod's `z.number().int().min(a).max(b)`.
func whole(_ range: ClosedRange<Double>) -> Rule {
    .refined(.numberIn(range)) { wholeNumber($0) != nil }
}

/// Whether `value` meets `rule`. Only the rules the protocol uses are handled; the engine-shaped payloads are checked
/// by the same function, so there is one place that defines what a value may be.
func satisfies(_ value: JSONValue, _ rule: Rule) -> Bool {
    switch rule {
    case .string:
        return value.stringValue != nil
    case .nonEmptyString:
        return !(value.stringValue ?? "").isEmpty
    case .requestId:
        let length = value.stringValue?.unicodeScalars.count ?? 0
        return (1...64).contains(length)
    case .bool:
        return value.boolValue != nil
    case .trueValue:
        return value == .bool(true)
    case .record:
        return value.objectValue != nil
    case .count:
        return (wholeNumber(value) ?? -1) >= 0
    case .sequence:
        return (wholeNumber(value) ?? 0) >= 1
    case .number:
        return value.numberValue != nil
    case .share:
        return (value.numberValue ?? -1) >= 0
    case .literal(let expected):
        return value.stringValue == expected
    case .oneOf(let allowed):
        guard let text = value.stringValue else { return false }
        return allowed.contains(text)
    case .absolutePath:
        return value.stringValue?.hasPrefix("/") ?? false
    case .array(let itemRule):
        return value.arrayValue?.allSatisfy { satisfies($0, itemRule) } ?? false
    case .strict(let fields):
        return value.objectValue.map { matchesObject($0, fields, strict: true) } ?? false
    case .loose(let fields):
        return value.objectValue.map { matchesObject($0, fields, strict: false) } ?? false
    case .anyOf(let rules):
        return rules.contains { satisfies(value, $0) }
    case .null:
        if case .null = value { return true }
        return false
    case .agentEvent:
        return value.objectValue.map(isAgentEvent) ?? false
    case .controllerEvent:
        return value.objectValue.map(isControllerEvent) ?? false
    case .numberIn(let range):
        return value.numberValue.map(range.contains) ?? false
    case .arrayOf(let itemRule, let min, let max):
        guard let items = value.arrayValue, (min...max).contains(items.count) else { return false }
        return items.allSatisfy { satisfies($0, itemRule) }
    case .tuple(let rules):
        guard let items = value.arrayValue, items.count == rules.count else { return false }
        return zip(items, rules).allSatisfy { satisfies($0, $1) }
    case .plainText(let max, let min):
        guard let text = value.stringValue, (min...max).contains(text.utf16.count) else { return false }
        return !text.unicodeScalars.contains(where: isControlScalar)
    case .mapDisplay:
        return value.objectValue.map(isMapDisplay) ?? false
    case .text(let min, let max):
        guard let length = value.stringValue?.unicodeScalars.count else { return false }
        return (min...max).contains(length)
    case .positive:
        return (value.numberValue ?? 0) > 0
    case .hexColor:
        guard let text = value.stringValue, text.utf8.count == 7, text.first == "#" else { return false }
        return text.utf8.dropFirst().allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    case .pieceName:
        guard let text = value.stringValue, let kind = text.first, "fev".contains(kind) else { return false }
        let digits = text.utf8.dropFirst()
        guard let lead = digits.first, (0x31...0x39).contains(lead) else { return false }
        return digits.allSatisfy { (0x30...0x39).contains($0) }
    case .recordOf(let keyRule, let valueRule):
        guard let object = value.objectValue else { return false }
        return object.allSatisfy { satisfies(.string($0.key), keyRule) && satisfies($0.value, valueRule) }
    case .matches(let pattern):
        return value.stringValue?.range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
    case .refined(let rule, let check):
        return satisfies(value, rule) && check(value)
    }
}

/// What a map label may not hold: a C0 or C1 control character, DEL, a Unicode line or paragraph separator, or a
/// mark that turns the reading direction round (the Arabic letter mark, the left-to-right and right-to-left marks,
/// the embeddings and overrides, the isolates), with which a name can display as other than it is written.
private func isControlScalar(_ scalar: Unicode.Scalar) -> Bool {
    let value = scalar.value
    if value <= 0x1F || (0x7F...0x9F).contains(value) || value == 0x2028 || value == 0x2029 { return true }
    return value == 0x061C || value == 0x200E || value == 0x200F || (0x202A...0x202E).contains(value)
        || (0x2066...0x2069).contains(value)
}

/// Whether an object has the listed keys, and no others when `optional` lists every allowed one. Used on its own for
/// the key set and by `matchesObject` for the whole shape.
func requireKeys(_ object: [String: JSONValue], required: [String], optional: [String]) -> Bool {
    let keys = Set(object.keys)
    let requiredSet = Set(required)
    return requiredSet.isSubset(of: keys) && keys.isSubset(of: requiredSet.union(optional))
}

/// Whether `object` meets the fields. Strict objects reject any key not listed; loose ones ignore extra keys.
func matchesObject(_ object: [String: JSONValue], _ fields: [Field], strict: Bool) -> Bool {
    let required = fields.filter { !$0.optional }.map(\.name)
    let optional = fields.filter(\.optional).map(\.name)
    if strict {
        guard requireKeys(object, required: required, optional: optional) else { return false }
    } else {
        guard required.allSatisfy({ object[$0] != nil }) else { return false }
    }
    return fields.allSatisfy { field in object[field.name].map { satisfies($0, field.rule) } ?? true }
}

/// The largest integer a double holds exactly (2^53 - 1). zod's `.int()` refuses anything beyond it.
let maxSafeInteger: Double = 9_007_199_254_740_991

/// The number as a whole number, or nil when it has a fraction or lies outside the safe-integer range. JSON has one
/// number type, so `1.0` is whole as it is in JavaScript, where Number.isSafeInteger accepts it.
func wholeNumber(_ value: JSONValue) -> Double? {
    guard let number = value.numberValue, number.rounded() == number, abs(number) <= maxSafeInteger else { return nil }
    return number
}
