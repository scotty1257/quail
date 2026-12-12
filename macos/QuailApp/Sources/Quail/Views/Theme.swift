import QuailProtocol
import SwiftUI

/// The few measurements the views share, so the transcript, the decision card and the composer line up on one
/// column.
enum Theme {
    /// The reading column. Wider lines are hard to follow, and the composer sits on the same column.
    static let readingWidth: CGFloat = 760
    static let columnPadding: CGFloat = 24
    static let cardRadius: CGFloat = 12
    static let composerRadius: CGFloat = 20

    /// A risk's colour, the same in the decision card, its badge and the transcript.
    static func color(for risk: Risk) -> Color {
        switch risk {
        case .safe: .blue
        case .write: .orange
        case .network: .purple
        case .exec: .red
        }
    }
}

/// A small capsule label: a risk, a mode, an answer.
struct Pill: View {
    let text: String
    var systemImage: String?
    var tint: Color = .secondary

    var body: some View {
        HStack(spacing: 4) {
            if let systemImage { Image(systemName: systemImage) }
            Text(text)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(tint.opacity(0.14), in: Capsule())
    }
}

/// When the transcript should follow new output: only while the user is reading the end of it, so scrolling up to
/// reread an earlier answer isn't undone by the next streamed word.
enum ScrollFollow {
    /// Within this many points of the end counts as at the end; streaming text grows by about a line at a time.
    static let slack: CGFloat = 80

    static func isAtEnd(visibleMaxY: CGFloat, contentHeight: CGFloat) -> Bool {
        visibleMaxY >= contentHeight - slack
    }
}
