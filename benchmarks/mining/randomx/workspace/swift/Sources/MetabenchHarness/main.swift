// Parity-test driver. DO NOT MODIFY.
//
// Invoked by metabench's tests/run-tests.sh:
//   MetabenchHarness <fixtures.json> <output.json> [algorithm=randomx]
//
// Fixtures are grouped by key (RandomX cache derivation is expensive, so we
// build one Solution.RandomX.Cache per group and reuse it across that group's
// vectors). Each vector is run through Solution.RandomX.hash and compared
// byte-for-byte against expected_hex. Writes a JSON summary to <output.json>.

import Foundation
import Solution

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

struct Vector: Decodable {
    let name: String
    let input_hex: String
    let expected_hex: String
}

struct Group: Decodable {
    let name: String
    let key_hex: String
    let vectors: [Vector]
}

struct FixtureFile: Decodable {
    let schema: String
    let algorithm: String
    let groups: [Group]
}

struct Failure: Encodable {
    let name: String
    let expected: String
    let actual: String
}

struct Output: Encodable {
    let passed: Int
    let failed: Int
    let total: Int
    let failures: [Failure]
    let duration_seconds: Double
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write(Data("usage: MetabenchHarness <fixtures.json> <out.json> [algorithm=randomx]\n".utf8))
    exit(2)
}
let fixturesPath = args[1]
let outPath = args[2]
let algorithmFilter = args.count >= 4 ? args[3] : "randomx"

let raw = try Data(contentsOf: URL(fileURLWithPath: fixturesPath))
let file = try JSONDecoder().decode(FixtureFile.self, from: raw)

guard file.algorithm == algorithmFilter else {
    FileHandle.standardError.write(Data("fixture algorithm \"\(file.algorithm)\" != expected \"\(algorithmFilter)\"\n".utf8))
    exit(2)
}

var passed = 0
var failed = 0
var total = 0
var failures = [Failure]()

let start = Date()
for group in file.groups {
    guard let key = hexToBytes(group.key_hex) else {
        FileHandle.standardError.write(Data("bad key_hex in group \(group.name)\n".utf8))
        exit(2)
    }
    // One cache per key — reused across the group's vectors.
    let cache = RandomX.Cache(key: key)
    for v in group.vectors {
        guard let input = hexToBytes(v.input_hex), let expected = hexToBytes(v.expected_hex) else {
            FileHandle.standardError.write(Data("bad hex in vector \(group.name)/\(v.name)\n".utf8))
            exit(2)
        }
        let actual = RandomX.hash(input: input, cache: cache)
        total += 1
        if actual == expected {
            passed += 1
        } else {
            failed += 1
            failures.append(Failure(
                name: "\(group.name) / \(v.name)",
                expected: v.expected_hex,
                actual: bytesToHex(actual)
            ))
        }
    }
}
let duration = Date().timeIntervalSince(start)

let out = Output(passed: passed, failed: failed, total: total, failures: failures, duration_seconds: duration)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(out).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(Data("[harness] algorithm=\(algorithmFilter) passed=\(passed)/\(total) (\(failed) failed)\n".utf8))
