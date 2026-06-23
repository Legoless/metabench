// swift-tools-version: 6.1
import PackageDescription

// metabench saystack/pluralize judge helper.
//
// The file under test, Code/Extensions/Core/Pluralize.swift, is copied into
// Sources/MetabenchHarness/Pluralize.swift at grade time and compiled into THIS
// target, so the driver can call the internal `Pluralize.apply(word:)` without it
// being `public`.
//
// Swift 5 language mode: relaxes strict-concurrency diagnostics so the driver +
// the actor-isolated Pluralize compile cleanly; it does not change runtime output.
// No external dependencies, so the grade-time build is fully offline.
let package = Package(
    name: "MetabenchPluralize",
    platforms: [
        .macOS(.v13),
    ],
    targets: [
        .executableTarget(
            name: "MetabenchHarness",
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ]
        ),
    ]
)
