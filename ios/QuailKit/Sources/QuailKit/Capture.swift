import Foundation

/// The devices a page can ask the web view for.
public enum CaptureKind: Sendable {
    case microphone
    case camera
    case cameraAndMicrophone
}

/// Whether a page's request for a device is granted: only the microphone alone, only to the server's own main frame.
/// A frame (the mockup frame runs generated markup) and an unknown address get nothing.
public func grantsCapture(_ kind: CaptureKind, frameURL: URL?, isMainFrame: Bool, server: ServerAddress) -> Bool {
    guard kind == .microphone, isMainFrame, let frameURL else { return false }
    return server.isSameOrigin(frameURL)
}
