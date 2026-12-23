import CryptoKit
import Foundation

/// One trip through the sign-in sheet, proven with PKCE (RFC 7636): the sheet is given the challenge, and only the app,
/// which keeps the verifier in memory, can trade the code that comes back for a session.
public struct SignInAttempt: Sendable {
    /// Given to the sheet only, never registered in Info.plist, so a link elsewhere can't reach the app.
    public static let callbackScheme = "quail-signin"

    public let verifier: String

    /// SHA-256 of the verifier, base64url.
    public var challenge: String {
        base64URL(SHA256.hash(data: Data(verifier.utf8)))
    }

    /// A fresh attempt with 32 random bytes of verifier.
    public init() {
        var random = SystemRandomNumberGenerator()
        self.init(verifier: base64URL((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &random) }))
    }

    public init(verifier: String) {
        self.verifier = verifier
    }

    /// The page the sheet opens. The challenge travels in the fragment, which is never sent to the server or logged.
    public func signInURL(server: ServerAddress) -> URL {
        server.url(path: "/app-signin", fragment: challenge)
    }

    /// The one-time code in `quail-signin://done?code=…`, or nil for any other address: a second parameter or a
    /// malformed code means it is not the server's page answering.
    public func code(fromCallback url: URL) -> String? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
            parts.scheme?.lowercased() == Self.callbackScheme, parts.host == "done", parts.path.isEmpty,
            parts.user == nil, parts.password == nil, parts.port == nil,
            let items = parts.queryItems, items.count == 1, items[0].name == "code",
            let code = items[0].value, isSecretShaped(code)
        else { return nil }
        return code
    }
}

/// The server's `SECRET_SHAPE`: codes, verifiers and sessions are 20 to 100 base64url characters.
func isSecretShaped(_ text: String) -> Bool {
    text.wholeMatch(of: /[A-Za-z0-9_\-]{20,100}/) != nil
}

private func base64URL(_ bytes: some Sequence<UInt8>) -> String {
    Data(bytes).base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}
