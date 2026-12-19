import Foundation

/// All timestamps here come from the same monotonic clock as screen capture.
/// A new physical interaction invalidates both old frames and delayed wakeups.
final class Takeover: @unchecked Sendable {
    private var revision: Int64 = 0
    private var beganAt: Double?
    private let lock = NSLock()

    func begin(at time: Double) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        revision += 1
        beganAt = time
        return revision
    }

    func cancel() {
        lock.lock()
        beganAt = nil
        lock.unlock()
    }

    func remaining(for id: Int64, tracker: ChannelQuietTracker, now: Double) -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard revision == id, let beganAt else { return nil }
        // A held key or button has no release time yet. Recheck without
        // scheduling an invalid deadline or certifying a frame mid-gesture.
        let deadline = tracker.resumeAfter
        guard deadline.isFinite else { return 25 }
        return max(0, max(beganAt, deadline) - now)
    }

    func stamp(_ meta: inout [String: JSONValue], tracker: ChannelQuietTracker) {
        lock.lock()
        defer { lock.unlock() }
        guard let beganAt, let captured = meta["capture_monotonic_ms"]?.doubleValue,
              meta["tile_budget_tier"]?.stringValue != "inspect" else { return }
        meta["interruption_revision"] = .int(revision)
        let deadline = tracker.resumeAfter
        meta["resume_ready"] = .bool(captured.isFinite && deadline.isFinite && captured > max(beganAt, deadline))
    }
}
