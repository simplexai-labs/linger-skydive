import Accelerate
import AVFoundation
import Foundation
import XCTest
@testable import SkydiveKit

final class C2BAudioGenerationAndAECTests: XCTestCase {
    private func makeChirpPCM16(
        sampleCount: Int,
        startFreq: Double = 220.0,
        endFreq: Double = 1400.0,
        amplitude: Double = 14_000.0,
        phaseOffset: Double = 0.0
    ) -> Data {
        var samples = [Int16](repeating: 0, count: sampleCount)
        let sr = 24_000.0
        var phase = phaseOffset
        for i in 0..<sampleCount {
            let t = Double(i) / Double(max(1, sampleCount))
            let freq = startFreq + (endFreq - startFreq) * t
            let v = sin(phase) * 0.65 + sin(phase * 2.13 + 0.4) * 0.25 + sin(phase * 3.37 + 1.1) * 0.10
            phase += (2.0 * Double.pi * freq) / sr
            let clamped = max(-32767.0, min(32767.0, (v * amplitude).rounded()))
            samples[i] = Int16(clamped)
        }
        return samples.withUnsafeBufferPointer { Data(buffer: $0) }
    }

    private func computeRmsDb(_ pcm16: Data) -> Double {
        let count = pcm16.count / MemoryLayout<Int16>.size
        guard count > 0 else { return -100.0 }
        var sumSq = 0.0
        pcm16.withUnsafeBytes { raw in
            guard let ptr = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            for i in 0..<count {
                let s = Double(ptr[i]) / 32768.0
                sumSq += s * s
            }
        }
        let rms = sqrt(sumSq / Double(count))
        return 20.0 * log10(max(rms, 1e-7))
    }

    func testPlaybackGenerationStateMachineEarlyWakeupReArmSpeakerToSpeakerSwitchAndEngineStop() {
        var machine = PlaybackGenerationStateMachine(tailMs: 450.0)
        XCTAssertEqual(machine.playbackGeneration, 0)
        XCTAssertFalse(machine.shouldGateMicInput(route: .speaker, nowMs: 1_000.0))

        // 1. Schedule two PCM buffers under generation 1 on speaker, then switch Built-in Speaker -> USB Speaker (`engineStopped: false`)!
        let first = machine.schedulePCMBuffer(route: .speaker, aecFullDuplex: false)
        XCTAssertEqual(first.generation, 1)
        XCTAssertTrue(first.wasFirstBuffer)
        let second = machine.schedulePCMBuffer(route: .speaker, aecFullDuplex: false)
        XCTAssertEqual(second.generation, 1)
        XCTAssertFalse(second.wasFirstBuffer)

        // Speaker A -> Speaker B metadata refresh MUST NOT strand in-flight generation 1 buffers [C2B P1-4]!
        let speakerRefreshGen = machine.handleRouteOrEngineChange(
            newRoute: .speaker,
            aecFullDuplex: false,
            engineStopped: false
        )
        XCTAssertEqual(speakerRefreshGen, 1)

        // Complete first buffer -> still playing
        let c1 = machine.completePCMBuffer(
            generation: 1,
            sampleCount: 960,
            route: .speaker,
            aecFullDuplex: false,
            nowMs: 1_040.0
        )
        XCTAssertTrue(c1.accepted)
        XCTAssertFalse(c1.finishedPlayout)
        XCTAssertEqual(c1.totalPlayedMs, 40.0, accuracy: 0.01)

        // Complete second buffer at t=1080ms -> enters 450ms acousticTail [1080..1530)
        let c2 = machine.completePCMBuffer(
            generation: 1,
            sampleCount: 960,
            route: .speaker,
            aecFullDuplex: false,
            nowMs: 1_080.0
        )
        XCTAssertTrue(c2.accepted)
        XCTAssertTrue(c2.finishedPlayout)
        XCTAssertEqual(c2.tailDelayMs, 450.0, accuracy: 0.01)
        XCTAssertEqual(c2.totalPlayedMs, 80.0, accuracy: 0.01)

        // Another Speaker -> Speaker refresh during acousticTail preserves generation 1 tail timer!
        XCTAssertEqual(
            machine.handleRouteOrEngineChange(newRoute: .speaker, aecFullDuplex: false, engineStopped: false),
            1
        )

        // 2. Early timer wakeup at 449.2ms (`nowMs = 1529.2 < 1530.0`) MUST return `.remaining`
        let earlyPoll = machine.pollOrCompleteAcousticTail(expectedGeneration: 1, nowMs: 1_529.2)
        if case .remaining(let remMs) = earlyPoll {
            XCTAssertEqual(remMs, 0.8, accuracy: 0.05)
        } else {
            XCTFail("Expected .remaining on sub-millisecond early wakeup, got \(earlyPoll)")
        }
        XCTAssertTrue(machine.shouldGateMicInput(route: .speaker, nowMs: 1_529.2))

        // Follow-up poll at 1530.0ms releases cleanly
        let finalPoll = machine.pollOrCompleteAcousticTail(expectedGeneration: 1, nowMs: 1_530.0)
        XCTAssertEqual(finalPoll, .released(generation: 1))
        XCTAssertFalse(machine.shouldGateMicInput(route: .speaker, nowMs: 1_530.0))

        // 3. Stale AVSpeechSynthesizer `didCancel` from utterance gen=2 MUST NOT stomp active gen=3!
        let gen2 = machine.beginSynthUtterance(route: .speaker, aecFullDuplex: false)
        XCTAssertEqual(gen2, 2)
        let gen3 = machine.beginSynthUtterance(route: .speaker, aecFullDuplex: false)
        XCTAssertEqual(gen3, 3)
        let staleEnd = machine.completeSynthUtterance(
            generation: gen2,
            route: .speaker,
            aecFullDuplex: false,
            nowMs: 2_000.0
        )
        XCTAssertFalse(staleEnd.accepted)
        XCTAssertTrue(machine.isSpeaking)

        // Halting engine (`engineStopped: true`) flushes synthSpeaking & pending buffers immediately to `.idle`!
        let haltedGen = machine.handleRouteOrEngineChange(
            newRoute: .speaker,
            aecFullDuplex: false,
            engineStopped: true
        )
        XCTAssertEqual(haltedGen, 4)
        XCTAssertFalse(machine.isSpeaking)
        XCTAssertEqual(machine.phase, .idle)

        // Switching route to headphones during acousticTail immediately clears holdoff
        let gen5 = machine.beginSynthUtterance(route: .speaker, aecFullDuplex: false)
        _ = machine.completeSynthUtterance(generation: gen5, route: .speaker, aecFullDuplex: false, nowMs: 2_100.0)
        XCTAssertTrue(machine.shouldGateMicInput(route: .speaker, nowMs: 2_200.0))
        let gen6 = machine.handleRouteOrEngineChange(
            newRoute: .headphones,
            aecFullDuplex: true,
            engineStopped: false
        )
        XCTAssertEqual(gen6, 6)
        XCTAssertFalse(machine.shouldGateMicInput(route: .headphones, nowMs: 2_200.0))
        XCTAssertEqual(machine.phase, .idle)
    }

    func testSpeechManagerRapidStartStopHotSwapMicStopSerializationAndZeroStuckMic() {
        final class ClockAndRouteBox: @unchecked Sendable {
            let lock = NSLock()
            var nowMs: Double = 10_000.0
            var route: AudioOutputRoute = .speaker
            var gateTransitions: [(Bool, UInt64)] = []
            var routeEvents: [(Bool, AudioOutputRoute, Int, UInt64, Bool)] = []
        }
        let box = ClockAndRouteBox()

        let manager = SpeechManager(
            tailMs: 45.0,
            outputRouteProvider: {
                box.lock.lock()
                defer { box.lock.unlock() }
                return box.route
            },
            deviceProfileProvider: { "out:101-in:202" },
            estimatedHardwareDelayMs: 30.0,
            monotonicClock: {
                box.lock.lock()
                defer { box.lock.unlock() }
                return box.nowMs
            }
        )
        manager.onEchoGateStateChanged = { gated, gen in
            box.lock.lock()
            box.gateTransitions.append((gated, gen))
            box.lock.unlock()
        }
        manager.onPlaybackRouteStateChangedWithGen = { playing, route, tailMs, gen, fullDuplex in
            box.lock.lock()
            box.routeEvents.append((playing, route, tailMs, gen, fullDuplex))
            box.lock.unlock()
        }

        let frame = makeChirpPCM16(sampleCount: 960)

        for cycle in 0..<20 {
            manager.enqueuePCM16Audio(frame, scheduleOnAudioHardware: false)
            XCTAssertTrue(manager.isSpeaking)
            if cycle % 4 == 0 {
                manager.clearAudio()
                XCTAssertFalse(manager.isSpeaking)
                XCTAssertFalse(manager.isEchoGated())
            } else if cycle % 4 == 1 {
                // Speaker -> Speaker non-stopping notification MUST NOT strand playback!
                manager.simulateEngineConfigurationChangeForTesting(engineStopped: false)
                let gen = manager.currentPlaybackGeneration
                manager.completeScheduledPCMBufferForTesting(generation: gen, sampleCount: 960)
                XCTAssertFalse(manager.isSpeaking)
            } else if cycle % 4 == 2 {
                box.lock.lock()
                box.route = (box.route == .speaker) ? .headphones : .speaker
                box.lock.unlock()
                manager.simulateEngineConfigurationChangeForTesting(engineStopped: true)
                XCTAssertFalse(manager.isSpeaking)
            } else {
                let gen = manager.currentPlaybackGeneration
                manager.completeScheduledPCMBufferForTesting(generation: gen, sampleCount: 960)
            }
        }

        box.lock.lock()
        box.route = .speaker
        box.nowMs = 20_000.0
        box.lock.unlock()
        manager.clearAudio()

        manager.enqueuePCM16Audio(frame, scheduleOnAudioHardware: false)
        let activeGen = manager.currentPlaybackGeneration
        XCTAssertTrue(manager.isEchoGated(route: .speaker, nowMs: 20_000.0))

        box.lock.lock()
        box.nowMs = 20_040.0
        box.lock.unlock()
        manager.completeScheduledPCMBufferForTesting(generation: activeGen, sampleCount: 960)

        box.lock.lock()
        box.nowMs = 20_070.0
        box.lock.unlock()
        Thread.sleep(forTimeInterval: 0.060)
        XCTAssertTrue(manager.isEchoGated(route: .speaker, nowMs: 20_070.0))

        box.lock.lock()
        box.nowMs = 20_090.0
        box.lock.unlock()
        Thread.sleep(forTimeInterval: 0.035)
        XCTAssertFalse(manager.isEchoGated(route: .speaker, nowMs: 20_090.0))

        // MicAudioCapture concurrent hot-swap + stop() serialization & linearizable state callbacks [C2B P1-5, R2 P2-2]
        final class StateHistoryBox: @unchecked Sendable {
            let lock = NSLock()
            var states: [MicAudioState] = []
        }
        let historyBox = StateHistoryBox()
        let mic = MicAudioCapture()
        mic.onStateChanged = { st in
            historyBox.lock.lock()
            historyBox.states.append(st)
            historyBox.lock.unlock()
        }
        DispatchQueue.concurrentPerform(iterations: 16) { idx in
            if idx % 2 == 0 {
                mic.simulateEngineConfigurationChangeForTesting(engineStopped: false)
            } else {
                mic.stop(flushRemainder: false)
            }
        }
        mic.stop(flushRemainder: false)
        XCTAssertEqual(mic.state, .off)
        XCTAssertTrue(mic.isVoiceProcessingDisabled)
        XCTAssertGreaterThanOrEqual(mic.hotSwapRecoveryCountForTesting, 8)
        historyBox.lock.lock()
        let finalRecordedStates = historyBox.states
        historyBox.lock.unlock()
        XCTAssertEqual(finalRecordedStates.last, .off)

        // AVAudioConverter creation failure MUST transition to `.unavailable`, never silent `.listening` [C2B R2 P1-2]!
        let failingConverterMic = MicAudioCapture(converterFactory: { _, _ in nil })
        let failedFormat = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        XCTAssertFalse(
            failingConverterMic.validateOrTransitionUnavailableOnConverterFailureForTesting(inputFormat: failedFormat)
        )
        XCTAssertEqual(failingConverterMic.state, .unavailable)

        // SpeechManager engineStopped: true flushes/resets playerNode even when playbackEngine.isRunning == false [C2B R2 P1-3]!
        let flushBefore = manager.playerNodeFlushCountForTesting
        manager.simulateEngineConfigurationChangeForTesting(engineStopped: true)
        XCTAssertGreaterThan(manager.playerNodeFlushCountForTesting, flushBefore)

        // Regression test for Apple AVFAudio `-[AVAudioPlayerNode stop]` nested-queue synchronous completion
        // re-entrancy caught on real M5 CoreAudio hardware: `audioStateQueue.sync -> avaeQueue.sync -> performOnAudioQueueSync`
        // MUST NEVER trigger `libdispatch` `dispatch_sync called on queue already owned by current thread`!
        let reentrantGen = manager.invokeNestedFrameworkQueueReentrancyForTesting()
        XCTAssertEqual(reentrantGen, manager.currentPlaybackGeneration)
        if CoreAudioLatencyEstimator.isAudioDeviceAlive(isInput: false) {
            for _ in 0..<4 {
                manager.enqueuePCM16Audio(frame, scheduleOnAudioHardware: true)
                manager.clearAudio()
            }
            XCTAssertFalse(manager.isSpeaking)
        }
    }

    func testReferenceAlignedAEC3NonMultiple10msFramingTelemetryGateAndLiveDeviceSwitchProtection() {
        XCTAssertFalse(CoreAudioLatencyEstimator.isValidDeviceProfileID("out:0-in:0"))
        XCTAssertFalse(CoreAudioLatencyEstimator.isValidDeviceProfileID("out:42-in:0"))
        XCTAssertTrue(CoreAudioLatencyEstimator.isValidDeviceProfileID("out:42-in:77"))

        let delaySamples = 1_008 // 42 ms @ 24 kHz
        var aec = ReferenceAlignedAEC3Processor(
            estimatedHardwareDelayMs: 40.0,
            initialClockDriftPpm: 150.0
        )

        let totalSamples = 28_800
        let farData = makeChirpPCM16(sampleCount: totalSamples, startFreq: 180.0, endFreq: 1_800.0, amplitude: 15_000.0)
        var farFloats = [Float](repeating: 0, count: totalSamples)
        farData.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: Int16.self)
            for i in 0..<totalSamples { farFloats[i] = Float(ptr[i]) / 32768.0 }
        }

        var echoMicSamples = [Int16](repeating: 0, count: totalSamples)
        for i in 0..<totalSamples {
            let driftedDelayedPos = Double(i - delaySamples) - (Double(i) * 150.0 * 1e-6)
            func sampleFar(_ pos: Double) -> Float {
                guard pos >= 0.0, pos < Double(totalSamples - 2) else { return 0.0 }
                let idx = Int(floor(pos))
                let frac = Float(pos - Double(idx))
                return farFloats[idx] * (1.0 - frac) + farFloats[idx + 1] * frac
            }
            let direct = 0.55 * sampleFar(driftedDelayedPos)
            let refl1 = 0.18 * sampleFar(driftedDelayedPos - 36.0)
            let refl2 = -0.09 * sampleFar(driftedDelayedPos - 95.0)
            let val = max(-0.99, min(0.99, Double(direct + refl1 + refl2)))
            echoMicSamples[i] = Int16((val * 32768.0).rounded())
        }
        let echoMicData = echoMicSamples.withUnsafeBufferPointer { Data(buffer: $0) }

        // Feed NON-240-MULTIPLE chunks (`250` samples = 10.416 ms for mic, `888` samples for far-end)
        // to prove cross-call sub-10ms remainder preservation with zero phase slip [C2B P2-8]!
        var farCursor = 0
        var micCursor = 0
        let farStepBytes = 888 * 2
        let micStepBytes = 250 * 2
        var tailInputChunk = Data()
        var tailCleanedChunk = Data()

        while micCursor + micStepBytes <= echoMicData.count {
            while farCursor < min(farData.count, micCursor + micStepBytes + 1_920) {
                let end = min(farData.count, farCursor + farStepBytes)
                aec.enqueueFarEndReference(pcm16: farData.subdata(in: farCursor..<end))
                farCursor = end
            }
            let micChunk = echoMicData.subdata(in: micCursor..<(micCursor + micStepBytes))
            let res = aec.processNearEndCapture(pcm16: micChunk)
            XCTAssertFalse(res.selfExcitationTripped)
            if micCursor >= totalSamples * 2 - micStepBytes * 24 {
                tailInputChunk.append(micChunk)
                tailCleanedChunk.append(res.cleanedPCM16)
            }
            micCursor += micStepBytes
        }

        let inputEchoDb = computeRmsDb(tailInputChunk)
        let cleanedResidualDb = computeRmsDb(tailCleanedChunk)
        let achievedSuppressionDb = inputEchoDb - cleanedResidualDb
        let telemetry = aec.telemetry()
        XCTAssertEqual(telemetry.aligned10msFramesProcessed, UInt64((micCursor / 2) / 240))
        XCTAssertGreaterThan(achievedSuppressionDb, 14.0, "Expected >=14 dB echo cancellation across non-240-multiple chunks, got \(achievedSuppressionDb) dB")
        XCTAssertEqual(telemetry.selfExcitationCount, 0)

        // Feed variable chunk sizes (`250` first chunk, then `240` chunks, plus a 2-second pause gap)
        // WITH explicit start-of-chunk `captureTimestampMs` to verify zero false clock-drift trips [C2B R2 P2-1]!
        var variableAec = ReferenceAlignedAEC3Processor(estimatedHardwareDelayMs: 40.0, initialClockDriftPpm: 0.0)
        variableAec.enqueueFarEndReference(pcm16: farData)
        var varByteOffset = 0
        var startOfChunkTsMs = 50_000.0
        var chunkIdx = 0
        while varByteOffset + 500 <= echoMicData.count && chunkIdx < 60 {
            let chunkSamples = (chunkIdx == 0) ? 250 : 240
            let byteLen = chunkSamples * 2
            let slice = echoMicData.subdata(in: varByteOffset..<(varByteOffset + byteLen))
            let r = variableAec.processNearEndCapture(pcm16: slice, captureTimestampMs: startOfChunkTsMs)
            XCTAssertFalse(r.selfExcitationTripped, "Variable chunk size falsely tripped drift at chunk \(chunkIdx)")
            varByteOffset += byteLen
            if chunkIdx == 30 {
                // Simulate 2,000 ms mic pause/resume discontinuity -> must re-anchor without false drift trip!
                startOfChunkTsMs += 2_000.0
            } else {
                startOfChunkTsMs += (Double(chunkSamples) / 24_000.0) * 1000.0
            }
            chunkIdx += 1
        }
        XCTAssertEqual(variableAec.telemetry().selfExcitationCount, 0)

        // Near-end human double-talk barge-in voice preservation
        let nearVoice = makeChirpPCM16(sampleCount: 960 * 4, startFreq: 310.0, endFreq: 690.0, amplitude: 18_000.0, phaseOffset: 1.7)
        let nearOut = aec.processNearEndCapture(pcm16: nearVoice)
        XCTAssertFalse(nearOut.selfExcitationTripped)
        XCTAssertGreaterThan(computeRmsDb(nearOut.cleanedPCM16), -16.0)

        // SpeechManager live-telemetry-only gate (`evaluateAndUnlockHardwareAEC3FromLiveTelemetry`) [C2B P1-2]
        final class ProfileBox: @unchecked Sendable {
            let lock = NSLock()
            var profile = "out:0-in:0"
        }
        let profileBox = ProfileBox()
        let manager = SpeechManager(
            tailMs: 450.0,
            outputRouteProvider: { .speaker },
            deviceProfileProvider: {
                profileBox.lock.lock()
                defer { profileBox.lock.unlock() }
                return profileBox.profile
            },
            estimatedHardwareDelayMs: 40.0
        )

        // Cannot unlock before real telemetry converges OR when device profile is `out:0-in:0`!
        XCTAssertFalse(manager.evaluateAndUnlockHardwareAEC3FromLiveTelemetry())
        profileBox.lock.lock()
        profileBox.profile = "out:55-in:66"
        profileBox.lock.unlock()
        XCTAssertFalse(manager.evaluateAndUnlockHardwareAEC3FromLiveTelemetry())

        // Stream real echoed frames through `manager.enqueuePCM16Audio` + `manager.processMicCapturePCM16`!
        // Note: construct zero-drift 42ms echo for `manager` (whose initial drift is 0 ppm).
        var cleanEchoSamples = [Int16](repeating: 0, count: totalSamples)
        for i in 0..<totalSamples {
            let dIdx = i - delaySamples
            let v: Float = (dIdx >= 0) ? (0.55 * farFloats[dIdx]) : 0.0
            cleanEchoSamples[i] = Int16((Double(v) * 32768.0).rounded())
        }
        let cleanEchoData = cleanEchoSamples.withUnsafeBufferPointer { Data(buffer: $0) }
        let chunkBytes = 960 * 2
        var cur = 0
        var simCapTs = 10_000.0
        while cur + chunkBytes <= cleanEchoData.count {
            manager.enqueuePCM16Audio(farData.subdata(in: cur..<(cur + chunkBytes)), scheduleOnAudioHardware: false)
            _ = manager.processMicCapturePCM16(
                cleanEchoData.subdata(in: cur..<(cur + chunkBytes)),
                captureTimestampMs: simCapTs
            )
            cur += chunkBytes
            simCapTs += 40.0
        }

        // Now live telemetry has >= 50 frames & >= 12 dB ERLE & 0 self-excitation -> unlocks `"out:55-in:66"`!
        XCTAssertTrue(manager.evaluateAndUnlockHardwareAEC3FromLiveTelemetry())
        XCTAssertTrue(manager.isAEC3FullDuplexActive)
        XCTAssertFalse(manager.isEchoGated(route: .speaker))

        // Switching to a new unverified speaker `"out:99-in:66"` IMMEDIATELY re-engages speaker echo gate
        // BEFORE any async CoreAudio listener fires [C2B P1-2]!
        profileBox.lock.lock()
        profileBox.profile = "out:99-in:66"
        profileBox.lock.unlock()
        XCTAssertFalse(manager.isAEC3FullDuplexActive)
        XCTAssertTrue(manager.isEchoGated(route: .speaker))

        // Switching back to verified `"out:55-in:66"`, then injecting sustained clock drift (>500 ppm) trips runtime fallback!
        profileBox.lock.lock()
        profileBox.profile = "out:55-in:66"
        profileBox.lock.unlock()
        XCTAssertTrue(manager.isAEC3FullDuplexActive)

        let ttsChunk = makeChirpPCM16(sampleCount: 960)
        var fakeTs = simCapTs + 45.0
        var didTrip = false
        for _ in 0..<20 {
            let outcome = manager.processMicCapturePCM16(ttsChunk, captureTimestampMs: fakeTs)
            if outcome.trippedFallback {
                didTrip = true
                break
            }
            fakeTs += 48.0 // 48ms actual per 40ms audio -> sustained +200,000 ppm drift!
        }
        XCTAssertTrue(didTrip)
        XCTAssertFalse(manager.isAEC3FullDuplexActive)
        XCTAssertTrue(manager.isEchoGated(route: .speaker))
        XCTAssertEqual(manager.aec3TelemetrySnapshot().gate.autoFallbackTripCount, 1)
    }

    func testMicHotSwapRecoversAcrossTransientHeadphoneSwitchAndStopCancelsRetries() {
        final class AttemptBox: @unchecked Sendable {
            let lock = NSLock()
            var outcomes: [Bool] = []
            var calls = 0
            var states: [MicAudioState] = []
            var sawStartingDuringSwap = false

            func next() -> Bool {
                lock.withLock {
                    calls += 1
                    guard !outcomes.isEmpty else { return false }
                    return outcomes.removeFirst()
                }
            }
        }

        // 1. Start succeeds on fresh-engine fallback when attempt 1 fails (stale AUHAL after headphone attach while idle)
        let startBox = AttemptBox()
        startBox.outcomes = [false, true]
        let startMic = MicAudioCapture(
            authorizationProvider: { true },
            tapStarterOverride: { startBox.next() },
            hotSwapRetryDelays: [0.02, 0.04],
            startRetryDelaySeconds: 0.0
        )
        XCTAssertTrue(startMic.start())
        XCTAssertEqual(startMic.state, .listening)
        XCTAssertEqual(startBox.lock.withLock { startBox.calls }, 2)
        startMic.stop()
        XCTAssertEqual(startMic.state, .off)

        // 2. Active mic survives transient Bluetooth SCO/HFP handshake failures without dropping to .unavailable
        let swapBox = AttemptBox()
        swapBox.outcomes = [
            true,  // initial start
            false, // immediate hot-swap attempt fails (AirPods negotiating)
            false, // retry 1 fails
            true,  // retry 2 succeeds!
        ]
        let recoveredExp = expectation(description: "mic recovered to .listening after transient hot-swap failures")
        let swapMic = MicAudioCapture(
            authorizationProvider: { true },
            tapStarterOverride: { swapBox.next() },
            hotSwapRetryDelays: [0.02, 0.04, 0.08],
            startRetryDelaySeconds: 0.0
        )
        swapMic.onStateChanged = { st in
            let shouldFulfill = swapBox.lock.withLock { () -> Bool in
                swapBox.states.append(st)
                if swapBox.calls >= 2 && st == .starting {
                    swapBox.sawStartingDuringSwap = true
                }
                return swapBox.calls >= 4 && st == .listening
            }
            if shouldFulfill {
                recoveredExp.fulfill()
            }
        }
        XCTAssertTrue(swapMic.start())
        swapMic.simulateEngineConfigurationChangeForTesting(engineStopped: true, allowAsyncRetry: true)
        wait(for: [recoveredExp], timeout: 2.0)
        XCTAssertEqual(swapMic.state, .listening)
        XCTAssertTrue(swapBox.lock.withLock { swapBox.sawStartingDuringSwap })
        let recordedSwapStates = swapBox.lock.withLock { swapBox.states }
        XCTAssertFalse(recordedSwapStates.contains(.unavailable), "Transient Bluetooth switch must not drop mic to .unavailable: \(recordedSwapStates)")
        swapMic.stop()

        // 3. Calling stop() while hot-swap retries are pending MUST cancel retries and NEVER resurrect mic
        let cancelBox = AttemptBox()
        cancelBox.outcomes = [true, false, true, true]
        let cancelMic = MicAudioCapture(
            authorizationProvider: { true },
            tapStarterOverride: { cancelBox.next() },
            hotSwapRetryDelays: [0.04, 0.08],
            startRetryDelaySeconds: 0.0
        )
        XCTAssertTrue(cancelMic.start())
        cancelMic.simulateEngineConfigurationChangeForTesting(engineStopped: true, allowAsyncRetry: true)
        XCTAssertEqual(cancelMic.state, .starting)
        cancelMic.stop()
        XCTAssertEqual(cancelMic.state, .off)
        Thread.sleep(forTimeInterval: 0.16)
        XCTAssertEqual(cancelMic.state, .off)

        // 4. Exhausting all hot-swap retries transitions cleanly to .unavailable
        let failBox = AttemptBox()
        failBox.outcomes = [true, false, false, false]
        let unavailableExp = expectation(description: "mic transitions to .unavailable when all hot-swap retries fail")
        let failMic = MicAudioCapture(
            authorizationProvider: { true },
            tapStarterOverride: { failBox.next() },
            hotSwapRetryDelays: [0.02, 0.03],
            startRetryDelaySeconds: 0.0
        )
        failMic.onStateChanged = { st in
            if st == .unavailable {
                unavailableExp.fulfill()
            }
        }
        XCTAssertTrue(failMic.start())
        failMic.simulateEngineConfigurationChangeForTesting(engineStopped: true, allowAsyncRetry: true)
        wait(for: [unavailableExp], timeout: 2.0)
        XCTAssertEqual(failMic.state, .unavailable)
    }
}
