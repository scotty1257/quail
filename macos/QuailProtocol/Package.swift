// swift-tools-version: 6.0
import Foundation
import PackageDescription

// On a CommandLineTools-only machine (no Xcode) the compiler does not find the Swift Testing macro plugin on its own,
// so `@Test` fails with "plugin for module 'TestingMacros' not found". Pointing -plugin-path at the toolchain's
// testing plugins fixes it. Only applied when that directory exists, so an Xcode install is left alone.
let cltTestingPlugins = "/Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing"
let testSettings: [SwiftSetting] =
    FileManager.default.fileExists(atPath: cltTestingPlugins)
    ? [.unsafeFlags(["-plugin-path", cltTestingPlugins])]
    : []

let package = Package(
    name: "QuailProtocol",
    platforms: [.macOS(.v14)],
    products: [.library(name: "QuailProtocol", targets: ["QuailProtocol"])],
    targets: [
        .target(name: "QuailProtocol"),
        .testTarget(name: "QuailProtocolTests", dependencies: ["QuailProtocol"], swiftSettings: testSettings),
    ]
)
