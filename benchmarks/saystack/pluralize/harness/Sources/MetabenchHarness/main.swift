// metabench saystack/pluralize driver. DO NOT MODIFY.
//
// Compiled together with the file under test (Pluralize.swift, copied in at grade
// time). Two modes:
//
//   MetabenchHarness respond <inputs.json> <outputs.json> [algorithm=pluralize]
//       Reads the seeded, inputs-only fixtures; for each vector decodes the word
//       from input_hex (UTF-8) and runs Pluralize.apply, writing the pluralized
//       result as output_hex (UTF-8 bytes). No comparison here — a separate
//       trusted judge step compares these against the reference's truth, so the
//       file under test never sees the answer key.
//
//   MetabenchHarness perf <out.json> [--duration S] [--warmup S]
//       Times Pluralize.apply over a fixed, public word batch and writes
//       words/second (as hashes_per_second) plus per-second samples.
//
// Both stages call the SAME Pluralize.apply, so the agent's rewrite and the
// reference baseline are exercised and timed by byte-identical driver code.

import Foundation

// MARK: - hex helpers

@inline(__always)
private func hexToBytes(_ s: String) -> [UInt8]? {
    let chars = Array(s)
    guard chars.count % 2 == 0 else { return nil }
    var out = [UInt8]()
    out.reserveCapacity(chars.count / 2)
    var i = 0
    while i < chars.count {
        guard let hi = chars[i].hexDigitValue, let lo = chars[i + 1].hexDigitValue else { return nil }
        out.append(UInt8(hi * 16 + lo))
        i += 2
    }
    return out
}

@inline(__always)
private func bytesToHex(_ b: [UInt8]) -> String {
    var s = ""
    s.reserveCapacity(b.count * 2)
    for byte in b { s.append(String(format: "%02x", byte)) }
    return s
}

// A word is the UTF-8 (lossy) decoding of a vector's input_hex bytes. Both the
// respond and oracle harnesses use this identical mapping, so the file under test
// and the reference baseline are fed byte-identical inputs.
@inline(__always)
private func wordFromHex(_ hex: String) -> String {
    let bytes = hexToBytes(hex) ?? []
    return String(decoding: bytes, as: UTF8.self)
}

@inline(__always)
private func outputHex(_ s: String) -> String {
    bytesToHex(Array(s.utf8))
}

private func die(_ msg: String) -> Never {
    FileHandle.standardError.write(Data((msg + "\n").utf8))
    exit(2)
}

// MARK: - JSON shapes (match the groups/hex parity-fixtures schema + judge.py)

struct Vector: Decodable {
    let name: String
    let input_hex: String
}
struct Group: Decodable {
    let name: String
    let key_hex: String?  // ignored (Pluralize has no key); present for schema parity
    let vectors: [Vector]
}
struct InputFile: Decodable {
    let algorithm: String
    let groups: [Group]
}
struct OutVector: Encodable {
    let name: String
    let output_hex: String
}
struct OutGroup: Encodable {
    let name: String
    let vectors: [OutVector]
}
struct OutputFile: Encodable {
    let groups: [OutGroup]
}

// MARK: - respond

func runRespond(inputsPath: String, outPath: String, algorithmFilter: String) async throws {
    let raw = try Data(contentsOf: URL(fileURLWithPath: inputsPath))
    let file = try JSONDecoder().decode(InputFile.self, from: raw)
    guard file.algorithm == algorithmFilter else {
        die("input algorithm \"\(file.algorithm)\" != expected \"\(algorithmFilter)\"")
    }

    var outGroups = [OutGroup]()
    var count = 0
    let start = Date()
    for group in file.groups {
        var outVectors = [OutVector]()
        outVectors.reserveCapacity(group.vectors.count)
        for v in group.vectors {
            let plural = await Pluralize.apply(word: wordFromHex(v.input_hex))
            outVectors.append(OutVector(name: v.name, output_hex: outputHex(plural)))
            count += 1
        }
        outGroups.append(OutGroup(name: group.name, vectors: outVectors))
    }
    let duration = Date().timeIntervalSince(start)

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(OutputFile(groups: outGroups)).write(to: URL(fileURLWithPath: outPath))
    FileHandle.standardError.write(
        Data("[respond] produced \(count) outputs in \(String(format: "%.2f", duration))s\n".utf8))
}

// MARK: - perf

// A fixed, PUBLIC batch of words spanning the rule set (regular, -s/-x/-ch/-y,
// irregulars, uncountables). This is timing input, not an answer key.
private let perfWords: [String] = [
    "cat", "dog", "house", "car", "tree", "book", "table", "window", "phone", "river",
    "bus", "kiss", "class", "glass", "box", "fox", "tax", "church", "watch", "dish",
    "wish", "buzz", "fizz", "city", "baby", "ruby", "lily", "party", "story", "lady",
    "day", "boy", "key", "toy", "tooth", "foot", "goose", "child", "person", "man",
    "woman", "mouse", "die", "ox", "index", "matrix", "cactus", "fungus", "corpus",
    "criterion", "phenomenon", "potato", "tomato", "hero", "echo", "leaf", "roof",
    "knife", "wife", "thief", "half", "wolf", "medium", "datum", "analysis", "thesis",
    "this", "that", "sheep", "deer", "fish", "series", "species", "news", "music",
]

func runPerf(outPath: String, duration: Double, warmup: Double) async throws {
    // Warmup — same work, untimed (lets the regex engine / caches settle).
    let warmEnd = Date().addingTimeInterval(warmup)
    while Date() < warmEnd {
        for w in perfWords { _ = await Pluralize.apply(word: w) }
    }

    // Measure: count words processed, sample throughput roughly once per second.
    let start = Date()
    var total = 0
    var samples = [Double]()
    var lastSampleTime = start
    var lastSampleTotal = 0
    while true {
        for w in perfWords { _ = await Pluralize.apply(word: w); total += 1 }
        let now = Date()
        let sinceSample = now.timeIntervalSince(lastSampleTime)
        if sinceSample >= 1.0 {
            samples.append(Double(total - lastSampleTotal) / sinceSample)
            lastSampleTotal = total
            lastSampleTime = now
        }
        if now.timeIntervalSince(start) >= duration { break }
    }
    let elapsed = Date().timeIntervalSince(start)
    let hps = elapsed > 0 ? Double(total) / elapsed : 0

    let result: [String: Any] = [
        "hashes_per_second": hps,
        "wall_clock_seconds": elapsed,
        "threads": 1,
        "duration_seconds": elapsed,
        "samples": samples,
    ]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted])
    try data.write(to: URL(fileURLWithPath: outPath))
    FileHandle.standardError.write(
        Data("[perf] \(total) words in \(String(format: "%.2f", elapsed))s = \(String(format: "%.0f", hps)) words/s\n".utf8))
}

// MARK: - entry

let args = CommandLine.arguments
guard args.count >= 2 else {
    die("usage: MetabenchHarness <respond|perf> ...")
}

switch args[1] {
case "respond":
    guard args.count >= 4 else { die("usage: MetabenchHarness respond <inputs.json> <outputs.json> [algorithm]") }
    let algo = args.count >= 5 ? args[4] : "pluralize"
    try await runRespond(inputsPath: args[2], outPath: args[3], algorithmFilter: algo)
case "perf":
    guard args.count >= 3 else { die("usage: MetabenchHarness perf <out.json> [--duration S] [--warmup S]") }
    var duration = 10.0
    var warmup = 2.0
    var i = 3
    while i < args.count {
        switch args[i] {
        case "--duration": if i + 1 < args.count { duration = Double(args[i + 1]) ?? duration; i += 1 }
        case "--warmup": if i + 1 < args.count { warmup = Double(args[i + 1]) ?? warmup; i += 1 }
        default: break
        }
        i += 1
    }
    try await runPerf(outPath: args[2], duration: duration, warmup: warmup)
default:
    die("unknown mode \"\(args[1])\" (expected respond|perf)")
}
