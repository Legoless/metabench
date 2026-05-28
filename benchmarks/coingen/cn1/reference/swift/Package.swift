// swift-tools-version: 6.1
import PackageDescription
import Foundation

// Reference Swift package for cn/1 perf comparison.
//
// Solution = thin wrapper around MiningKit's AlgorithmCoordinator.
// MetabenchPerf is the same driver used in the agent's workspace.
//
// MININGKIT_PATH override lets CI / other hosts point at a different checkout.
let miningKitPath = ProcessInfo.processInfo.environment["METABENCH_MININGKIT_PATH"]
    ?? "/Users/legoless/Projects/legoless/CoinGen/MiningKit"

let package = Package(
    name: "MetabenchCN1Reference",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "Solution", targets: ["Solution"]),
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
        .executableTarget(
            name: "MetabenchPerf",
            dependencies: ["Solution"]
        ),
    ]
)
