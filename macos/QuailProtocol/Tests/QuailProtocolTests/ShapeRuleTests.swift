import Testing
@testable import QuailProtocol

/// The strictness rules the shared fixtures don't reach. Each line is one that the zod schemas in
/// src/engine/protocol refuse, or accept, for the reason in the test name.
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

/// A tool_end event whose result carries `field` beside its text.
private func toolEnd(_ field: String) -> String {
    #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"tool_end","id":"e1","name":"t","label":"a","result":{"output":"x",\#(field)},"ms":3}}"#
}

private func controller(_ fields: String) -> String {
    #"{"kind":"event","sessionId":"s1","seq":1,"controller":{\#(fields)}}"#
}

private func request(_ method: String, _ params: String) -> String {
    #"{"kind":"request","requestId":"r1","method":"\#(method)","params":{\#(params)}}"#
}

/// A quote of one `asset` at `price`, with a series of these times.
private func quote(asset: String, price: String, times: String = "1,2") -> String {
    #""finance":{"kind":"quote","at":1,"range":"1d","quotes":[{"symbol":"GC=F","name":"Gold","exchange":"COMEX","asset":"\#(asset)","currency":"USD","decimals":2,"price":\#(price),"previousClose":1,"marketTime":1,"state":"open","series":[{"range":"1d","t":[\#(times)],"c":[1,2]}]}]}"#
}

private func company(_ field: String) -> String {
    #""finance":{"kind":"company","at":1,"symbol":"AAPL","name":"Apple","exchange":"Nasdaq","currency":"USD","price":1,"previousClose":1,\#(field),"facts":{},"years":[],"quarters":[]}"#
}

/// A forecast of one day, with the hours of a part of `hoursDate`.
private func weather(
    date: String = "2026-12-27", sunset: String = "16:04", hoursDate: String = "2026-12-27", hours: String = "18,19"
) -> String {
    let list = hours.split(separator: ",").map { #"{"hour":\#($0),"temp":3,"code":61,"day":false}"# }.joined(separator: ",")
    return #""weather":{"kind":"weather","place":"Oslo","imperial":false,"at":1,"days":[{"date":"\#(date)","code":3,"hi":4,"lo":-1,"sunset":"\#(sunset)"}],"hours":{"date":"\#(hoursDate)","part":"evening","list":[\#(list)]}}"#
}

private func matches(spans: String, total: Int) -> String {
    #""card":{"kind":"matches","files":[{"path":"a.ts","hits":[{"line":1,"text":"foo foo","spans":\#(spans)}]}],"total":\#(total)}"#
}

private let imageId = String(repeating: "0f", count: 32)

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
        matches(spans: "[[0,3],[4,7]]", total: 1),
        #""card":{"kind":"table","columns":[{"label":"a"},{"label":"b","numeric":true}],"rows":[["x",1],["",null]]}"#,
        #""card":{"kind":"json","text":"{\"a\":[1,\"b\"]}"}"#,
        #""card":{"kind":"clock","at":1,"zones":[{"label":"Tokyo","timeZone":"Asia/Tokyo"}]}"#,
        #""card":{"kind":"graph","formulas":["sin(x)","x^2/4"],"x":[-5,5],"y":[-1.4,6.6]}"#,
        #""card":{"kind":"page","url":"https://example.com/?a[]=1","site":"s","title":"t","words":1,"minutes":1,"published":"2024-02-29"}"#,
        quote(asset: "future", price: "-37.6"),
        quote(asset: "stock", price: "37.6"),
        company(#""website":"https://www.apple.com""#),
        weather(),
        #""sources":[{"title":"","url":"https://example.com/"}]"#,
        #""shownImages":[{"path":"/p/a.png","mime":"image/png"}]"#,
    ])
    func aCardZodWouldAcceptDecodes(_ field: String) {
        #expect(decodes(toolEnd(field)))
    }

    @Test(arguments: [
        // Spans that overlap or run past the line, and a total that is not the lines shown.
        matches(spans: "[[0,3],[2,7]]", total: 1),
        matches(spans: "[[4,8]]", total: 1),
        matches(spans: "[]", total: 2),
        // A row shorter than the columns.
        #""card":{"kind":"table","columns":[{"label":"a"},{"label":"b"}],"rows":[["x"]]}"#,
        // Text that is not JSON, JSON holding an escape character, and JSON 101 levels deep.
        #""card":{"kind":"json","text":"{a:1}"}"#,
        #""card":{"kind":"json","text":"[\"\\u001b[31m\"]"}"#,
        #""card":{"kind":"json","text":"\#(String(repeating: "[", count: 101) + String(repeating: "]", count: 101))"}"#,
        #""card":{"kind":"clock","at":1,"zones":[{"label":"Mars","timeZone":"Mars/Olympus"}]}"#,
        // A graph of five curves, with its ends the wrong way round, past the x cap, too narrow, or with no height.
        #""card":{"kind":"graph","formulas":["x","x","x","x","x"],"x":[-5,5],"y":[-1,1]}"#,
        #""card":{"kind":"graph","formulas":["x"],"x":[5,-5],"y":[-1,1]}"#,
        #""card":{"kind":"graph","formulas":["x"],"x":[0,1e7],"y":[-1,1]}"#,
        #""card":{"kind":"graph","formulas":["x"],"x":[100000,100000.000001],"y":[-1,1]}"#,
        #""card":{"kind":"graph","formulas":["x"],"x":[0,1]}"#,
        #""card":{"kind":"page","url":"https://example.com/","site":"s","title":"t","words":1,"minutes":1,"published":"2026-02-29"}"#,
        // Only a future's price may be below zero, and a series has a time for each close.
        quote(asset: "stock", price: "-37.6"),
        quote(asset: "stock", price: "37.6", times: "1,2,3"),
        company(#""website":"http://www.apple.com""#),
        company(#""website":"https://apple.com@evil.example/""#),
        // A day and a time there are not, hours out of order, and hours of a day the forecast doesn't have.
        weather(date: "2026-02-30", hoursDate: "2026-02-30"),
        weather(sunset: "24:00"),
        weather(hours: "19,18"),
        weather(hoursDate: "2026-12-28"),
        #""sources":[{"title":"","url":"https://bank.example@evil.example/"}]"#,
        #""sources":[]"#,
        #""shownImages":[{"path":"/p/a.svg","mime":"image/svg+xml"}]"#,
    ])
    func aCardZodWouldRefuseIsInvalid(_ field: String) {
        #expect(code(toolEnd(field)) == .invalid)
    }

    @Test(arguments: [
        #"{"kind":"live","sessionId":"s1","running":false,"waiting":true,"extensions":{}}"#,
        #"{"kind":"saved","deleted":[]}"#,
        request("image.read", #""sessionId":"s1","path":"/p/a.png""#),
        request("image.read", #""sessionId":"s1","sent":"\#(imageId)""#),
        request("turn.interrupt", #""sessionId":"s1","turnId":null"#),
        request("decision.answer", #""sessionId":"s1","decisionId":"d1","answer":{"picks":{"options":[3,1]}}"#),
        controller(#""kind":"approval.requested","decisionId":"d1","tool":"ask_user","label":"a","risk":"safe","question":{"text":"q","options":["a","b"],"multiple":true},"choices":["picks","feedback","no"]"#),
        // zod counts a string's code points, so 60 emoji are 60 long.
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"notice","text":"x","chip":"\#(String(repeating: "😀", count: 60))"}}"#,
    ])
    func aLaterShapeZodWouldAcceptDecodes(_ line: String) {
        #expect(decodes(line))
    }

    @Test(arguments: [
        #"{"kind":"live","sessionId":"s1","running":false}"#,
        #"{"kind":"live","sessionId":"s1","running":false,"waiting":false,"unseen":false}"#,
        #"{"kind":"saved","deleted":[""]}"#,
        #"{"kind":"saved"}"#,
        request("image.read", #""sessionId":"s1""#),
        request("image.read", #""sessionId":"s1","path":"/p/a.png","sent":"\#(imageId)""#),
        request("image.read", #""sessionId":"s1","path":"a.png""#),
        request("image.read", #""sessionId":"s1","sent":"\#(imageId)\n""#),
        request("decision.answer", #""sessionId":"s1","decisionId":"d1","answer":{"picks":{"options":[1,1]}}"#),
        request("decision.answer", #""sessionId":"s1","decisionId":"d1","answer":{"picks":{"options":[]}}"#),
        controller(#""kind":"approval.requested","decisionId":"d1","tool":"ask_user","label":"a","risk":"safe","question":{"text":"q","options":["a"]},"choices":["pick"]"#),
        controller(#""kind":"turn.ended","turnId":"t1","outcome":"done","queued":false"#),
        #"{"kind":"event","sessionId":"s1","seq":1,"event":{"type":"notice","text":"x","chip":"\#(String(repeating: "😀", count: 61))"}}"#,
    ])
    func aLaterShapeZodWouldRefuseIsInvalid(_ line: String) {
        #expect(code(line) == .invalid)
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
