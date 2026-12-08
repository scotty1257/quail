import Foundation
import Testing
@testable import QuailProtocol

struct LineReaderTests {
    private let frame = #"{"kind":"log","level":"info","text":"café 🐦"}"#

    @Test func aFrameSplitAtEveryByteOffsetIsOneLine() {
        let bytes = Array("\(frame)\n".utf8)
        for cut in 1..<bytes.count {
            var reader = LineReader()
            var lines = reader.push(Data(bytes[..<cut]))
            lines += reader.push(Data(bytes[cut...]))
            #expect(lines == [.line(frame)], "cut at \(cut)")
        }
    }

    @Test func twoFramesInOneChunkAreTwoLines() {
        var reader = LineReader()
        #expect(reader.push(Data("\(frame)\n\(frame)\n".utf8)) == [.line(frame), .line(frame)])
    }

    @Test func emptyLinesAreSkippedAndACarriageReturnIsStripped() {
        var reader = LineReader()
        #expect(reader.push(Data("\n\(frame)\r\n\n".utf8)) == [.line(frame)])
    }

    @Test func anOversizedLineIsReportedOnceAndTheReaderRecovers() {
        var reader = LineReader()
        let big = Data(repeating: 0x61, count: ProtocolVersion.maxFrameBytes + 10)
        #expect(reader.push(big) == [.tooLarge])
        #expect(reader.push(Data("\nstill junk\n\(frame)\n".utf8)) == [.line("still junk"), .line(frame)])
    }

    @Test func aFinalLineWithoutANewlineIsFlushedOnEnd() {
        var reader = LineReader()
        #expect(reader.push(Data(frame.utf8)).isEmpty)
        #expect(reader.end() == [.line(frame)])
    }
}
