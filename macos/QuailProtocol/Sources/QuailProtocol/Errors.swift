/// Why a line was refused. These are the decoder's own codes: the app shows them to the user, and a `tooLarge` or an
/// `invalid` line is dropped rather than applied.
public enum DecodeErrorCode: String, Sendable {
    case tooLarge
    case invalid
    case incompatible
}

/// A refused line: the code the TypeScript decoder would report and a short English message.
public struct DecodeError: Error, Equatable, Sendable {
    public let code: DecodeErrorCode
    public let message: String

    public init(code: DecodeErrorCode, message: String) {
        self.code = code
        self.message = message
    }
}

/// The codes a failed request or a refused hello can carry. The helper and the app switch on these raw values, so
/// they are part of the wire contract: adding one is a protocol change (see src/engine/protocol/errors.ts).
public enum ProtocolErrorCode: String, CaseIterable, Sendable {
    case busy
    case notFound
    case untrusted
    /// 1.33: an action that takes a passkey check first, in the browser. A helper never sends it.
    case needsPasskey
    case invalid
    case unavailable
    case cancelled
    case stale
    case incompatible
    case tooLarge
}
