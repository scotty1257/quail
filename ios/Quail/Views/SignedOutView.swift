import SwiftUI

/// The way in: the passkey works only in Apple's sign-in sheet, which is Safari, so the button names it.
struct SignedOutView: View {
    /// Why the last attempt did not sign in, when it was refused.
    let message: String?
    let host: String?
    /// One sign-in at a time: the button waits while another runs, and the last refusal no longer applies.
    let isSigningIn: Bool
    let signIn: () async -> Void

    var body: some View {
        NoticeLayout(title: "Quail", message: isSigningIn ? nil : message, host: host) {
            Button("Sign in with Safari") {
                Task { await signIn() }
            }
            .disabled(isSigningIn)
        }
    }
}
