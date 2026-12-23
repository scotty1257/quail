import SwiftUI

/// There is no page to show: the server did not answer, or the address in Settings can't be used.
struct UnreachableView: View {
    let title: String
    let message: String
    let host: String?
    /// Nil when trying again can't help until Settings changes.
    let retry: (() async -> Void)?

    var body: some View {
        NoticeLayout(title: title, message: message, host: host) {
            if let retry {
                Button("Try again") {
                    Task { await retry() }
                }
            }
        }
    }
}
