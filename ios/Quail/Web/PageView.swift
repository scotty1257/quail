import QuailKit
import SwiftUI
import WebKit

/// quail web's page, full screen. The page lays itself out around the status bar and the home indicator
/// (`viewport-fit=cover`), so the web view adds no insets of its own.
struct PageView: UIViewRepresentable {
    let model: AppModel
    let server: ServerAddress

    func makeCoordinator() -> PageCoordinator {
        PageCoordinator(model: model, server: server)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // Persistent: it holds the session cookie between launches.
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        // Already the default on iOS. Written down because a new window without a touch must stay impossible.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(context.coordinator, name: PageCoordinator.messageHandler)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        // The page's own drawer and router handle moving around.
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // iOS shades a scroll view's top edge under the status bar; the page draws its own top.
        webView.scrollView.topEdgeEffect.isHidden = true
        // The ground shows until the page paints, so nothing flashes white.
        webView.isOpaque = false
        webView.backgroundColor = UIColor(resource: .ground)
        webView.scrollView.backgroundColor = UIColor(resource: .ground)
        webView.load(URLRequest(url: server.origin))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    /// The page is off the screen, so nothing it still does may reach the app.
    static func dismantleUIView(_ webView: WKWebView, coordinator: PageCoordinator) {
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: PageCoordinator.messageHandler)
        webView.stopLoading()
    }
}
