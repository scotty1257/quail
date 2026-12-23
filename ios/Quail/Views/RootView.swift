import QuailKit
import SwiftUI

/// Shows the screen the model is on, and tells the model when the app starts and comes to the front.
struct RootView: View {
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        screen
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.ground), ignoresSafeAreaEdges: .all)
            .task { await model.start() }
            .onChange(of: scenePhase) { _, phase in
                guard phase == .active else { return }
                Task { await model.cameToFront() }
            }
    }

    @ViewBuilder private var screen: some View {
        switch model.screen {
        case .checking:
            QuailPicture()
        case .page:
            if let server = model.server {
                // A web view belongs to one server: another address gets a new one, never the old page.
                PageView(model: model, server: server)
                    .id(server.origin)
                    .ignoresSafeArea()
            }
        case .signedOut(let message):
            SignedOutView(
                message: message, host: model.server?.display, isSigningIn: model.isSigningIn,
                signIn: { await model.signIn() })
        case .unreachable(let message):
            UnreachableView(
                title: "Can't reach quail", message: message, host: model.server?.display,
                retry: { await model.retry() })
        case .badAddress(let message):
            UnreachableView(title: "Check the server address", message: message, host: nil, retry: nil)
        }
    }
}
