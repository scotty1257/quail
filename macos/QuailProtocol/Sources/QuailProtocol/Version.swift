/// The protocol version this build speaks. Mirrors src/engine/protocol/version.ts: a hello with another major is
/// refused, and the frame limit is the same number the helper reports in its ready frame.
public enum ProtocolVersion {
    public static let major = 1
    // The Swift client's own hello, not the engine's: it stays at what this client speaks and lags the engine's minor.
    public static let minor = 4
    public static let maxFrameBytes = 1_048_576
    public static let capabilities = ["session", "turn", "decision", "commands", "hub", "viewer3d"]
}
