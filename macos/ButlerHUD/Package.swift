// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "ButlerHUD",
  platforms: [.macOS(.v14)],
  products: [
    .executable(name: "ButlerHUD", targets: ["ButlerHUD"]),
  ],
  targets: [
    .executableTarget(
      name: "ButlerHUD",
      linkerSettings: [
        .linkedFramework("AppKit"),
        .linkedFramework("SwiftUI"),
        .linkedFramework("Speech"),
        .linkedFramework("AVFoundation"),
        .linkedFramework("CoreGraphics"),
        .linkedFramework("Security"),
      ]
    ),
  ]
)
