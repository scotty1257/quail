import Foundation

/// Keeps the last `capacity` bytes the helper wrote to stderr, for a diagnostics view. The pipe's readability callback
/// appends from a Foundation thread while the actor reads, so the bytes sit behind a lock.
final class StderrRing: @unchecked Sendable {
    /// A UTF-8 character is at most four bytes, so at most three continuation bytes can start a cut-off character.
    private static let maxLeadingContinuationBytes = 3

    private let capacity: Int
    private let lock = NSLock()
    private var bytes = Data()

    init(capacity: Int) {
        self.capacity = capacity
    }

    func append(_ data: Data) {
        lock.withLock {
            bytes.append(data)
            if bytes.count > capacity {
                bytes = Data(bytes.suffix(capacity))
            }
        }
    }

    /// The retained bytes as text. A cut that lands inside a character would start with continuation bytes, so those
    /// are dropped first and the text begins on a whole character.
    func text() -> String {
        lock.withLock {
            var start = bytes.startIndex
            var skipped = 0
            while skipped < Self.maxLeadingContinuationBytes, start < bytes.endIndex, bytes[start] & 0xC0 == 0x80 {
                start += 1
                skipped += 1
            }
            return String(decoding: bytes[start...], as: UTF8.self)
        }
    }
}
