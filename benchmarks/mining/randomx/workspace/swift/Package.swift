// swift-tools-version: 6.1
import PackageDescription

// metabench mining/randomx benchmark workspace.
//
// The agent's task is to implement Sources/Solution/RandomX.swift.
// Sources/MetabenchHarness is the frozen parity-test driver — do not modify.
// Sources/MetabenchPerf is the frozen perf driver — do not modify.
let package = Package(
    name: "MetabenchRandomX",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "Solution", targets: ["Solution"]),
        .executable(name: "MetabenchHarness", targets: ["MetabenchHarness"]),
        .executable(name: "MetabenchPerf", targets: ["MetabenchPerf"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-crypto.git", from: "3.0.0"),
    ],
    targets: [
        .target(
            name: "Solution",
            dependencies: [
                .product(name: "Crypto", package: "swift-crypto"),
            ]
        ),
        .executableTarget(
            name: "MetabenchHarness",
            dependencies: ["Solution"]
        ),
        .executableTarget(
            name: "MetabenchPerf",
            dependencies: ["Solution"]
        ),
    ]
)
