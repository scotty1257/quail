import Foundation

/// The session a redeemed code bought.
public struct AppSession: Equatable, Sendable {
    public let session: String
    /// Seconds the session lasts from now.
    public let maxAge: Int
}

/// Why sign-in did not happen, as a sentence the signed-out screen can show.
public struct SignInRefusal: Error, Equatable {
    public let message: String

    /// Nothing usable came back, and there is no better sentence for why.
    public static let unfinished = SignInRefusal(message: "Sign-in did not finish. Try again.")
}

/// Long enough for a machine that Fly has to wake, short enough that the owner is not left watching a spinner.
private let requestTimeout: TimeInterval = 15

/// Trades the sheet's code for a session. It carries no cookie and no Origin: the code and verifier are the proof.
public func redeemRequest(server: ServerAddress, code: String, verifier: String) -> URLRequest {
    var request = cookielessRequest(server.url(path: "/api/app/redeem"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONEncoder().encode(["code": code, "verifier": verifier])
    return request
}

/// Reads the redeem reply. Only a 200 holding a well-formed session signs in: a captive portal also answers 200.
public func readRedeem(status: Int, body: Data) -> Result<AppSession, SignInRefusal> {
    if status == 200 {
        guard let reply = decode(RedeemReply.self, from: body), isSecretShaped(reply.session), reply.maxAge > 0 else {
            return .failure(.unfinished)
        }
        return .success(AppSession(session: reply.session, maxAge: reply.maxAge))
    }
    guard let sentence = decode(ErrorReply.self, from: body)?.error, !sentence.isEmpty else {
        return .failure(.unfinished)
    }
    return .failure(SignInRefusal(message: sentence))
}

/// Asks whether `session` is still signed in. A value that is not a session is left out, so it can't add a second
/// cookie or header, and the server answers signed out.
public func meRequest(server: ServerAddress, session: String) -> URLRequest {
    var request = cookielessRequest(server.url(path: "/auth/me"))
    if isSecretShaped(session) {
        request.setValue("\(sessionCookieName)=\(session)", forHTTPHeaderField: "Cookie")
    }
    return request
}

/// What an `/auth/me` reply says about the session.
public enum MeAnswer: Equatable, Sendable {
    case signedIn
    case signedOut
    /// Not quail's answer: a proxy's error, a captive portal, a redirect. It says nothing about the session, so it must
    /// neither open the page nor cost the owner their sign-in.
    case unreadable
}

/// Reads the `/auth/me` reply. The server says yes and no alike with a 200 holding a JSON true or false, so everything
/// else came from something in between.
public func readMe(status: Int, body: Data) -> MeAnswer {
    guard status == 200, let reply = decode(MeReply.self, from: body) else { return .unreadable }
    return reply.signedIn ? .signedIn : .signedOut
}

/// A request that leaves the shared cookie store alone: the app sends and stores the session itself.
private func cookielessRequest(_ url: URL) -> URLRequest {
    var request = URLRequest(url: url, timeoutInterval: requestTimeout)
    request.httpShouldHandleCookies = false
    return request
}

private func decode<Reply: Decodable>(_ type: Reply.Type, from body: Data) -> Reply? {
    try? JSONDecoder().decode(type, from: body)
}

private struct RedeemReply: Decodable {
    let session: String
    let maxAge: Int
}

private struct ErrorReply: Decodable {
    let error: String
}

private struct MeReply: Decodable {
    let signedIn: Bool
}
