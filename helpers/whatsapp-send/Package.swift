// swift-tools-version:5.9
import PackageDescription

// The WhatsApp send helper: the only program that holds the Accessibility
// permission for sending. The Info.plist is embedded in the binary so macOS
// names it in System Settings. Build with ./build.sh (it runs from this folder).
let package = Package(
    name: "whatsapp-send-helper",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "whatsapp-send-helper",
            path: "Sources/whatsapp-send-helper",
            exclude: ["Info.plist"],
            linkerSettings: [
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/whatsapp-send-helper/Info.plist",
                ])
            ]
        )
    ]
)
