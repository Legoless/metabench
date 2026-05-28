// Parity-test driver. DO NOT MODIFY.
//
// Invoked by metabench's tests/run-tests.sh:
//   MetabenchHarness <fixtures.json> <output.json> [algorithmId=cn/0]
//
// Reads fixtures, runs each cn/0 case through Solution.CryptoNightV0.hash,
// compares byte-for-byte against expectedHash, writes a JSON summary.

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
        let hi = chars[i].hexDigitValue
        let lo = chars[i + 1].hexDigitValue
        guard let hi, let lo else { return nil }
        out.append(UInt8(hi * 16 + lo))
        i += 2
    }
    return out
}

@inline(__always)
private func bytesToHex(_ b: [UInt8]) -> String {
    var s = ""
    s.reserveCapacity(b.count * 2)
    for byte in b {
        s.append(String(format: "%02x", byte))
    }
    return s
}

struct Fixture: Decodable {
    let algorithm: String
    let name: String?
    let inputName: String?
    let inputHex: String?
    let expectedHash: String
}

struct FixtureFile: Decodable {
    let version: Int
    let cases: [Fixture]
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

func resolveInput(_ fixture: Fixture) -> [UInt8]? {
    if let hex = fixture.inputHex {
        return hexToBytes(hex)
    }
    switch fixture.inputName {
    case "xmrig76":
        // Hardcoded named input (mirrors CoinGen's test harness).
        return hexToBytes(
            "0305a0dbd6bf05cf16e503f3a66f78007cbf34144332ecbfc22ed95c8700383b" +
            "309ace1923a0964b00000008ba939a62724c0d7581fce5761e9d8a0e6a1c3f92" +
            "4fdd8493d1115649c05eb601"
        )
    default:
        return nil
    }
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write(Data("usage: MetabenchHarness <fixtures.json> <out.json> [algorithmId=cn/0]\n".utf8))
    exit(2)
}
let fixturesPath = args[1]
let outPath = args[2]
let algorithmId = args.count >= 4 ? args[3] : "cn/0"

let raw = try Data(contentsOf: URL(fileURLWithPath: fixturesPath))
let file = try JSONDecoder().decode(FixtureFile.self, from: raw)

var passed = 0
var failed = 0
var total = 0
var failures = [Failure]()

let start = Date()
for fixture in file.cases where fixture.algorithm == algorithmId {
    guard let input = resolveInput(fixture) else { continue }
    guard let expected = hexToBytes(fixture.expectedHash) else { continue }
    let actual = CryptoNightV0.hash(input)
    total += 1
    if actual == expected {
        passed += 1
    } else {
        failed += 1
        let label = fixture.name ?? fixture.inputName ?? "<unnamed>"
        failures.append(Failure(
            name: "\(fixture.algorithm) - \(label)",
            expected: fixture.expectedHash,
            actual: bytesToHex(actual)
        ))
    }
}
let duration = Date().timeIntervalSince(start)

let out = Output(
    passed: passed,
    failed: failed,
    total: total,
    failures: failures,
    duration_seconds: duration
)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
let outData = try encoder.encode(out)
try outData.write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(Data("[harness] algorithm=\(algorithmId) passed=\(passed)/\(total) (\(failed) failed)\n".utf8))
