// swift-tools-version: 6.1
import PackageDescription

// metabench saystack/pluralize harness.
//
// A single executable that drives BOTH the parity (respond) and perf stages. The
// file under test — Code/Extensions/Core/Pluralize.swift, either the agent's or
// the reference baseline — is copied into Sources/MetabenchHarness/Pluralize.swift
// at grade time (see tests/*.sh, perf/*.sh) and compiled into THIS target, so the
// driver can call the internal `Pluralize.apply(word:)` without it being `public`.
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
