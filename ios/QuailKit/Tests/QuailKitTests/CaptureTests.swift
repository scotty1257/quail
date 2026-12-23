import Foundation
import Testing
@testable import QuailKit

struct CaptureTests {
    private let server = try! ServerAddress("https://quail.fly")
    private let page = URL(string: "https://quail.fly/c/1")!

    @Test func theServersMainFrameGetsTheMicrophone() {
        #expect(grantsCapture(.microphone, frameURL: page, isMainFrame: true, server: server))
    }

    @Test(arguments: [CaptureKind.camera, .cameraAndMicrophone])
    func theCameraIsNeverGranted(kind: CaptureKind) {
        #expect(!grantsCapture(kind, frameURL: page, isMainFrame: true, server: server))
    }

    @Test func otherFramesAndOriginsGetNothing() {
        #expect(!grantsCapture(.microphone, frameURL: page, isMainFrame: false, server: server))
        let elsewhere = URL(string: "https://example.com")
        #expect(!grantsCapture(.microphone, frameURL: elsewhere, isMainFrame: true, server: server))
        let unreadablePort = URL(string: "https://quail.fly:18446744073709552059/")
        #expect(!grantsCapture(.microphone, frameURL: unreadablePort, isMainFrame: true, server: server))
        #expect(!grantsCapture(.microphone, frameURL: nil, isMainFrame: true, server: server))
    }
}
