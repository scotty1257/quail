import Foundation
import QuailKit
import WebKit

/// Where the app keeps its session. The web view must send the same one, so there is a single copy, in its cookies.
@MainActor
protocol SessionStoring {
    func session(for server: ServerAddress) async -> String?
    /// Keeps a session just bought at sign-in. False when the store did not take it.
    func save(_ session: AppSession, for server: ServerAddress, now: Date) async -> Bool
    /// Gives a session the server still accepts another `sessionMaxAge`: the server slides its own copy but sends the
    /// cookie only at sign-in. False when the store did not take it.
    func renew(_ session: String, for server: ServerAddress, now: Date) async -> Bool
    /// Forgets `session`, and only that one: a newer session saved meanwhile stays.
    func clear(_ session: String, for server: ServerAddress) async
}

/// The session as the web view's own `__Host-quail` cookie, in the persistent store every web view here shares.
struct WebSessionStore: SessionStoring {
    private let cookies = WKWebsiteDataStore.default().httpCookieStore

    func session(for server: ServerAddress) async -> String? {
        await storedCookies(for: server).first?.value
    }

    func save(_ session: AppSession, for server: ServerAddress, now: Date) async -> Bool {
        await write(session.session, maxAge: session.maxAge, for: server, now: now)
    }

    func renew(_ session: String, for server: ServerAddress, now: Date) async -> Bool {
        await write(session, maxAge: sessionMaxAge, for: server, now: now)
    }

    func clear(_ session: String, for server: ServerAddress) async {
        for cookie in await storedCookies(for: server) where cookie.value == session {
            await cookies.deleteCookie(cookie)
        }
    }

    /// Setting a cookie reports nothing, so it is read back to learn whether the store kept it.
    private func write(_ session: String, maxAge: Int, for server: ServerAddress, now: Date) async -> Bool {
        guard let cookie = sessionCookie(server: server, session: session, maxAge: maxAge, now: now) else {
            return false
        }
        await cookies.setCookie(cookie)
        return await self.session(for: server) == session
    }

    private func storedCookies(for server: ServerAddress) async -> [HTTPCookie] {
        let host = server.origin.host(percentEncoded: true)
        return await cookies.allCookies().filter { $0.name == sessionCookieName && $0.domain == host }
    }
}
