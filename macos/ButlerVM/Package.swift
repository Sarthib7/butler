// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ButlerVM",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "ButlerVM",
            path: "Sources/ButlerVM"
        )
    ]
)
