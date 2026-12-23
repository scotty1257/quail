import AuthenticationServices
import QuailKit
import UIKit

/// Apple's sign-in sheet, which is Safari: the one place on a free Apple account where the owner's passkey works.
/// One sheet serves one sign-in.
@MainActor
final class SignInSheet: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let window: UIWindow
    /// Kept here because the sheet closes when its session is released.
    private var session: ASWebAuthenticationSession?
    private var waiting: CheckedContinuation<URL, any Error>?

    /// A sheet over the app's window, or nil when there is none to cover.
    static func overKeyWindow() -> SignInSheet? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.compactMap(\.keyWindow).first.map(SignInSheet.init(window:))
    }

    private init(window: UIWindow) {
        self.window = window
    }

    /// Opens `url` and returns the address the page there finished at. Closing the sheet throws a `CancellationError`;
    /// a sheet that can't open throws its own error.
    func callback(for url: URL) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            waiting = continuation
            // Sendable, because Apple doesn't promise that the answer comes on the main thread.
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: SignInAttempt.callbackScheme) {
                @Sendable [self] callback, error in
                Task { await finish(callback, error) }
            }
            session.presentationContextProvider = self
            // The owner is often signed in to quail in Safari already, and then only has to confirm.
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            if !session.start() { finish(nil, nil) }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window
    }

    /// Answers the caller once. A sheet that can't start may report that twice: from `start()` and to its handler.
    private func finish(_ callback: URL?, _ error: (any Error)?) {
        guard let waiting else { return }
        self.waiting = nil
        session = nil
        if let callback {
            waiting.resume(returning: callback)
        } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
            waiting.resume(throwing: CancellationError())
        } else {
            waiting.resume(throwing: error ?? SignInRefusal.unfinished)
        }
    }
}
