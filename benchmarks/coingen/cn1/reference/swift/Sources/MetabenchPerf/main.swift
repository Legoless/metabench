// Performance driver. DO NOT MODIFY.
//
// Invoked by metabench's perf/run-perf.sh:
//   MetabenchPerf <out.json> [--duration N] [--warmup N]
//
// Times Solution.CryptoNightV1.hash against a fixed 76-byte cn/1 canonical
// input, reports H/s after a warmup. Single-threaded.

import Foundation
import Solution

@inline(__always)
private func hexToBytes(_ s: String) -> [UInt8] {
    var out = [UInt8]()
    let chars = Array(s)
    out.reserveCapacity(chars.count / 2)
    var i = 0
    while i + 1 < chars.count {
        let hi = chars[i].hexDigitValue ?? 0
        let lo = chars[i + 1].hexDigitValue ?? 0
        out.append(UInt8(hi * 16 + lo))
        i += 2
    }
    return out
}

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

// cn/1 canonical xmrig 76-byte input.
let input = hexToBytes(
    "0305a0dbd6bf05cf16e503f3a66f78007cbf34144332ecbfc22ed95c8700383b" +
    "309ace1923a0964b00000008ba939a62724c0d7581fce5761e9d8a0e6a1c3f92" +
    "4fdd8493d1115649c05eb601"
)

// Warmup.
let warmupEnd = Date(timeIntervalSinceNow: warmupSec)
while Date() < warmupEnd {
    _ = CryptoNightV1.hash(input)
}

// Measurement. Bucket hashes by 1-second intervals to report samples.
var samples: [Double] = []
var totalHashes = 0
let measureStart = Date()
let measureEnd = Date(timeIntervalSinceNow: durationSec)
var bucketStart = Date()
var bucketHashes = 0
while Date() < measureEnd {
    _ = CryptoNightV1.hash(input)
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
let data = try encoder.encode(result)
try data.write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(
    Data("[perf] H/s=\(String(format: "%.2f", hps)) total=\(totalHashes) elapsed=\(String(format: "%.2f", elapsed))s\n".utf8)
)
