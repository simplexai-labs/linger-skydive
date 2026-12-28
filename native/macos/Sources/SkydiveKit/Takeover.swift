import Foundation

/// All timestamps here come from the same monotonic clock as screen capture.
/// A new physical interaction invalidates both old frames and delayed wakeups.
final class Takeover: @unchecked Sendable {
    private var revision: Int64 = 0
    private var beganAt: Double?
    private var waitingForSpeech = false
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
        waitingForSpeech = false
        lock.unlock()
    }

    // A speech hold can overlap a physical gesture. Keep the physical
    // revision and require a frame taken after both boundaries.
    func pauseForSpeech() {
        lock.lock()
        waitingForSpeech = true
        lock.unlock()
    }

    func resumeAfterSpeech(at time: Double) -> Int64? {
        lock.lock()
        defer { lock.unlock() }
        guard waitingForSpeech else { return nil }
        waitingForSpeech = false
        guard let beganAt else { return nil }
        self.beganAt = max(time, beganAt)
        return revision
    }

    func remaining(for id: Int64, tracker: ChannelQuietTracker, now: Double) -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard !waitingForSpeech, revision == id, let beganAt else { return nil }
        // A held key or button has no release time yet. Recheck without
        // scheduling an invalid deadline or certifying a frame mid-gesture.
        let deadline = tracker.resumeAfter
        guard deadline.isFinite else { return 25 }
        return max(0, max(beganAt, deadline) - now)
    }

    /// True while a physical user takeover is actively waiting for quiet or speech
    /// release, during which background AX tree walks should yield to the user.
    func isInQuietWait(tracker: ChannelQuietTracker, now: Double) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let beganAt else { return false }
        if waitingForSpeech { return true }
        let deadline = tracker.resumeAfter
        guard deadline.isFinite else { return true }
        return max(beganAt, deadline) > now
    }

    func stamp(_ meta: inout [String: JSONValue], tracker: ChannelQuietTracker) {
        lock.lock()
        defer { lock.unlock() }
        guard let beganAt, let captured = meta["capture_monotonic_ms"]?.doubleValue,
              meta["tile_budget_tier"]?.stringValue != "inspect" else { return }
        meta["interruption_revision"] = .int(revision)
        let deadline = tracker.resumeAfter
        meta["resume_ready"] = .bool(!waitingForSpeech && captured.isFinite && deadline.isFinite && captured > max(beganAt, deadline))
    }
}
