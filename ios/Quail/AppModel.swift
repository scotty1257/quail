import Foundation
import Observation
import QuailKit

/// What the app shows and which server it talks to. It gathers findings (what the server, the page and the sign-in
/// sheet say); `nextScreen` in QuailKit decides what each one means.
@MainActor
@Observable
final class AppModel {
    private(set) var screen: Screen = .checking
    /// The server in Settings, or nil while the address there can't be used.
    private(set) var server: ServerAddress?

    /// Opens the sign-in sheet. Does nothing until sign-in is built.
    @ObservationIgnored var signIn: () async -> Void = {}

    @ObservationIgnored private let store: any SessionStoring
    /// Counts the checks, so that a slow reply can tell it is no longer the latest.
    @ObservationIgnored private var latestCheck = 0

    init(store: any SessionStoring = WebSessionStore()) {
        self.store = store
    }

    func start() async {
        useConfiguredServer()
        await checkSession()
    }

    /// Settings may have changed and the session may have ended while the app was away.
    func cameToFront() async {
        useConfiguredServer()
        await checkSession()
    }

    func retry() async {
        found(.retry)
        await checkSession()
    }

    func found(_ finding: Finding) {
        screen = nextScreen(screen, finding)
    }

    /// Reads the address from Settings. A different one starts over from `.checking`, which takes the old server's page
    /// off the screen.
    private func useConfiguredServer() {
        let typed = UserDefaults.standard.string(forKey: "server_address") ?? ServerAddress.fallback
        do {
            let configured = try ServerAddress(typed)
            guard configured != server else { return }
            server = configured
            screen = .checking
        } catch {
            server = nil
            screen = .badAddress((error as? AddressError)?.message ?? error.localizedDescription)
        }
    }

    /// Asks the server whether the stored session is still signed in. Launch, coming to the front and a new address can
    /// each start a check while another waits: only the latest may touch the screen or the stored session.
    private func checkSession() async {
        latestCheck += 1
        let check = latestCheck
        guard let server else { return }

        let session = await store.session(for: server)
        guard check == latestCheck else { return }
        guard let session else { return found(.notSignedIn) }

        let signedIn = await isSignedIn(session, at: server)
        let stored = await store.session(for: server)
        guard check == latestCheck else { return }
        // The owner signed in or out while the server was answering, so the answer is about a session that is gone.
        guard stored == session else { return await checkSession() }

        switch signedIn {
        case nil:
            found(.noAnswer(server.noAnswerMessage))
        case true?:
            _ = await store.renew(session, for: server, now: .now)
            guard check == latestCheck else { return }
            found(.signedIn)
        case false?:
            await store.clear(for: server)
            guard check == latestCheck else { return }
            found(.notSignedIn)
        }
    }
}

extension ServerAddress {
    var noAnswerMessage: String { "\(display) did not answer." }
}

/// The server's word on `session`, or nil when it could not be reached.
private func isSignedIn(_ session: String, at server: ServerAddress) async -> Bool? {
    let request = meRequest(server: server, session: session)
    guard let (body, response) = try? await probe.data(for: request, delegate: RedirectRefuser()),
        let reply = response as? HTTPURLResponse
    else { return nil }
    return readSignedIn(status: reply.statusCode, body: body)
}

/// Keeps nothing between requests: no cache to answer for the server, no cookies beside the one the request carries.
private let probe = URLSession(configuration: .ephemeral)

/// Hands back a redirect as the reply instead of following it, so the session cookie goes to the server's own origin
/// and nowhere else, and a page elsewhere can't answer for it.
private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
