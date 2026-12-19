import AppKit
import XCTest
@testable import SkydiveKit

final class VoicePrivacyRecoveryTests: XCTestCase {
    private let surface = TextOnlySurface(pid: 23, bundleID: "com.example.Normal")

    func testAudioDetectionStopsExecutionBeforeMainThreadPrivacyNotification() {
        let coordinator = SkydiveCoordinator(socketPath: "/tmp/offline", authToken: "fixture", shouldExitOnStop: false)
        let revision = coordinator.currentInterruptionRevisionForTesting()
        let generation = coordinator.currentCancelGenerationForTesting()
        let done = expectation(description: "secure input notified once")
        DispatchQueue.main.async {
            coordinator.secureInputDetectedByMicrophone()
            coordinator.secureInputDetectedByMicrophone()
            XCTAssertEqual(coordinator.currentCancelGenerationForTesting(), generation + 1)
            XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), revision)
            DispatchQueue.main.async {
                XCTAssertEqual(coordinator.currentInterruptionRevisionForTesting(), revision + 1)
                done.fulfill()
            }
        }
        wait(for: [done], timeout: 2)
    }

    func testSessionMustBeLoggedInUnlockedAndOnOurConsole() {
        var session: [String: Any] = [
            kCGSessionOnConsoleKey: true, kCGSessionLoginDoneKey: true,
            kCGSessionUserIDKey: NSNumber(value: UInt32(501)),
        ]
        XCTAssertFalse(TextOnlySurface.unlocked(nil, uid: 501))
        XCTAssertFalse(TextOnlySurface.unlocked(session, uid: 502))
        XCTAssertTrue(TextOnlySurface.unlocked(session, uid: 501))
        for key in [kCGSessionOnConsoleKey, kCGSessionLoginDoneKey, kCGSessionUserIDKey] {
            var malformed = session
            malformed.removeValue(forKey: key)
            XCTAssertFalse(TextOnlySurface.unlocked(malformed, uid: 501))
            malformed[key] = false
            XCTAssertFalse(TextOnlySurface.unlocked(malformed, uid: 501))
        }
        for flag: Any in [true, "unknown"] {
            session["CGSSessionScreenIsLocked"] = flag
            XCTAssertFalse(TextOnlySurface.unlocked(session, uid: 501))
        }
        session["CGSSessionScreenIsLocked"] = false
        XCTAssertTrue(TextOnlySurface.unlocked(session, uid: 501))
    }

    func testTextOnlyRequiresExplicitRecordingDenialAndAXGrant() {
        func permits(_ screen: String, _ ax: String) -> Bool {
            let permissions = PermissionsSnapshot(screenRecording: screen, accessibility: ax,
                                                  microphone: "granted", relaunchRequired: false)
            XCTAssertNil(permissions.toJSONObject()["text_only_safe"])
            return TextOnlySurface.eligible(permissions)
        }
        XCTAssertTrue(permits("denied", "granted"))
        XCTAssertFalse(permits("granted", "granted"))
        XCTAssertFalse(permits("not_determined", "granted"))
        XCTAssertFalse(permits("denied", "denied"))
        XCTAssertFalse(permits("denied", "not_determined"))
    }

    func testNeverGrantUnverifiedFocusOrPasswordFields() {
        let policy = PrivacyPolicy(additionalBundleIDs: ["com.example.Blocked"])
        XCTAssertTrue(surface.permitsFocus(owner: 23, role: "AXButton", subrole: nil, policy: policy))
        XCTAssertFalse(surface.permitsFocus(owner: 25, role: "AXButton", subrole: nil, policy: policy))
        for role in [nil, "", "AXUnknown", "AXSecureTextField", "NSSecureTextField"] {
            XCTAssertFalse(surface.permitsFocus(owner: 23, role: role, subrole: nil, policy: policy))
        }
        for subrole in ["AXSecureTextField", "NSSecureTextField"] {
            XCTAssertFalse(surface.permitsFocus(owner: 23, role: "AXTextField", subrole: subrole, policy: policy))
        }
        for bundle in ["", "com.apple.loginwindow", "com.apple.Passwords", "com.apple.systempreferences", "com.example.Blocked"] {
            XCTAssertFalse(TextOnlySurface(pid: 23, bundleID: bundle)
                .permitsFocus(owner: 23, role: "AXButton", subrole: nil, policy: policy))
        }
    }

    func testLockAndInactiveSessionFenceInFlightAXAndPreUnlockImages() {
        var gate = VoicePrivacy()
        gate.suppress(at: 1)
        let stale = gate.revision
        gate.enter(.locked)
        gate.enter(.inactive)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: stale), .unchanged)
        gate.leave(.locked, at: 5)
        XCTAssertTrue(gate.awaitingUnlock)
        gate.observe(["capture_monotonic_ms": .double(6)])
        XCTAssertTrue(gate.blocked)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: gate.revision), .unchanged)
        gate.leave(.inactive, at: 8)
        XCTAssertFalse(gate.awaitingUnlock)
        gate.observe(["capture_monotonic_ms": .double(7)])
        XCTAssertTrue(gate.blocked)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: gate.revision), .grant)
        gate.observe(["capture_monotonic_ms": .double(9)])
        XCTAssertFalse(gate.blocked)
    }

    func testGrantIsOneShotAndCannotUnlockVoiceOrDesktop() {
        var gate = VoicePrivacy()
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: gate.revision), .unchanged)
        gate.suppress(at: 10)
        let first = gate.revision
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: first), .grant)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: first), .unchanged)
        XCTAssertTrue(gate.blocked)
        let other = TextOnlySurface(pid: 24, bundleID: surface.bundleID)
        XCTAssertEqual(gate.reconcileTextOnly(other, revision: first), .revoke)
        XCTAssertNil(gate.textOnlySurface)
        XCTAssertEqual(gate.reconcileTextOnly(other, revision: first), .unchanged)
        XCTAssertEqual(gate.reconcileTextOnly(other, revision: gate.revision), .grant)
        XCTAssertEqual(gate.reconcileTextOnly(nil, revision: gate.revision), .revoke)
        XCTAssertNil(gate.textOnlySurface)
        let prior = gate.revision
        gate.suppress(at: 20)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: prior), .unchanged)
        XCTAssertNil(gate.textOnlySurface)
        XCTAssertEqual(gate.reconcileTextOnly(surface, revision: gate.revision), .grant)
        gate.observe(["capture_monotonic_ms": .double(20)])
        gate.observe(["capture_monotonic_ms": .double(21), "tile_budget_tier": .string("inspect")])
        gate.observe(["capture_monotonic_ms": .double(22), "secure_input": .bool(true)])
        XCTAssertTrue(gate.blocked)
        gate.observe(["capture_monotonic_ms": .double(23), "secure_input": .bool(false)])
        XCTAssertFalse(gate.blocked)
        XCTAssertNil(gate.textOnlySurface)
    }
}
