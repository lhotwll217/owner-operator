// swift-tools-version:5.9
import PackageDescription

// apps/widget — the always-there macOS menu bar glance. A THIN CLIENT over the daemon
// (OpenClaw's gateway pattern): it renders the state the daemon owns,
// never its own. No external deps — only system frameworks — so `swift build` needs no network.
let package = Package(
    name: "oo-widget",
    platforms: [.macOS("15.0")], // the chat's scroll rules read scroll phase and geometry, new in macOS 15
    targets: [
        .executableTarget(
            name: "oo-widget",
            path: "Sources/oo-widget",
            resources: [.process("Resources")] // bundled tool logos (see UI.swift AppBadge)
        ),
        .testTarget(name: "oo-widgetTests", dependencies: ["oo-widget"], path: "Tests/oo-widgetTests"),
    ]
)
