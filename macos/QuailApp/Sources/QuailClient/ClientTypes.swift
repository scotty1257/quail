import Foundation
import QuailProtocol

/// How to start the helper: the executable, its arguments and environment, and the folder it runs in.
public struct HelperLaunch: Sendable {
    public var executable: URL
    public var arguments: [String]
    public var environment: [String: String]
    public var currentDirectory: URL?

    public init(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        currentDirectory: URL? = nil
    ) {
        self.executable = executable
        self.arguments = arguments
        self.environment = environment
        self.currentDirectory = currentDirectory
    }
}

/// What the helper said in its ready frame, once the handshake succeeded.
public struct ReadyInfo: Equatable, Sendable {
    public let major: Int
    public let minor: Int
    public let engineVersion: String
    public let capabilities: [String]
    public let maxFrameBytes: Int
}

/// Why the connection failed. Each case is a state the window can show, so a Finder-launched app never waits on a
/// helper that is silent, dead or too old.
public enum ClientError: Error, Equatable, Sendable {
    /// The helper could not be started, for example because its executable is missing.
    case launchFailed(String)
    /// The helper did not send ready before the handshake deadline. The helper has been killed.
    case handshakeTimedOut
    /// The helper refused the app's hello, or its ready frame speaks another protocol major.
    case incompatible(String)
    /// The helper process ended with this exit code.
    case exited(code: Int32)
    /// The helper did not answer a request in time.
    case requestTimedOut
    /// A request could not be built into a frame the helper accepts.
    case encodingFailed(String)
    /// The connection is not running: start() has not succeeded, or the helper has exited.
    case notConnected
}

/// The answer to a request: the reply's result, or the error code and message the helper gave.
public enum ReplyOutcome: Equatable, Sendable {
    case ok([String: JSONValue])
    case error(code: ProtocolErrorCode, message: String)
}

/// An event frame as the app reads it: the session it belongs to, its sequence number, the turn if it has one, and
/// the body (an engine event or a session-level change).
public struct EventFrame: Equatable, Sendable {
    public let sessionId: String
    public let seq: Int
    public let turnId: String?
    public let body: EventBody
}

/// What the connection delivers to its one consumer, in the order the helper sent it.
public enum HelperMessage: Equatable, Sendable {
    case event(EventFrame)
    case log(level: String, text: String)
    /// The helper process ended. Always the last message.
    case exited(code: Int32)
}
