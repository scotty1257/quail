import Foundation

/// What the web view knows about a navigation before it happens, without any WebKit types.
public struct NavigationRequest: Sendable {
    public var url: URL?
    public var isMainFrame: Bool
    /// The owner tapped a link. A move the page started by itself never leaves the app.
    public var fromTap: Bool

    public init(url: URL?, isMainFrame: Bool, fromTap: Bool) {
        self.url = url
        self.isMainFrame = isMainFrame
        self.fromTap = fromTap
    }
}

/// What to do with a navigation.
public enum NavigationVerdict: Equatable, Sendable {
    case load
    case openOutside(URL)
    case refuse
}

/// The one rule for every navigation, redirect and `window.open`. The web view holds the session cookie, so this is an
/// allow-list: the server's own pages load, a tap may hand a web, phone or mail link to iOS, and all else is refused.
public func verdict(for request: NavigationRequest, server: ServerAddress) -> NavigationVerdict {
    guard let url = request.url, let scheme = url.scheme?.lowercased() else { return .refuse }
    let tappedInPage = request.isMainFrame && request.fromTap
    switch scheme {
    case "http", "https":
        if server.isSameOrigin(url) { return .load }
        return tappedInPage && isReadableWebAddress(url) ? .openOutside(url) : .refuse
    case "about", "blob":
        return !request.isMainFrame && isFrameContent(url, server: server) ? .load : .refuse
    case "tel":
        return tappedInPage && isPlainPhoneNumber(url) ? .openOutside(url) : .refuse
    case "mailto":
        return tappedInPage ? .openOutside(url) : .refuse
    default:
        return .refuse
    }
}

/// A host and a port that can be read: an address that won't parse is not handed to iOS either.
private func isReadableWebAddress(_ url: URL) -> Bool {
    guard url.host()?.isEmpty == false, let parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
        return false
    }
    return effectivePort(parts) != nil
}

/// The addresses a frame of the page fills itself from: an empty or inline document, or a blob the server's page made.
private func isFrameContent(_ url: URL, server: ServerAddress) -> Bool {
    let address = url.absoluteString
    if address == "about:blank" || address == "about:srcdoc" { return true }
    guard url.scheme?.lowercased() == "blob", let inner = URL(string: String(address.dropFirst("blob:".count))) else {
        return false
    }
    return server.isSameOrigin(inner)
}

/// Digits with an optional +, the same rule as Quail.app's `linkAction`: no pause, extension or service code (`*`,
/// `#`), so a page can't dial more than a plain number.
private func isPlainPhoneNumber(_ url: URL) -> Bool {
    url.absoluteString.wholeMatch(of: /tel:\+?[0-9]{3,15}/) != nil
}
