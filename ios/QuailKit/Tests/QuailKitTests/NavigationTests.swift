import Foundation
import Testing
@testable import QuailKit

struct NavigationTests {
    private let server = try! ServerAddress("https://quail.fly")

    private func decide(_ address: String?, main: Bool, tap: Bool) -> NavigationVerdict {
        let url = address.flatMap { URL(string: $0) }
        return verdict(for: NavigationRequest(url: url, isMainFrame: main, fromTap: tap), server: server)
    }

    @Test(arguments: [true, false])
    func theServersPagesLoadInTheMainFrame(tap: Bool) {
        #expect(decide("https://quail.fly/c/1", main: true, tap: tap) == .load)
    }

    @Test(arguments: [
        "https://quail.fly/mockup-frame.html", "about:blank", "about:srcdoc", "blob:https://quail.fly/uuid",
    ])
    func theServersFramesLoad(address: String) {
        #expect(decide(address, main: false, tap: false) == .load)
    }

    @Test(arguments: [
        "https://example.com/", "http://quail.fly/", "https://quail.fly.evil.example/",
        "https://maps.apple.com/?q=x", "tel:+15035550142", "mailto:a@b.example",
    ])
    func aTappedLinkElsewhereOpensOutside(address: String) {
        #expect(decide(address, main: true, tap: true) == .openOutside(URL(string: address)!))
    }

    @Test(arguments: [
        "https://example.com/", "about:blank", "blob:https://quail.fly/uuid", "file:///etc/passwd",
        "javascript:alert(1)", "data:text/html,x", "quail-signin://done?code=x", "sms:1",
    ])
    func theMainFrameRefusesWithoutATap(address: String) {
        #expect(decide(address, main: true, tap: false) == .refuse)
    }

    @Test(arguments: [
        "about:blank", "blob:https://quail.fly/uuid", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x",
        "tel:*67", "tel:12", "tel:+1503555014299999", "quail-signin://done?code=x", "sms:1", "https:nohost",
    ])
    func theMainFrameRefusesEvenATap(address: String) {
        #expect(decide(address, main: true, tap: true) == .refuse)
    }

    @Test(arguments: ["tel:+15035550142", "mailto:a@b.example"])
    func phoneAndMailNeedATapInTheMainFrame(address: String) {
        #expect(decide(address, main: true, tap: false) == .refuse)
        #expect(decide(address, main: false, tap: true) == .refuse)
    }

    @Test(arguments: [
        "https://example.com/", "blob:https://example.com/uuid", "blob:null/uuid",
        "blob:https://quail.fly.evil.example/uuid", "data:text/html,x", "about:config",
    ])
    func framesFromElsewhereAreRefused(address: String) {
        #expect(decide(address, main: false, tap: false) == .refuse)
        #expect(decide(address, main: false, tap: true) == .refuse)
    }

    @Test(arguments: ["https://quail.fly:99999999999999999999/", "https://quail.fly:18446744073709552059/"])
    func anUnreadablePortIsRefused(address: String) {
        for tap in [true, false] {
            #expect(decide(address, main: true, tap: tap) == .refuse)
            #expect(decide(address, main: false, tap: tap) == .refuse)
        }
    }

    @Test func noAddressIsRefused() {
        #expect(decide(nil, main: true, tap: true) == .refuse)
        #expect(decide(nil, main: false, tap: false) == .refuse)
    }
}
