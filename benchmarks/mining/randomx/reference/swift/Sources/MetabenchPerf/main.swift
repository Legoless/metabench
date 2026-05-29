// Performance driver. DO NOT MODIFY.
//
// Invoked by metabench's perf/run-perf.sh:
//   MetabenchPerf <out.json> [--duration N] [--warmup N]
//
// Builds one Solution.RandomX.Cache for the canonical key (NOT timed — cache
// derivation is amortized in real mining), then times Solution.RandomX.hash
// against a fixed canonical input, reporting H/s after a warmup. Single-threaded.

import Foundation
import Solution

struct Output: Encodable {
    let hashes_per_second: Double
    let wall_clock_seconds: Double
    let threads: Int
    let duration_seconds: Double
    let warmup_seconds: Double
    let total_hashes: Int
    let samples: [Double]
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    FileHandle.standardError.write(Data("usage: MetabenchPerf <out.json> [--duration N] [--warmup N]\n".utf8))
    exit(2)
}
let outPath = args[1]
var durationSec: Double = 10.0
var warmupSec: Double = 2.0
var i = 2
while i < args.count {
    switch args[i] {
    case "--duration":
        if i + 1 < args.count, let v = Double(args[i + 1]) { durationSec = v }
        i += 2
    case "--warmup":
        if i + 1 < args.count, let v = Double(args[i + 1]) { warmupSec = v }
        i += 2
    default:
        i += 1
    }
}

// Canonical RandomX key + input (matches the published test vector).
let cache = RandomX.Cache(key: Array("test key 000".utf8))
let input = Array("This is a test".utf8)

// Warmup (also absorbs any first-call cache materialization cost).
let warmupEnd = Date(timeIntervalSinceNow: warmupSec)
repeat {
    _ = RandomX.hash(input: input, cache: cache)
} while Date() < warmupEnd

// Measurement. Bucket hashes by ~1-second intervals to report samples.
var samples: [Double] = []
var totalHashes = 0
let measureStart = Date()
let measureEnd = Date(timeIntervalSinceNow: durationSec)
var bucketStart = Date()
var bucketHashes = 0
while Date() < measureEnd {
    _ = RandomX.hash(input: input, cache: cache)
    totalHashes += 1
    bucketHashes += 1
    let bucketElapsed = Date().timeIntervalSince(bucketStart)
    if bucketElapsed >= 1.0 {
        samples.append(Double(bucketHashes) / bucketElapsed)
        bucketHashes = 0
        bucketStart = Date()
    }
}
let elapsed = Date().timeIntervalSince(measureStart)
let hps = elapsed > 0 ? Double(totalHashes) / elapsed : 0.0

let result = Output(
    hashes_per_second: hps,
    wall_clock_seconds: elapsed,
    threads: 1,
    duration_seconds: durationSec,
    warmup_seconds: warmupSec,
    total_hashes: totalHashes,
    samples: samples
)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(result).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(
    Data("[perf] H/s=\(String(format: "%.4f", hps)) total=\(totalHashes) elapsed=\(String(format: "%.2f", elapsed))s\n".utf8)
)
