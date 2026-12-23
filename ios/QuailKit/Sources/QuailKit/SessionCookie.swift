import Foundation

/// The server's cookie. `__Host-` requires Secure, Path=/ and no Domain attribute.
public let sessionCookieName = "__Host-quail"

/// The server's 30 sliding days, written again after each signed-in check.
public let sessionMaxAge = 30 * 24 * 60 * 60

/// The cookie to put in the web view's store, with the attributes the server gives its own. Nil for a value that is
/// not a session.
public func sessionCookie(server: ServerAddress, session: String, maxAge: Int, now: Date) -> HTTPCookie? {
    guard isSecretShaped(session), let host = server.origin.host(percentEncoded: true) else { return nil }
    return HTTPCookie(properties: [
        .name: sessionCookieName,
        .value: session,
        // No leading dot: host-only.
        .domain: host,
        .path: "/",
        .secure: "TRUE",
        // Foundation has no public key for HttpOnly.
        HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict,
        .expires: now.addingTimeInterval(TimeInterval(maxAge)),
    ])
}
