import QuailKit
import UIKit
import WebKit

/// Answers the web view's questions. It holds no rules: where the page may go and what it may use are QuailKit's
/// `verdict` and `grantsCapture`, because the web view carries the owner's session.
@MainActor
final class PageCoordinator: NSObject {
    /// The name the page looks for to know it runs in the app (web/src/iosapp.ts).
    static let messageHandler = "quailApp"

    private let model: AppModel
    private let server: ServerAddress
    /// Set once the server's error is reported. Cancelling that reply also fails the load, which is not news.
    private var reportedServerError = false

    init(model: AppModel, server: ServerAddress) {
        self.model = model
        self.server = server
    }

    private func loadFailed(_ error: Error, in webView: WKWebView) {
        guard !reportedServerError, !leavesPageAsItWas(error, in: webView) else { return }
        model.found(.pageFailedToLoad(server.noAnswerMessage))
    }

    /// Whether a load ended because it was replaced or refused, not because the server failed. A refused move leaves
    /// the page that was there; when there was none (the first load was sent elsewhere), the screen would stay empty.
    private func leavesPageAsItWas(_ error: Error, in webView: WKWebView) -> Bool {
        let error = error as NSError
        if error.domain == NSURLErrorDomain { return error.code == NSURLErrorCancelled }
        return error.domain == "WebKitErrorDomain" && error.code == frameLoadInterrupted
            && webView.backForwardList.currentItem != nil
    }

    /// Hands the address to iOS without waiting for the other app, which would hold up the page's own answer.
    private func openOutside(_ url: URL) {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }
}

/// WebKit's code for a load its delegate refused part-way, after a redirect. WebKit has no public name for it on iOS.
private let frameLoadInterrupted = 102

extension PageCoordinator: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        let request = NavigationRequest(
            url: navigationAction.request.url,
            // No target frame means a new window, which would be a page of its own.
            isMainFrame: navigationAction.targetFrame?.isMainFrame ?? true,
            fromTap: navigationAction.isFromTap
        )
        switch verdict(for: request, server: server) {
        case .load:
            return .allow
        case .openOutside(let url):
            openOutside(url)
            return .cancel
        case .refuse:
            return .cancel
        }
    }

    /// A proxy's error page is not quail, so it is never shown as if it were. The rest is WebKit's own default.
    func webView(
        _ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse
    ) async -> WKNavigationResponsePolicy {
        if navigationResponse.isForMainFrame,
            let reply = navigationResponse.response as? HTTPURLResponse, reply.statusCode >= 500 {
            reportedServerError = true
            model.found(.pageFailedToLoad(server.strangeAnswerMessage))
            return .cancel
        }
        return navigationResponse.canShowMIMEType ? .allow : .cancel
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
    ) {
        loadFailed(error, in: webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadFailed(error, in: webView)
    }

    /// iOS stops a page's process to free memory, which leaves the web view blank.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}

extension PageCoordinator: WKUIDelegate {
    /// `window.open` and `_blank` links. There is never a second web view: the server's own pages load in this one.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let request = NavigationRequest(
            url: navigationAction.request.url, isMainFrame: true, fromTap: navigationAction.isFromTap)
        switch verdict(for: request, server: server) {
        case .load:
            webView.load(navigationAction.request)
        case .openOutside(let url):
            openOutside(url)
        case .refuse:
            break
        }
        return nil
    }

    func webView(
        _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        guard let kind = CaptureKind(type) else { return .deny }
        let granted = grantsCapture(
            kind, frameURL: frame.securityOrigin.url, isMainFrame: frame.isMainFrame, server: server)
        return granted ? .grant : .deny
    }
}

extension PageCoordinator: WKScriptMessageHandler {
    /// The page's one message: it is signed out. From any other frame or origin it means nothing.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.messageHandler, message.frameInfo.isMainFrame,
            let origin = message.frameInfo.securityOrigin.url, server.isSameOrigin(origin),
            message.body as? [String: String] == ["kind": "signedOut"]
        else { return }
        model.found(.pageSaidSignedOut)
    }
}

extension WKNavigationAction {
    /// Whether a finger on a link started this. `.linkActivated` alone is also true for a click made by script, but
    /// only a real touch carries a button: measured on iOS 27.3, a tap has `.primary`, while `element.click()` and
    /// dispatched mouse and pointer events have none.
    fileprivate var isFromTap: Bool {
        navigationType == .linkActivated && buttonNumber == .primary
    }
}

extension CaptureKind {
    /// Nil for a device WebKit adds later, which is refused.
    fileprivate init?(_ type: WKMediaCaptureType) {
        switch type {
        case .microphone: self = .microphone
        case .camera: self = .camera
        case .cameraAndMicrophone: self = .cameraAndMicrophone
        @unknown default: return nil
        }
    }
}

extension WKSecurityOrigin {
    /// The origin as an address QuailKit can compare. WebKit writes a scheme's default port as 0. Nil for an opaque
    /// origin, such as a sandboxed frame's, which has no host.
    fileprivate var url: URL? {
        guard !host.isEmpty else { return nil }
        var parts = URLComponents()
        parts.scheme = self.protocol
        parts.host = host
        parts.port = port == 0 ? nil : port
        return parts.url
    }
}
