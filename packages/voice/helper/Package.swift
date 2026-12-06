// swift-tools-version:5.9
import PackageDescription

// The push-to-talk menu bar helper. The Info.plist is embedded in the binary
// so macOS can show the microphone prompt for it. Build with ./build.sh.
let package = Package(
    name: "push-to-talk",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "push-to-talk",
            path: "Sources/push-to-talk",
            exclude: ["Info.plist"],
            linkerSettings: [
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/push-to-talk/Info.plist",
                ])
            ]
        )
    ]
)
