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

    /// The server a sign-in is running at, or nil when none is.
    private var signingInTo: ServerAddress?
    var isSigningIn: Bool { signingInTo != nil }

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

    /// Signs in through Safari's sheet. Nothing is saved for, or shown from, a server that Settings no longer names
    /// when the answer comes.
    func signIn() async {
        guard signingInTo == nil, let server else { return }
        // A check still waiting asked about the session this sign-in replaces.
        latestCheck += 1
        signingInTo = server
        let finding = await signInFinding(at: server)
        signingInTo = nil

        let isCurrent = isConfigured(server)
        if isCurrent { found(finding) }
        // Checks were held back meanwhile, so without a new session the screen may be out of date.
        if !isCurrent || finding != .signedIn { await checkSession() }
    }

    /// Runs one sign-in up to the saved session. The verifier never leaves this call but in the redeem request.
    private func signInFinding(at server: ServerAddress) async -> Finding {
        let attempt = SignInAttempt()
        let callback: URL?
        do {
            callback = try await SignInSheet.overKeyWindow()?.callback(for: attempt.signInURL(server: server))
        } catch is CancellationError {
            return .sheetCancelled
        } catch {
            callback = nil
        }
        guard let callback, let code = attempt.code(fromCallback: callback) else {
            return .signInRefused(SignInRefusal.unfinished.message)
        }

        // For another address, `signIn` drops whatever is returned: stop before the code is sent or a session saved.
        guard isConfigured(server) else { return .sheetCancelled }
        guard let answer = await redeem(code, verifier: attempt.verifier, at: server) else {
            return .signInRefused("\(server.noAnswerMessage) Try again.")
        }
        guard isConfigured(server) else { return .sheetCancelled }

        switch answer {
        case .success(let session):
            guard await store.save(session, for: server, now: .now) else {
                return .signInRefused("This iPhone would not keep the sign-in. Try again.")
            }
            return .signedIn
        case .failure(let refusal):
            return .signInRefused(refusal.message)
        }
    }

    /// Whether Settings still names `server`, read again because the owner may have been there meanwhile.
    private func isConfigured(_ server: ServerAddress) -> Bool {
        useConfiguredServer()
        return self.server == server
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
    /// off the screen, and drops a check still waiting on the old server.
    private func useConfiguredServer() {
        let typed = UserDefaults.standard.string(forKey: "server_address") ?? ServerAddress.fallback
        do {
            let configured = try ServerAddress(typed)
            guard configured != server else { return }
            latestCheck += 1
            server = configured
            screen = .checking
        } catch {
            latestCheck += 1
            server = nil
            screen = .badAddress((error as? AddressError)?.message ?? error.localizedDescription)
        }
    }

    /// Asks the server whether the stored session is still signed in. Launch, coming to the front and a new address can
    /// each start a check while another waits: only the latest may touch the screen or the stored session.
    private func checkSession() async {
        latestCheck += 1
        let check = latestCheck
        // A sign-in at this server is about to replace the stored session, so nothing else may write it or judge it.
        // Closing the sheet brings the app to the front, which would otherwise start a check at that very moment.
        guard let server, server != signingInTo else { return }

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
    guard let (status, body) = await send(meRequest(server: server, session: session)) else { return nil }
    return readMe(status: status, body: body)
}

/// Trades the sheet's code for a session, or nil when the server could not be reached.
private func redeem(
    _ code: String, verifier: String, at server: ServerAddress
) async -> Result<AppSession, SignInRefusal>? {
    guard let (status, body) = await send(redeemRequest(server: server, code: code, verifier: verifier)) else {
        return nil
    }
    return readRedeem(status: status, body: body)
}

/// The reply to `request`, whatever its status, or nil when none came.
private func send(_ request: URLRequest) async -> (status: Int, body: Data)? {
    guard let (body, response) = try? await requests.data(for: request, delegate: RedirectRefuser()),
        let reply = response as? HTTPURLResponse
    else { return nil }
    return (reply.statusCode, body)
}

/// Keeps nothing between requests: no cache to answer for the server, no cookies beside the one the request carries.
private let requests: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    return URLSession(configuration: configuration)
}()

/// Hands back a redirect as the reply instead of following it, so the session cookie, the code and the verifier go to
/// the server's own origin and nowhere else, and a page elsewhere can't answer for it.
private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
