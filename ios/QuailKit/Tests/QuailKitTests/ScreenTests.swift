import Testing
@testable import QuailKit

struct ScreenTests {
    @Test(arguments: [
        (Screen.checking, Finding.signedIn, Screen.page),
        (.checking, .notSignedIn, .signedOut(nil)),
        (.checking, .noAnswer("m"), .unreachable("m")),
        (.page, .notSignedIn, .signedOut(nil)),
        (.page, .pageSaidSignedOut, .signedOut(nil)),
        (.page, .noAnswer("m"), .page),
        (.page, .pageFailedToLoad("m"), .unreachable("m")),
        (.signedOut(nil), .sheetCancelled, .signedOut(nil)),
        (.signedOut("old"), .sheetCancelled, .signedOut(nil)),
        (.signedOut(nil), .signInRefused("m"), .signedOut("m")),
        (.signedOut("m"), .signedIn, .page),
        (.unreachable("m"), .retry, .checking),
        (.badAddress("m"), .retry, .checking),
    ])
    func aFindingMovesTheScreen(current: Screen, finding: Finding, next: Screen) {
        #expect(nextScreen(current, finding) == next)
    }

    @Test(arguments: [
        Finding.signedIn, .notSignedIn, .noAnswer("n"), .pageSaidSignedOut, .sheetCancelled, .signInRefused("n"),
        .pageFailedToLoad("n"),
    ])
    func aBadAddressStaysUntilRetried(finding: Finding) {
        #expect(nextScreen(.badAddress("m"), finding) == .badAddress("m"))
    }

    // Coming back from the sheet checks the sign-in again, which must not wipe the sentence the owner is reading.
    @Test(arguments: [Finding.notSignedIn, .noAnswer("n"), .pageFailedToLoad("n"), .retry])
    func aRefusalStaysOnScreen(finding: Finding) {
        #expect(nextScreen(.signedOut("m"), finding) == .signedOut("m"))
    }

    @Test(arguments: [Finding.sheetCancelled, .signInRefused("n"), .retry])
    func lateSheetNewsLeavesTheOpenPageAlone(finding: Finding) {
        #expect(nextScreen(.page, finding) == .page)
    }
}
