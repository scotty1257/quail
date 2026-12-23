import Foundation
import Testing
@testable import QuailKit

struct ServerAddressTests {
    @Test func anAddressIsTidiedAndShownByItsHost() throws {
        #expect(try ServerAddress("https://quail.fly").display == "quail.fly")
        #expect(try ServerAddress("  HTTPS://Quail.Fly/ ").origin.absoluteString == "https://quail.fly")
        #expect(try ServerAddress("http://localhost:4318").display == "localhost:4318")
        #expect(try ServerAddress(ServerAddress.fallback).display == "quail.fly")
    }

    @Test func aDefaultPortIsDroppedFromTheOrigin() throws {
        #expect(try ServerAddress("https://quail.fly:443").origin.absoluteString == "https://quail.fly")
        #expect(try ServerAddress("http://localhost:80").origin.absoluteString == "http://localhost")
    }

    @Test(arguments: [
        "", "quail.fly", "http://quail.fly", "http://127.0.0.1:4318", "https://quail.fly/app", "https://user@quail.fly",
        "https://quail.fly?x=1", "ftp://quail.fly", "https://", "https://@quail.fly", "https://quail.fly#x",
        "https://quail fly", "https://quail.fly:0", "https://quail.fly:70000", "http://localhost.evil.example",
        "https://quail.fly:99999999999999999999/", "https://quail.fly:18446744073709552059/",
        "http://localhost:99999999999999999999",
    ])
    func anythingElseIsRefusedNamingTheSetting(text: String) {
        let error = #expect(throws: AddressError.self) { try ServerAddress(text) }
        #expect(error?.message.contains("Settings, Apps, Quail, Server address") == true)
    }

    @Test func theRefusalSaysWhatWasTyped() {
        let error = #expect(throws: AddressError.self) { try ServerAddress("quail.fly") }
        #expect(
            error?.message
                == "Server address must be https://host with no path, or http://localhost:port (it is quail.fly). "
                + "Change it in Settings, Apps, Quail, Server address."
        )
    }

    @Test func sameOriginNeedsTheSchemeHostAndEffectivePort() throws {
        let a = try ServerAddress("https://quail.fly")
        #expect(a.isSameOrigin(URL(string: "https://quail.fly:443/c/1")!))
        #expect(a.isSameOrigin(URL(string: "HTTPS://QUAIL.FLY/c/1")!))
        #expect(!a.isSameOrigin(URL(string: "https://quail.fly.evil.example/")!))
        #expect(!a.isSameOrigin(URL(string: "http://quail.fly/")!))
        #expect(!a.isSameOrigin(URL(string: "https://quail.fly:8443/")!))
        #expect(!a.isSameOrigin(URL(string: "https://user@quail.fly/")!))
        #expect(!a.isSameOrigin(URL(string: "https://quail.fly@evil.example/")!))
        #expect(!a.isSameOrigin(URL(string: "/c/1")!))
    }

    // Foundation reports a port too big for an Int as no port at all, which must not read as the default one.
    @Test(arguments: ["https://quail.fly:99999999999999999999/", "https://quail.fly:18446744073709552059/"])
    func anUnreadablePortIsNotTheDefaultPort(address: String) throws {
        #expect(!(try ServerAddress("https://quail.fly")).isSameOrigin(URL(string: address)!))
    }

    @Test func anEmptyPortIsTheDefaultPort() throws {
        #expect(try ServerAddress("https://quail.fly:").origin.absoluteString == "https://quail.fly")
        #expect(try ServerAddress("https://quail.fly").isSameOrigin(URL(string: "https://quail.fly:/c/1")!))
    }

    @Test func aLocalServerKeepsItsPort() throws {
        let local = try ServerAddress("http://localhost:4318")
        #expect(local.isSameOrigin(URL(string: "http://localhost:4318/c/1")!))
        #expect(!local.isSameOrigin(URL(string: "http://localhost/")!))
    }

    @Test func pathsAndFragmentsAreAddedToTheOrigin() throws {
        let a = try ServerAddress("https://quail.fly")
        #expect(a.url(path: "/auth/me").absoluteString == "https://quail.fly/auth/me")
        #expect(a.url(path: "app-signin", fragment: "abc").absoluteString == "https://quail.fly/app-signin#abc")
    }
}
