// swift-tools-version: 6.0
import Foundation
import PackageDescription

// The Mac app, built with SwiftPM so it needs no .xcodeproj: `scripts/build-mac-app.mjs` builds the `Quail` executable
// and wraps it in Quail.app. QuailStore folds protocol frames into a transcript (a port of src/interaction/reduce.ts);
// QuailClient runs the helper process and speaks the protocol; Quail is the SwiftUI app.

// On a CommandLineTools-only machine the compiler does not find the Swift Testing macro plugin on its own (see
// macos/QuailProtocol/Package.swift); applied only when that directory exists.
let cltTestingPlugins = "/Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing"
let testSettings: [SwiftSetting] =
    FileManager.default.fileExists(atPath: cltTestingPlugins)
    ? [.unsafeFlags(["-plugin-path", cltTestingPlugins])]
    : []

let package = Package(
    name: "QuailApp",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "Quail", targets: ["Quail"])],
    dependencies: [.package(path: "../QuailProtocol")],
    targets: [
        .target(name: "QuailStore", dependencies: ["QuailProtocol"]),
        .target(name: "QuailClient", dependencies: ["QuailProtocol"]),
        .executableTarget(name: "Quail", dependencies: ["QuailStore", "QuailClient", "QuailProtocol"]),
        .testTarget(name: "QuailStoreTests", dependencies: ["QuailStore", "QuailProtocol"], swiftSettings: testSettings),
        .testTarget(
            name: "QuailClientTests", dependencies: ["QuailClient", "QuailProtocol"], exclude: ["Stubs"],
            swiftSettings: testSettings),
        .testTarget(name: "QuailTests", dependencies: ["Quail", "QuailProtocol"], swiftSettings: testSettings),
    ]
)
