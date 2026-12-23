import Foundation

/// The one server the app talks to. Everything the app loads or trusts is compared with this origin, so it is parsed
/// strictly: https with no path, or plain http only to `localhost` for the simulator.
public struct ServerAddress: Equatable, Sendable {
    public static let fallback = "https://quail.fly"

    /// scheme://host[:port], lower-cased, with no path and no default port.
    public let origin: URL

    /// The host and any unusual port, for the screens that name the server in use.
    public var display: String {
        let host = origin.host(percentEncoded: true) ?? ""
        return origin.port.map { "\(host):\($0)" } ?? host
    }

    /// Tidies what was typed in Settings (spaces, case, a trailing slash) and refuses anything that is more than an
    /// origin, because a path or a user name there would silently be dropped or sent somewhere unexpected.
    public init(_ text: String) throws {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let origin = Self.origin(of: typed) else {
            throw AddressError(
                message: "Server address must be https://host with no path, or http://localhost:port "
                    + "(it is \(text)). Change it in Settings, Quail, Server address."
            )
        }
        self.origin = origin
    }

    /// `path` on this server. A missing leading slash is added, so a path can never run into the host.
    public func url(path: String, fragment: String? = nil) -> URL {
        var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        parts.path = path.hasPrefix("/") ? path : "/" + path
        parts.fragment = fragment
        return parts.url!
    }

    /// Scheme, host and effective port all equal. An address with a user name in it is never the server's: the server
    /// writes none, and `https://quail.fly@evil.example` is how a look-alike is dressed up.
    public func isSameOrigin(_ url: URL) -> Bool {
        guard let other = URLComponents(url: url, resolvingAgainstBaseURL: true),
            let own = URLComponents(url: origin, resolvingAgainstBaseURL: false),
            other.user == nil, other.password == nil,
            let scheme = other.scheme?.lowercased(), scheme == own.scheme,
            let host = other.percentEncodedHost?.lowercased(), host == own.percentEncodedHost
        else { return false }
        return (other.port ?? Self.defaultPort(scheme)) == (own.port ?? Self.defaultPort(scheme))
    }

    private static func defaultPort(_ scheme: String) -> Int {
        scheme == "http" ? 80 : 443
    }

    /// The origin `typed` names, or nil when it is anything else. The host is held to letters, digits, dots and hyphens
    /// because Foundation percent-encodes stray characters instead of rejecting them.
    private static func origin(of typed: String) -> URL? {
        guard let parts = URLComponents(string: typed),
            let scheme = parts.scheme?.lowercased(), scheme == "https" || scheme == "http",
            let host = parts.percentEncodedHost?.lowercased(), host.wholeMatch(of: /[a-z0-9.\-]+/) != nil,
            scheme == "https" || host == "localhost",
            parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
            parts.path.isEmpty || parts.path == "/"
        else { return nil }
        if let port = parts.port, !(1...65_535).contains(port) { return nil }

        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host
        origin.port = parts.port == defaultPort(scheme) ? nil : parts.port
        return origin.url
    }
}

/// Why a server address was refused, as a sentence the app can show.
public struct AddressError: Error, Equatable {
    public let message: String
}
