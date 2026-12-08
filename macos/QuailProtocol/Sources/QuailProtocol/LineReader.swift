import Foundation

/// What the reader yields: a complete line of text, or a line too large to decode, reported once.
public enum LineResult: Equatable, Sendable {
    case line(String)
    case tooLarge
}

/// Turns byte chunks from the helper's stdout into whole lines, mirroring `LineSplitter` in src/desktop/protocol/split.ts.
///
/// Splitting happens on bytes and a line is decoded only once it is complete, so a UTF-8 character cut by a chunk
/// boundary is put back together rather than turned into U+FFFD. A line over `maxFrameBytes` yields one `.tooLarge`
/// as soon as the limit is passed, and the rest of that line is discarded without being buffered, so a runaway writer
/// can't make the app's memory grow without bound.
public struct LineReader: Sendable {
    private static let newline: UInt8 = 0x0A
    private static let carriageReturn: UInt8 = 0x0D

    private var pending: [UInt8] = []
    private var discarding = false

    public init() {}

    /// Feeds the next chunk; returns the lines it completed, in order.
    public mutating func push(_ data: Data) -> [LineResult] {
        var results: [LineResult] = []
        var start = data.startIndex
        while let newline = data[start...].firstIndex(of: Self.newline) {
            append(data[start..<newline], to: &results)
            finishLine(into: &results)
            start = newline + 1
        }
        append(data[start...], to: &results)
        return results
    }

    /// Call once the pipe closes: a last line without a newline still counts.
    public mutating func end() -> [LineResult] {
        var results: [LineResult] = []
        finishLine(into: &results)
        return results
    }

    private mutating func append(_ bytes: Data.SubSequence, to results: inout [LineResult]) {
        if discarding { return }
        if pending.count + bytes.count > ProtocolVersion.maxFrameBytes {
            pending = []
            discarding = true
            results.append(.tooLarge)
            return
        }
        pending.append(contentsOf: bytes)
    }

    private mutating func finishLine(into results: inout [LineResult]) {
        if discarding {
            discarding = false
            return
        }
        guard let line = takeLine() else { return }
        results.append(.line(line))
    }

    /// The buffered bytes as text, minus one trailing carriage return; nil for an empty line, which is skipped.
    private mutating func takeLine() -> String? {
        var bytes = pending
        pending = []
        if bytes.last == Self.carriageReturn { bytes.removeLast() }
        if bytes.isEmpty { return nil }
        return String(decoding: bytes, as: UTF8.self)
    }
}
