import Foundation
import Testing
@testable import QuailKit

struct SessionCookieTests {
    private let server = try! ServerAddress("https://quail.fly")
    private let session = String(repeating: "s", count: 43)
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func theCookieIsTheOneTheServerWouldSet() throws {
        let cookie = try #require(sessionCookie(server: server, session: session, maxAge: sessionMaxAge, now: now))
        #expect(cookie.name == "__Host-quail")
        #expect(cookie.value == session)
        #expect(cookie.domain == "quail.fly")
        #expect(cookie.path == "/")
        #expect(cookie.isSecure)
        #expect(cookie.isHTTPOnly)
        #expect(cookie.sameSitePolicy == .sameSiteStrict)
        #expect(cookie.expiresDate == now.addingTimeInterval(30 * 24 * 60 * 60))
    }

    @Test(arguments: [
        "", "short", "aaaaaaaaaaaaaaaaaaaa;b", "aaaaaaaaaaaaaaaaaaaa\n", String(repeating: "a", count: 101),
    ])
    func aMalformedSessionMakesNoCookie(value: String) {
        #expect(sessionCookie(server: server, session: value, maxAge: 1, now: now) == nil)
    }
}
