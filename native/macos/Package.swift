// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LingerSkydiveMacOS",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "SkydiveKit",
            targets: ["SkydiveKit"]
        ),
        .executable(
            name: "LingerSkydiveOverlay",
            targets: ["SkydiveApp"]
        ),
        .executable(name: "SkydiveHelper", targets: ["SkydiveHelper"]),
        .executable(
            name: "FixtureApp",
            targets: ["FixtureApp"]
        ),
    ],
    targets: [
        .target(
            name: "SkydiveKit",
            dependencies: [],
            path: "Sources/SkydiveKit"
        ),
        .executableTarget(
            name: "SkydiveApp",
            dependencies: ["SkydiveKit"],
            path: "Sources/SkydiveApp"
        ),
        .executableTarget(name: "SkydiveHelper", dependencies: ["SkydiveKit"]),
        .executableTarget(
            name: "FixtureApp",
            dependencies: ["SkydiveKit"],
            path: "Sources/FixtureApp"
        ),
        .testTarget(
            name: "SkydiveKitTests",
            dependencies: ["SkydiveKit"],
            path: "Tests/SkydiveKitTests"
        ),
    ]
)
