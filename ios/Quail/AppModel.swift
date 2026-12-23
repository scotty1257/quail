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
        if endsPage(finding) { latestCheck += 1 }
        screen = nextScreen(screen, finding)
    }

    /// Whether the page on screen just reported its own end. A check still waiting asked before that, so its
    /// "signed in" must not put the page back. With no page showing, the report is a leftover and cancels nothing.
    private func endsPage(_ finding: Finding) -> Bool {
        guard screen == .page else { return false }
        switch finding {
        case .pageSaidSignedOut, .pageFailedToLoad: return true
        default: return false
        }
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

        let answer = await askServer(about: session, at: server)
        let stored = await store.session(for: server)
        guard check == latestCheck else { return }
        // The owner signed in or out while the server was answering, so the answer is about a session that is gone.
        guard stored == session else { return await checkSession() }

        switch answer {
        case nil:
            found(.noAnswer(server.noAnswerMessage))
        case .unreadable:
            found(.noAnswer(server.strangeAnswerMessage))
        case .signedIn:
            _ = await store.renew(session, for: server, now: .now)
            guard check == latestCheck else { return }
            found(.signedIn)
        case .signedOut:
            await store.clear(session, for: server)
            guard check == latestCheck else { return }
            found(.notSignedIn)
        }
    }
}

extension ServerAddress {
    var noAnswerMessage: String { "\(display) did not answer." }
    /// Something answered in quail's place, such as a proxy while the server restarts.
    var strangeAnswerMessage: String { "\(display) answered, but not as quail does. Try again in a minute." }
}

/// The server's word on `session`, or nil when it could not be reached.
private func askServer(about session: String, at server: ServerAddress) async -> MeAnswer? {
    let request = meRequest(server: server, session: session)
    guard let (body, response) = try? await probe.data(for: request, delegate: RedirectRefuser()),
        let reply = response as? HTTPURLResponse
    else { return nil }
    return readMe(status: reply.statusCode, body: body)
}

/// Keeps nothing between requests: no cache to answer for the server, no cookies beside the one the request carries.
private let probe: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    return URLSession(configuration: configuration)
}()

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
