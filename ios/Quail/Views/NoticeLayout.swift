import SwiftUI

/// The layout the app's own screens share: the quail, a title, an optional sentence, the screen's button and the host.
/// It scrolls only when large text makes it taller than the screen.
struct NoticeLayout<Action: View>: View {
    let title: String
    let message: String?
    let host: String?
    @ViewBuilder let action: Action

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                QuailPicture()
                Text(title)
                    .font(.title.bold())
                    .accessibilityAddTraits(.isHeader)
                if let message {
                    Text(message)
                }
                action
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .foregroundStyle(Color(.onAccent))
                if let host {
                    Text(host)
                        .font(.footnote)
                }
            }
            .multilineTextAlignment(.center)
            .padding(32)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// The pixel quail. The picture is one pixel per sprite pixel, so it is enlarged without smoothing.
struct QuailPicture: View {
    var body: some View {
        Image(.quail)
            .resizable()
            .interpolation(.none)
            .frame(width: 160, height: 128)
            .accessibilityHidden(true)
    }
}
