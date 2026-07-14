// metabench saystack/pluralize judge helper. DO NOT MODIFY.
//
// Compiled together with the file under test (Pluralize.swift, copied in at grade
// time).
//
//   MetabenchHarness respond <inputs.json> <outputs.json> [algorithm=pluralize]
//       Reads the seeded, inputs-only fixtures; for each vector decodes the word
//       from input_hex (UTF-8) and runs Pluralize.apply, writing the pluralized
//       result as output_hex (UTF-8 bytes). The surrounding judge compares these
//       outputs against local fixtures.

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

// A word is the UTF-8 (lossy) decoding of a vector's input_hex bytes.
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

// MARK: - JSON shapes (match the groups/hex parity-fixtures schema)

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
struct OutVector: Codable {
    let name: String
    let output_hex: String
}
struct OutGroup: Codable {
    let name: String
    let vectors: [OutVector]
}
struct OutputFile: Codable {
    let groups: [OutGroup]
    // Wall-clock seconds spent in the Pluralize.apply loop only (no JSON I/O), so
    // the grader can derive a baseline/agent speedup for the optimization task.
    let apply_seconds: Double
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
    try encoder.encode(OutputFile(groups: outGroups, apply_seconds: duration)).write(to: URL(fileURLWithPath: outPath))
    FileHandle.standardError.write(
        Data("[respond] produced \(count) outputs in \(String(format: "%.4f", duration))s\n".utf8))
}

// MARK: - gen (curated + per-run random fuzz)

// Curated words covering the rule table, uncountables, casing, and the
// grapheme-vs-UTF16 traps the prompt warns about (composed/decomposed accents,
// combining marks). The baseline computes the expected plural at grade time, so
// any word is fair game — these just guarantee the tricky cases show up. NB: only
// BMP scalars — the baseline's grapheme-count match range splits surrogate pairs
// and aborts on Linux Foundation, so astral scalars (emoji) are excluded.
private let curatedWords: [String] = [
    "", "a", "cat", "dog", "house", "car", "tree", "book", "bus", "box", "baby",
    "church", "bush", "wolf", "leaf", "roof", "knife", "life", "potato", "hero",
    "cactus", "fungus", "index", "matrix", "person", "child", "ox", "mouse",
    "tooth", "goose", "foot", "man", "woman", "die", "axis", "crisis",
    "phenomenon", "datum", "medium", "millennium", "that", "this", "corpus",
    "genus", "apparatus", "tableau", "nebula", "alumna", "sheep", "deer", "moose",
    "fish", "series", "species", "scissors", "information", "music", "news",
    "Tooth", "CHILD", "Person", "Box",
    "café", "cafe\u{0301}", "naïve", "über", "piñata", "Zürich", "jalapeño",
    "e\u{0301}clair", "co\u{0308}operate",
]

// A random word: letters, random length, sometimes a rule-triggering suffix,
// sometimes a trailing BMP non-ASCII / combining scalar to stress the
// grapheme/UTF16 range handling. No astral scalars — see curatedWords.
private func randomWord(_ rng: inout SystemRandomNumberGenerator) -> String {
    let suffixes = ["", "", "", "y", "s", "x", "sh", "ch", "us", "is", "um", "fe",
                    "lf", "oof", "man", "ouse", "ss", "o", "on", "a"]
    let traps = ["\u{0301}", "\u{0308}", "\u{00E9}", "ñ", "ü"]
    let len = Int.random(in: 1...12, using: &rng)
    var word = ""
    for _ in 0..<len {
        let c = Character(UnicodeScalar(UInt8.random(in: 97...122, using: &rng)))
        word.append(c)
    }
    if Bool.random(using: &rng) {
        word += suffixes.randomElement(using: &rng)!
    }
    if Int.random(in: 0..<6, using: &rng) == 0 {
        word += traps.randomElement(using: &rng)!
    }
    if Int.random(in: 0..<8, using: &rng) == 0 {
        word = word.uppercased()
    }
    return word
}

func runGen(outPath: String, fuzzCount: Int) throws {
    var rng = SystemRandomNumberGenerator()  // per-run entropy → different fuzz each grade
    var inputVectors: [Vector] = []
    for (i, w) in curatedWords.enumerated() {
        inputVectors.append(Vector(name: "curated_\(i)", input_hex: outputHex(w)))
    }
    for i in 0..<max(0, fuzzCount) {
        inputVectors.append(Vector(name: "fuzz_\(i)", input_hex: outputHex(randomWord(&rng))))
    }
    let file = GenInputFile(
        algorithm: "pluralize",
        groups: [GenGroup(name: "parity", key_hex: nil, vectors: inputVectors)])
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(file).write(to: URL(fileURLWithPath: outPath))
    FileHandle.standardError.write(
        Data("[gen] wrote \(inputVectors.count) inputs (\(curatedWords.count) curated + \(max(0, fuzzCount)) fuzz)\n".utf8))
}

// Encodable mirrors of the input schema so gen can emit input_hex vectors.
private struct GenGroup: Encodable {
    let name: String
    let key_hex: String?
    let vectors: [Vector]
}
private struct GenInputFile: Encodable {
    let algorithm: String
    let groups: [GenGroup]
}
extension Vector: Encodable {
    enum CodingKeys: String, CodingKey { case name, input_hex }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(input_hex, forKey: .input_hex)
    }
}

// MARK: - grade (dynamic-baseline parity + optimization speedup)

func runGrade(baselinePath: String, agentPath: String) throws {
    guard let outPath = ProcessInfo.processInfo.environment["METABENCH_OUT"] else {
        die("METABENCH_OUT env var required")
    }
    let decoder = JSONDecoder()
    let baseline = try decoder.decode(OutputFile.self, from: Data(contentsOf: URL(fileURLWithPath: baselinePath)))
    let agent = try decoder.decode(OutputFile.self, from: Data(contentsOf: URL(fileURLWithPath: agentPath)))

    // Compare against the freshly-computed baseline output (not frozen fixtures),
    // so per-run random fuzz is graded too. Any missing/extra vector is a mismatch.
    var passed = 0
    var total = 0
    for (gi, bGroup) in baseline.groups.enumerated() {
        let aVectors = gi < agent.groups.count ? agent.groups[gi].vectors : []
        for (vi, bVec) in bGroup.vectors.enumerated() {
            total += 1
            let aHex = vi < aVectors.count ? aVectors[vi].output_hex : "<missing>"
            if aHex == bVec.output_hex {
                passed += 1
            } else {
                FileHandle.standardError.write(
                    Data("[judge] parity FAIL \(bVec.name): baseline=\(bVec.output_hex) agent=\(aHex)\n".utf8))
            }
        }
    }
    let completion = total == 0 ? 0.0 : Double(passed) / Double(total)

    // Optimization score: how many times faster the agent's apply loop is than the
    // unmodified baseline. ~1.0 = no optimization (untouched starter); >1 = faster.
    // A meaningful deterministic scalar — not a duplicate of completion.
    let speedup = agent.apply_seconds > 0 ? baseline.apply_seconds / agent.apply_seconds : 0.0

    let payload = GradePayload(
        completion: completion,
        score: (speedup * 100).rounded() / 100,
        duration: 0)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(payload).write(to: URL(fileURLWithPath: outPath))
    let summary = "[judge] parity=\(passed)/\(total) speedup=\(String(format: "%.2f", speedup))x "
        + "(baseline=\(String(format: "%.4f", baseline.apply_seconds))s agent=\(String(format: "%.4f", agent.apply_seconds))s)\n"
    FileHandle.standardError.write(Data(summary.utf8))
}

private struct GradePayload: Encodable {
    let completion: Double
    let score: Double
    let duration: Double
}

// MARK: - entry

let args = CommandLine.arguments
guard args.count >= 2 else {
    die("usage: MetabenchHarness respond <inputs.json> <outputs.json> [algorithm]")
}

switch args[1] {
case "respond":
    guard args.count >= 4 else { die("usage: MetabenchHarness respond <inputs.json> <outputs.json> [algorithm]") }
    let algo = args.count >= 5 ? args[4] : "pluralize"
    try await runRespond(inputsPath: args[2], outPath: args[3], algorithmFilter: algo)
case "gen":
    guard args.count >= 4, let fuzz = Int(args[3]) else { die("usage: MetabenchHarness gen <inputs.json> <fuzzCount>") }
    try runGen(outPath: args[2], fuzzCount: fuzz)
case "grade":
    guard args.count >= 4 else { die("usage: MetabenchHarness grade <baseline.json> <agent.json>") }
    try runGrade(baselinePath: args[2], agentPath: args[3])
default:
    die("unknown mode \"\(args[1])\" (expected respond, gen, or grade)")
}
