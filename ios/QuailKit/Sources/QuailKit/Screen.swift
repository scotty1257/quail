/// What the app is showing. The associated sentences are shown on the screen.
public enum Screen: Equatable, Sendable {
    case checking
    case signedOut(String?)
    case page
    case unreachable(String)
    case badAddress(String)
}

/// Something the app learned that may change the screen.
public enum Finding: Equatable, Sendable {
    case signedIn
    case notSignedIn
    case noAnswer(String)
    case pageSaidSignedOut
    case sheetCancelled
    case signInRefused(String)
    case pageFailedToLoad(String)
    case retry
}

/// The whole screen logic. A finding that says nothing about the current screen leaves it as it is.
public func nextScreen(_ current: Screen, _ finding: Finding) -> Screen {
    // Nothing the server or the sheet says counts while the address they were asked at is unusable.
    if case .badAddress = current { return finding == .retry ? .checking : current }

    switch finding {
    case .signedIn:
        return .page
    case .pageSaidSignedOut:
        return .signedOut(nil)
    case .notSignedIn:
        // The app checks again when the sheet closes; that must not wipe the refusal being read.
        if case .signedOut = current { return current }
        return .signedOut(nil)
    case .noAnswer(let message):
        switch current {
        // A dropped connection is the page's business once it is loaded: it reconnects by itself.
        case .page, .signedOut: return current
        default: return .unreachable(message)
        }
    case .pageFailedToLoad(let message):
        return current == .page ? .unreachable(message) : current
    case .sheetCancelled:
        // Closing the sheet is a choice, not an error, so an earlier refusal goes too.
        if case .signedOut = current { return .signedOut(nil) }
        return current
    case .signInRefused(let message):
        return current == .page ? current : .signedOut(message)
    case .retry:
        if case .unreachable = current { return .checking }
        return current
    }
}
