import AudioToolbox
import Foundation

/// Only explicit microphone gestures play sounds. Never cue on model output or reconnect.
final class VoiceCues {
    private let startID: SystemSoundID?
    private let endID: SystemSoundID?

    init(bundle: Bundle = .main) {
        func load(_ name: String) -> SystemSoundID? {
            guard let url = bundle.url(forResource: name, withExtension: "caf", subdirectory: "VoiceSounds")
            else { return nil }
            var id = SystemSoundID(0)
            return AudioServicesCreateSystemSoundID(url as CFURL, &id) == noErr ? id : nil
        }
        startID = load("start")
        endID = load("end")
    }

    deinit {
        for id in [startID, endID].compactMap({ $0 }) { AudioServicesDisposeSystemSoundID(id) }
    }

    func play(start: Bool) {
        if let sound = start ? startID : endID { AudioServicesPlaySystemSound(sound) }
    }
}
