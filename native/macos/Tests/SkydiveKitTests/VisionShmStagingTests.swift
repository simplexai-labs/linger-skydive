import Darwin
import Foundation
import XCTest
@testable import SkydiveKit

final class VisionShmStagingTests: XCTestCase {
    private func readPosixShm(name: String, length: Int) -> Data? {
        typealias ShmOpenFn = @convention(c) (UnsafePointer<CChar>, Int32, mode_t) -> Int32
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "__shm_open") else {
            return nil
        }
        let shmOpen = unsafeBitCast(sym, to: ShmOpenFn.self)
        let fd = name.withCString { shmOpen($0, O_RDONLY, 0) }
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var st = stat()
        guard Darwin.fstat(fd, &st) == 0, st.st_size >= off_t(length) else { return nil }
        guard let ptr = Darwin.mmap(nil, length, PROT_READ, MAP_SHARED, fd, 0), ptr != MAP_FAILED else {
            return nil
        }
        defer { Darwin.munmap(ptr, length) }
        return Data(bytes: ptr, count: length)
    }

    func testStagingRingWritesValidNamesAndUnlinksOnRotation() throws {
        let ring = VisionShmStagingRing(maxSlots: 2)
        let jpeg1 = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9])
        let jpeg2 = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x01, 0x02, 0x03, 0x04, 0xFF, 0xD9])
        let jpeg3 = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x05, 0x06, 0x07, 0x08, 0xFF, 0xD9])

        let d1 = try XCTUnwrap(ring.stage(jpegData: jpeg1, width: 1280, height: 720))
        XCTAssertTrue(VisionShmStagingRing.isValidPosixShmName(d1.name))
        XCTAssertLessThanOrEqual(d1.name.utf8.count, 30)
        XCTAssertTrue(d1.name.hasPrefix("/sv_in_"))
        XCTAssertEqual(d1.len, jpeg1.count)
        XCTAssertEqual(d1.fmt, "jpeg")
        XCTAssertEqual(readPosixShm(name: d1.name, length: d1.len), jpeg1)

        let d2 = try XCTUnwrap(ring.stage(jpegData: jpeg2, width: 1280, height: 720))
        XCTAssertNotEqual(d1.name, d2.name)
        XCTAssertEqual(readPosixShm(name: d2.name, length: d2.len), jpeg2)
        XCTAssertEqual(ring.activeSegmentNames(), [d1.name, d2.name])

        // Pushing 3rd frame into 2-slot ring must unlink d1 cleanly while keeping d2 and d3 alive.
        let d3 = try XCTUnwrap(ring.stage(jpegData: jpeg3, width: 1280, height: 720))
        XCTAssertEqual(ring.activeSegmentNames(), [d2.name, d3.name])
        XCTAssertNil(readPosixShm(name: d1.name, length: d1.len))
        XCTAssertEqual(readPosixShm(name: d2.name, length: d2.len), jpeg2)
        XCTAssertEqual(readPosixShm(name: d3.name, length: d3.len), jpeg3)

        ring.unlinkAll()
        XCTAssertTrue(ring.activeSegmentNames().isEmpty)
        XCTAssertNil(readPosixShm(name: d2.name, length: d2.len))
        XCTAssertNil(readPosixShm(name: d3.name, length: d3.len))
    }

    func testStagingRejectsEmptyAndOversizedFrames() {
        let ring = VisionShmStagingRing(maxSlots: 2)
        XCTAssertNil(ring.stage(jpegData: Data(), width: 100, height: 100))
        let oversized = Data(repeating: 0xAA, count: VisionShmStagingRing.maxBytesPerFrame + 1)
        XCTAssertNil(ring.stage(jpegData: oversized, width: 100, height: 100))
    }

    func testScreenCaptureManagerOptInAndStopUnlinksSegments() throws {
        var manager: ScreenCaptureManager? = ScreenCaptureManager(
            privacyPolicy: PrivacyPolicy(),
            frameFence: DisplayFrameFence()
        )
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x11, 0x22, 0xFF, 0xD9])

        // Disabled by default unless SKYDIVE_VISION_SHM=1
        XCTAssertFalse(try XCTUnwrap(manager).enableVisionShmStaging)
        XCTAssertNil(manager?.stageVisionShmForTesting(jpegData: jpeg, width: 640, height: 360))

        manager?.enableVisionShmStaging = true
        let staged = try XCTUnwrap(manager?.stageVisionShmForTesting(jpegData: jpeg, width: 640, height: 360))
        XCTAssertEqual(readPosixShm(name: staged.name, length: staged.len), jpeg)

        // stop() unlinks staged segments immediately
        manager?.stop()
        XCTAssertTrue(manager?.activeVisionShmNamesForTesting().isEmpty ?? false)
        XCTAssertNil(readPosixShm(name: staged.name, length: staged.len))

        // Re-stage and verify deinit also unlinks remaining segments
        let staged2 = try XCTUnwrap(manager?.stageVisionShmForTesting(jpegData: jpeg, width: 640, height: 360))
        XCTAssertEqual(readPosixShm(name: staged2.name, length: staged2.len), jpeg)
        manager = nil
        XCTAssertNil(readPosixShm(name: staged2.name, length: staged2.len))
    }
}
