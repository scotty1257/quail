import Foundation
import Testing
@testable import QuailKit

struct RepliesTests {
    private let server = try! ServerAddress("https://quail.fly")
    private let secret = String(repeating: "s", count: 43)
    private let didNotFinish = "Sign-in did not finish. Try again."

    @Test func theRedeemRequestCarriesOnlyTheCodeAndVerifier() throws {
        let request = redeemRequest(server: server, code: "the-code", verifier: "the-verifier")
        #expect(request.url?.absoluteString == "https://quail.fly/api/app/redeem")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
        #expect(body == ["code": "the-code", "verifier": "the-verifier"])
        #expect(!request.httpShouldHandleCookies)
        #expect(request.value(forHTTPHeaderField: "Origin") == nil)
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(request.timeoutInterval == 15)
    }

    @Test func aGoodReplyIsASession() {
        let body = Data(#"{"session":"\#(secret)","maxAge":2592000}"#.utf8)
        #expect(readRedeem(status: 200, body: body) == .success(AppSession(session: secret, maxAge: 2_592_000)))
    }

    @Test func theServersRefusalIsShownAsItIs() {
        let sentence = "That sign-in code did not work. Start again from the Quail app."
        let body = Data(#"{"error":"\#(sentence)"}"#.utf8)
        #expect(readRedeem(status: 401, body: body) == .failure(SignInRefusal(message: sentence)))
    }

    @Test(arguments: [
        (200, "<html>"),
        (200, "{}"),
        (200, ""),
        (200, #"{"session":"short","maxAge":1}"#),
        (200, #"{"session":"ssssssssssssssssssssssssssssssssssssssssssss","maxAge":0}"#),
        (200, #"{"error":"not a session"}"#),
        (201, #"{"session":"ssssssssssssssssssssssssssssssssssssssssssss","maxAge":1}"#),
        (401, #"{"error":""}"#),
        (500, ""),
    ])
    func anUnreadableReplyNeverSignsIn(status: Int, body: String) {
        let reply = readRedeem(status: status, body: Data(body.utf8))
        #expect(reply == .failure(SignInRefusal(message: didNotFinish)))
    }

    @Test func theMeRequestSendsTheSessionCookie() {
        let request = meRequest(server: server, session: secret)
        #expect(request.url?.absoluteString == "https://quail.fly/auth/me")
        #expect(request.httpMethod == "GET")
        #expect(request.value(forHTTPHeaderField: "Cookie") == "__Host-quail=\(secret)")
        #expect(!request.httpShouldHandleCookies)
    }

    @Test func aMalformedSessionIsNotSent() {
        let request = meRequest(server: server, session: "\(secret); other=1")
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
    }

    @Test func aClearYesIsSignedIn() {
        let body = Data(#"{"signedIn":true,"device":"iPhone app"}"#.utf8)
        #expect(readMe(status: 200, body: body) == .signedIn)
    }

    @Test func aClearNoIsSignedOut() {
        #expect(readMe(status: 200, body: Data(#"{"signedIn":false}"#.utf8)) == .signedOut)
    }

    @Test(arguments: [
        (200, #"{"signedIn":"true"}"#),
        (200, #"{"signedIn":"false"}"#),
        (200, #"{"signedIn":1}"#),
        (200, #"{"signedIn":0}"#),
        (200, #"{"signedIn":null}"#),
        (200, "{}"),
        (200, "<html>"),
        (200, ""),
        (201, #"{"signedIn":true}"#),
        (302, ""),
        (302, #"{"signedIn":false}"#),
        (401, #"{"signedIn":true}"#),
        (401, #"{"signedIn":false}"#),
        (502, "<html>"),
        (502, #"{"signedIn":false}"#),
    ])
    func anyOtherAnswerIsNotReadable(status: Int, body: String) {
        #expect(readMe(status: status, body: Data(body.utf8)) == .unreadable)
    }
}
