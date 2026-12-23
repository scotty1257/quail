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
}

/// Long enough for a machine that Fly has to wake, short enough that the owner is not left watching a spinner.
private let requestTimeout: TimeInterval = 15

private let unfinished = SignInRefusal(message: "Sign-in did not finish. Try again.")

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
            return .failure(unfinished)
        }
        return .success(AppSession(session: reply.session, maxAge: reply.maxAge))
    }
    guard let sentence = decode(ErrorReply.self, from: body)?.error, !sentence.isEmpty else {
        return .failure(unfinished)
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

/// Reads the `/auth/me` reply. Anything but a 200 saying `signedIn: true` is signed out.
public func readSignedIn(status: Int, body: Data) -> Bool {
    status == 200 && decode(MeReply.self, from: body)?.signedIn == true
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
