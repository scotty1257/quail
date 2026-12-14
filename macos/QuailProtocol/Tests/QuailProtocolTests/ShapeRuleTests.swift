import Testing
@testable import QuailProtocol

/// The strictness rules the shared fixtures don't reach. Each line is one that the zod schemas in
/// src/desktop/protocol refuse, or accept, for the reason in the test name.
private func code(_ line: String) -> DecodeErrorCode? {
    if case .failure(let error) = FrameDecoder.decode(line) { return error.code }
    return nil
}

private func decodes(_ line: String) -> Bool {
    if case .success = FrameDecoder.decode(line) { return true }
    return false
}

private func event(seq: String) -> String {
    #"{"kind":"event","sessionId":"s1","seq":\#(seq),"event":{"type":"text","text":"x"}}"#
}

struct ShapeRuleTests {
    @Test(arguments: ["0", "1.5", "true", "\"1\"", "-1", "null"])
    func seqMustBeAWholeNumberOfAtLeastOne(_ seq: String) {
        #expect(code(event(seq: seq)) == .invalid)
    }

    @Test func seqOfOneDecodes() {
        #expect(decodes(event(seq: "1")))
    }

    /// zod's `.int()` accepts only safe integers (up to 2^53 - 1), so a larger whole number is refused there too.
    @Test(arguments: ["9007199254740992", "1e300", "-9007199254740992"])
    func seqBeyondTheSafeIntegerRangeIsInvalid(_ seq: String) {
        #expect(code(event(seq: seq)) == .invalid)
    }

    @Test func theLargestSafeIntegerDecodesAsSeq() {
        #expect(decodes(event(seq: "9007199254740991")))
    }

    @Test(arguments: [
        #"{"kind":"log","level":"info","text":"x","extra":1}"#,
        #"{"kind":"log","level":"info","text":"x","extensions":[]}"#,
        #"{"kind":"log","level":"info","text":"x","extensions":null}"#,
        #"{"kind":"log","level":"loud","text":"x"}"#,
        #"{"kind":"reply","requestId":"r1","ok":true}"#,
        #"{"kind":"reply","requestId":"r1","ok":"yes","result":{}}"#,
        #"{"kind":"reply","requestId":"r1","ok":false,"error":{"code":"bogus","message":"x"}}"#,
        #"{"kind":"reply","requestId":"r1","ok":false,"result":{},"error":{"code":"stale","message":"x"}}"#,
        #"{"kind":"request","requestId":"","method":"command.list","params":{}}"#,
        #"{"kind":"request","requestId":"\#(String(repeating: "r", count: 65))","method":"command.list","params":{}}"#,
        #"{"kind":"request","requestId":"r1","method":"command.list","params":{"x":1}}"#,
        #"{"kind":"request","requestId":"r1","method":"turn.submit","params":{"sessionId":"s1","text":5}}"#,
        #"{"kind":"request","requestId":"r1","method":"session.open","params":{"cwd":"/p","mode":"plan"}}"#,
        #"{"kind":"request","requestId":"r1","method":"decision.answer","params":{"sessionId":"s1","decisionId":"d1","answer":"maybe"}}"#,
        #"{"kind":"request","requestId":"r1","method":"decision.answer","params":{"sessionId":"s1","decisionId":"d1","answer":{"feedback":5}}}"#,
        #"{"kind":"request","requestId":"r1","method":"decision.answer","params":{"sessionId":"s1","decisionId":"d1","answer":{"feedback":"a","edit":{}}}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"bogus"}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"text","text":"x"},"controller":null}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"turn.ended","turnId":"t1","outcome":"weird"}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"assistant","message":{"role":"assistant","content":"x"},"stats":{"promptTokens":1}}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"tool_end","id":"e1","name":"read_file","label":"a","result":{"summary":"x"},"ms":3}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"text","text":"x","turnId":"t1"}}"#,
        // A 3D scene's piece names and colours follow the scene's own patterns: f, e or v and a number from 1, and
        // #rrggbb in lower case; a flag has text.
        ##"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"viewer.scene","scene":{"file":{"path":"/p.stl","size":1,"mtimeMs":1},"camera":{"azimuth":0,"elevation":0,"distance":1,"target":[0,0,0],"projection":"perspective"},"partColor":"#b8bcc2","colors":{"F3":"#e53935"},"selection":[],"flags":[],"nextFlagId":1,"numbers":"none"},"meshId":"m"}}"##,
        ##"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"viewer.scene","scene":{"file":{"path":"/p.stl","size":1,"mtimeMs":1},"camera":{"azimuth":0,"elevation":0,"distance":1,"target":[0,0,0],"projection":"perspective"},"partColor":"#b8bcc2","colors":{"f3":"#E53935"},"selection":[],"flags":[],"nextFlagId":1,"numbers":"none"},"meshId":"m"}}"##,
        ##"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"viewer.scene","scene":{"file":{"path":"/p.stl","size":1,"mtimeMs":1},"camera":{"azimuth":0,"elevation":0,"distance":1,"target":[0,0,0],"projection":"perspective"},"partColor":"#b8bcc2","colors":{},"selection":["f0"],"flags":[],"nextFlagId":1,"numbers":"none"},"meshId":"m"}}"##,
        ##"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"viewer.scene","scene":{"file":{"path":"/p.stl","size":1,"mtimeMs":1},"camera":{"azimuth":0,"elevation":0,"distance":1,"target":[0,0,0],"projection":"perspective"},"partColor":"#b8bcc2","colors":{},"selection":[],"flags":[{"id":1,"target":"f3","text":""}],"nextFlagId":1,"numbers":"none"},"meshId":"m"}}"##,
    ])
    func aShapeZodWouldRefuseIsInvalid(_ line: String) {
        #expect(code(line) == .invalid)
    }

    @Test(arguments: [
        #"{"kind":"log","level":"info","text":"x","extensions":{"anything":[1,2]}}"#,
        #"{"kind":"request","requestId":"\#(String(repeating: "r", count: 64))","method":"command.list","params":{}}"#,
        #"{"kind":"request","requestId":"r1","method":"decision.answer","params":{"sessionId":"s1","decisionId":"d1","answer":{"edit":{"command":"ls"}}}}"#,
        #"{"kind":"request","requestId":"r1","method":"session.open","params":{"cwd":"/p","continue":true,"model":"m"}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"status.changed","mode":"code","auto":false,"planMode":false,"model":"m","think":true}}"#,
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"notice","text":"x","ends":true}}"#,
        ##"{"kind":"event","sessionId":"s1","seq":1,"controller":{"kind":"viewer.scene","scene":{"file":{"path":"/p.stl","size":1,"mtimeMs":1},"camera":{"azimuth":0,"elevation":0,"distance":1,"target":[0,0,0],"projection":"perspective"},"partColor":"#b8bcc2","colors":{"f3":"#e53935","e12":"#000000"},"selection":["v7","f10"],"flags":[{"id":1,"target":"e40","text":"x"}],"nextFlagId":1,"numbers":"none"},"meshId":"m"}}"##,
    ])
    func aShapeZodWouldAcceptDecodes(_ line: String) {
        #expect(decodes(line))
    }

    @Test(arguments: [
        #"{"kind":"hello","protocol":{"major":2,"minor":0},"client":{"name":"a","version":"1"},"requires":[]}"#,
        #"{"kind":"hello","protocol":{"major":1,"minor":0},"client":{"name":"a","version":"1"},"requires":["voice"]}"#,
    ])
    func aHelloWeCannotServeIsIncompatible(_ line: String) {
        #expect(code(line) == .incompatible)
    }

    @Test func aMajorMismatchNamesBothMajors() {
        let line = #"{"kind":"hello","protocol":{"major":2,"minor":0},"client":{"name":"a","version":"1"},"requires":[]}"#
        guard case .failure(let error) = FrameDecoder.decode(line) else {
            Issue.record("a major 2 hello should be refused")
            return
        }
        #expect(error.message.contains("desktop protocol 2"))
        #expect(error.message.contains("speaks 1"))
    }
}
