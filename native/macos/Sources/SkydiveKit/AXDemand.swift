import Foundation
import os

/// Keep a frame anchor even when there is no request for a table. An explicit
/// lookup must never drift to another frame while queued on the serial AX lane.
struct AXDemand {
    enum Reason: String, Sendable { case frame, inspect, event, coverage, explicit }
    let negotiated: Bool
    let drive: Bool

    var active: Bool { negotiated && drive }

    func allows(_ reason: Reason, background: Bool) -> Bool {
        !active || background || reason == .explicit
    }

    func accepts(_ current: AXObservationQueue.Request, requested: AXObservationQueue.Request?) -> Bool {
        !active || current.target.background || current == requested
    }
}

/// Process-local counters. No labels, text, identifiers, coordinates or frame data.
/// Count starts before the walk, including failures that never reach the socket.
final class AXActivity: @unchecked Sendable {
    struct Totals: Sendable {
        var requests: [AXDemand.Reason: Int] = [:]
        var starts: [AXDemand.Reason: Int] = [:]
        var coalesced = 0
        var discarded = 0
        var duplicates = 0
        var published = 0
        var elements = 0
        var wallMs = 0.0
        var privacyPasses = 0
        var localChecks = 0
        var localChanges = 0
    }

    private let lock = NSLock()
    private var totals = Totals()
    private static let log = Logger(subsystem: "com.heylinger.skydive", category: "AXActivity")

    var snapshot: Totals { lock.withLock { totals } }
    func record(_ change: (inout Totals) -> Void) { lock.withLock { change(&totals) } }

    func report() {
        let s = snapshot
        let starts = s.starts.values.reduce(0, +)
        let requests = s.requests.values.reduce(0, +)
        Self.log.info("AX requested=\(requests) started=\(starts) frame=\(s.starts[.frame, default: 0]) inspect=\(s.starts[.inspect, default: 0]) event=\(s.starts[.event, default: 0]) coverage=\(s.starts[.coverage, default: 0]) explicit=\(s.starts[.explicit, default: 0]) duplicate=\(s.duplicates) published=\(s.published) discarded=\(s.discarded) coalesced=\(s.coalesced) elements=\(s.elements) ms=\(s.wallMs) privacy=\(s.privacyPasses) local=\(s.localChecks) changed=\(s.localChanges)")
    }
}

/// Only a committed discovery for the current capture filter can authorize
/// pixels. A miss schedules work on the serial AX lane, never in JPEG encoding.
final class AXPrivacyCoverage: @unchecked Sendable {
    struct Ticket: Equatable, Sendable {
        let pid: pid_t
        let generation: UUID
        let revision: UInt64
    }
    struct Snapshot: Sendable {
        // The first discovery in an uninterrupted run of identical masks.
        let proof: Ticket
        let rectangles: [CGRect]
        let checkedAt: TimeInterval
        let lifetime: TimeInterval
    }
    enum Lookup {
        case ready(Snapshot)
        case start(Ticket)
        case pending(Ticket?)
    }

    private let lock = NSLock()
    private var revision: UInt64 = 0
    private var current: Snapshot?
    private var inFlight: Ticket?
    private var permissionDenied = false
    private var retryAfter: TimeInterval = 0
    private var waiters: [(id: UUID, sem: DispatchSemaphore)] = []

    private func signalWaitersLocked() {
        guard !waiters.isEmpty else { return }
        let pending = waiters
        waiters.removeAll()
        for entry in pending { entry.sem.signal() }
    }

    private func clearLocked() {
        revision &+= 1
        current = nil
        inFlight = nil
        retryAfter = 0
        signalWaitersLocked()
    }

    func reset() {
        lock.withLock {
            clearLocked()
            permissionDenied = false
        }
    }

    /// Notify once per permission edge, including recovery.
    func permissionChanged(trusted: Bool) -> Bool {
        lock.withLock {
            let denied = !trusted
            guard permissionDenied != denied else { return false }
            permissionDenied = denied
            clearLocked()
            return true
        }
    }

    func invalidate(pid: pid_t? = nil, valueOnly: Bool = false) {
        lock.withLock {
            if let pid, pid != (current?.proof.pid ?? inFlight?.pid) { return }
            if valueOnly, current?.rectangles.isEmpty == true { return }
            // Retire the fence immediately. Keep the slot until the worker
            // acknowledges cancellation, coalescing bursts during live resize.
            current = nil
            revision &+= 1
        }
    }

    func lookup(pid: pid_t, access: AXWindowAccess, complete: Bool,
                minRemainingLifetime: TimeInterval = 0,
                now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Lookup {
        lock.withLock {
            guard !permissionDenied, access.allowsProcess(pid) else { return .pending(nil) }
            let lifetime = complete ? 2.0 : 0.5
            if let current, current.proof.pid == pid, current.proof.generation == access.generation,
               current.lifetime <= lifetime, now - current.checkedAt < current.lifetime {
                if now - current.checkedAt + max(0, minRemainingLifetime) < current.lifetime {
                    return .ready(current)
                }
                // Only this caller needs more time. Keep concurrent captures
                // and nonblocking stream reads valid during the refresh.
            } else {
                current = nil
            }
            if let inFlight {
                if inFlight.pid != pid || inFlight.generation != access.generation { revision &+= 1 }
                return .pending(inFlight)
            }
            guard now >= retryAfter else { return .pending(nil) }
            revision &+= 1
            let ticket = Ticket(pid: pid, generation: access.generation, revision: revision)
            inFlight = ticket
            return .start(ticket)
        }
    }

    func isCurrent(_ ticket: Ticket) -> Bool {
        lock.withLock { inFlight == ticket && revision == ticket.revision }
    }

    /// Return true only when a new sample should be requested. A permanent
    /// AX failure cannot create a tight retry loop.
    func finish(_ ticket: Ticket, rectangles: [CGRect]?, complete: Bool,
                now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        lock.withLock {
            guard inFlight == ticket else { return false }
            inFlight = nil
            defer { signalWaitersLocked() }
            guard ticket.revision == revision else { return true }
            guard let rectangles else {
                current = nil
                retryAfter = now + 0.25
                return false
            }
            let lifetime = complete ? 2.0 : 0.5
            let proof = current.flatMap { previous in
                previous.lifetime <= lifetime && now - previous.checkedAt < previous.lifetime &&
                    previous.rectangles == rectangles ? previous.proof : nil
            } ?? ticket
            current = Snapshot(proof: proof, rectangles: rectangles, checkedAt: now, lifetime: lifetime)
            return true
        }
    }

    /// Blocks until `ticket` is no longer in flight or `deadline` passes.
    /// Returns `true` immediately when `ticket` already settled before waiting so
    /// fast `axQueue` completions cannot lose a wakeup.
    func waitUntilIdle(for ticket: Ticket, deadline: DispatchTime) -> Bool {
        let entry: (id: UUID, sem: DispatchSemaphore)? = lock.withLock {
            guard inFlight == ticket else { return nil }
            let pair = (UUID(), DispatchSemaphore(value: 0))
            waiters.append(pair)
            return pair
        }
        guard let entry else { return true }
        let waited = entry.sem.wait(timeout: deadline) == .success
        lock.withLock {
            waiters.removeAll { $0.id == entry.id }
        }
        return waited
    }

    func valid(_ snapshot: Snapshot, access: AXWindowAccess,
               now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        lock.withLock {
            current?.proof == snapshot.proof && access.generation == snapshot.proof.generation &&
                now - snapshot.checkedAt < snapshot.lifetime
        }
    }
}
