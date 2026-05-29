// swift-tools-version: 6.1
import PackageDescription
import Foundation

// Reference Swift package for mining/randomx perf comparison.
//
// Solution = thin wrapper around MiningKit's AlgorithmCoordinator (rx/0, light
// mode). MetabenchPerf is the same driver used in the agent's workspace, so the
// agent's implementation and this reference are measured by identical code.
//
// METABENCH_MININGKIT_PATH override lets CI / other hosts point at a different
// MiningKit checkout.
let miningKitPath = ProcessInfo.processInfo.environment["METABENCH_MININGKIT_PATH"]
    ?? "/Users/legoless/Projects/legoless/CoinGen/MiningKit"

let package = Package(
    name: "MetabenchRandomXReference",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "Solution", targets: ["Solution"]),
        .executable(name: "MetabenchHarness", targets: ["MetabenchHarness"]),
        .executable(name: "MetabenchPerf", targets: ["MetabenchPerf"]),
    ],
    dependencies: [
        .package(path: miningKitPath),
    ],
    targets: [
        .target(
            name: "Solution",
            dependencies: [
                .product(name: "MiningKit", package: "MiningKit"),
            ]
        ),
        // Lets the reference self-verify against the parity fixtures (it is the
        // fixture source, so it must reproduce them). Not used by the runner.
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
