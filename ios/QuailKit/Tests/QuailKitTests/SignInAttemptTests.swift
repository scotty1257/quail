import Foundation
import Testing
@testable import QuailKit

struct SignInAttemptTests {
    private let attempt = SignInAttempt(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")

    @Test func theChallengeMatchesTheRFC7636Example() throws {
        #expect(attempt.challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let server = try ServerAddress("https://quail.fly")
        #expect(
            attempt.signInURL(server: server).absoluteString
                == "https://quail.fly/app-signin#E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        )
    }

    @Test func everyAttemptHasItsOwnVerifier() {
        let first = SignInAttempt()
        #expect(first.verifier.count == 43)
        #expect(first.verifier.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        #expect(first.verifier != SignInAttempt().verifier)
    }

    @Test(arguments: [20, 43, 100])
    func theCodeIsReadFromTheCallback(length: Int) {
        let code = String(repeating: "a", count: length)
        #expect(attempt.code(fromCallback: URL(string: "quail-signin://done?code=\(code)")!) == code)
    }

    @Test(arguments: [
        "other://done?code=aaaaaaaaaaaaaaaaaaaa",
        "quail-signin://elsewhere?code=aaaaaaaaaaaaaaaaaaaa",
        "quail-signin://done",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaaa&code=bbbbbbbbbbbbbbbbbbbb",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaaa&next=x",
        "quail-signin://done/more?code=aaaaaaaaaaaaaaaaaaaa",
        "quail-signin://user@done?code=aaaaaaaaaaaaaaaaaaaa",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaa",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaaa%2F",
        "quail-signin://done?code=aaaaaaaaaaaaaaaaaaaa%C3%A9",
    ])
    func anyOtherCallbackHasNoCode(address: String) {
        #expect(attempt.code(fromCallback: URL(string: address)!) == nil)
    }
}
