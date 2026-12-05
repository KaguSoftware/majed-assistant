// swift-tools-version:5.9
import PackageDescription

// The Info.plist is embedded in the binary so macOS can show the calendar
// permission prompt for it. Build with ./build.sh (it runs from this folder).
let package = Package(
    name: "eventkit-helper",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "eventkit-helper",
            path: "Sources/eventkit-helper",
            exclude: ["Info.plist"],
            linkerSettings: [
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/eventkit-helper/Info.plist",
                ])
            ]
        )
    ]
)
