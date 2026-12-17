import Foundation
import Testing
@testable import QuailProtocol

/// The shared fixtures live in the repository, not in this package, so the Swift and TypeScript decoders read the
/// same bytes. This file is macos/QuailProtocol/Tests/QuailProtocolTests/FixtureTests.swift; five levels up is the root.
private let fixtureRoot: URL = {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url.appendingPathComponent("test/fixtures/desktop/v1")
}()

private func fixtureFiles(_ subdirectory: String, extensions: [String]) throws -> [URL] {
    let dir = fixtureRoot.appendingPathComponent(subdirectory)
    let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
    return files.filter { extensions.contains($0.pathExtension) }.sorted { $0.lastPathComponent < $1.lastPathComponent }
}

private func text(of url: URL) throws -> String {
    try String(contentsOf: url, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// The code a line fails with, or nil when it decodes.
private func failureCode(_ line: String) -> DecodeErrorCode? {
    if case .failure(let error) = FrameDecoder.decode(line) { return error.code }
    return nil
}

private func decodes(_ line: String) -> Bool {
    if case .success = FrameDecoder.decode(line) { return true }
    return false
}

struct FixtureTests {
    @Test func everyValidFrameFixtureDecodes() throws {
        let files = try fixtureFiles("frames/valid", extensions: ["json"])
        // Not empty, so a wrong path can't pass by testing nothing. No exact count: the TypeScript suite adds fixtures
        // here and npm run check never runs this one, so a count goes stale; every file found is checked below.
        #expect(!files.isEmpty)
        for file in files {
            let line = try text(of: file)
            #expect(decodes(line), "\(file.lastPathComponent) should decode")
        }
    }

    @Test func everyInvalidFrameFixtureFailsWithTheCodeInItsName() throws {
        let files = try fixtureFiles("frames/invalid", extensions: ["json"])
        // Not empty, so a wrong path can't pass by testing nothing. No exact count: the TypeScript suite adds fixtures
        // here and npm run check never runs this one, so a count goes stale; every file found is checked below.
        #expect(!files.isEmpty)
        for file in files {
            let expected = file.lastPathComponent.components(separatedBy: "--")[0]
            let line = try text(of: file)
            #expect(failureCode(line)?.rawValue == expected, "\(file.lastPathComponent)")
        }
    }

    @Test func everyStreamLineDecodesAsAnEventFrame() throws {
        for file in try fixtureFiles("streams", extensions: ["jsonl"]) {
            for line in try text(of: file).components(separatedBy: "\n") where !line.isEmpty {
                let body = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
                var frame = body
                frame["kind"] = "event"
                frame["sessionId"] = "s1"
                let wrapped = try String(decoding: JSONSerialization.data(withJSONObject: frame), as: UTF8.self)
                #expect(decodes(wrapped), "\(file.lastPathComponent): \(wrapped)")
            }
        }
    }

    @Test func aCompactionSaysHowFullTheContextWasAsAShare() {
        func compacted(_ before: String) -> String {
            #"{"kind":"event","sessionId":"s1","seq":3,"event":{"type":"compacted","before":\#(before)}}"#
        }
        for before in ["0", "0.5", "0.867", "1", "1.04"] {
            #expect(decodes(compacted(before)), "\(before) should decode")
        }
        for before in ["-0.1", #""0.867""#, "null"] {
            #expect(failureCode(compacted(before)) == .invalid, "\(before) should be refused")
        }
    }

    @Test func aRequestIsCheckedAgainstTheParamsOfItsMethod() {
        let line = #"{"kind":"request","requestId":"r1","method":"session.close","params":{"sessionId":"s1","text":"hi"}}"#
        #expect(failureCode(line) == .invalid)
    }
}

@Suite struct SizeLimitTests {
    private static let prefix = #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"text","text":""#
    private static let suffix = #""}}"#

    /// A text event whose JSON line is exactly `bytes` UTF-8 bytes long.
    private static func paddedEvent(bytes: Int) -> String {
        let pad = bytes - (prefix + suffix).utf8.count
        return prefix + String(repeating: "a", count: pad) + suffix
    }

    @Test func aFrameOfExactlyTheLimitDecodes() {
        let line = Self.paddedEvent(bytes: ProtocolVersion.maxFrameBytes)
        #expect(line.utf8.count == ProtocolVersion.maxFrameBytes)
        #expect(decodes(line))
    }

    @Test func aFrameOneByteOverTheLimitIsTooLarge() {
        let line = Self.paddedEvent(bytes: ProtocolVersion.maxFrameBytes + 1)
        #expect(line.utf8.count == ProtocolVersion.maxFrameBytes + 1)
        #expect(failureCode(line) == .tooLarge)
    }
}

struct NeverCrashTests {
    @Test(arguments: ["", "{", "null", "[]", "\"x\"", "{\"kind\":\"event\"}"])
    func malformedInputIsAnInvalidFrame(_ input: String) {
        #expect(failureCode(input) == .invalid)
    }
}
