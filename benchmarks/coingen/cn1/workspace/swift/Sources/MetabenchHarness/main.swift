// Respond driver (compute step). DO NOT MODIFY.
//
// Invoked by tests/respond.sh INSIDE the isolated container (no reference, no
// expected hashes present):
//   MetabenchHarness <inputs.json> <outputs.json> [algorithmId=cn/1]
//
// Reads the inputs-only fixtures (expectedHash stripped), runs each matching case
// through Solution.CryptoNightV1.hash, and writes the raw outputs to
// <outputs.json>. NO comparison happens here — a separate trusted judge step
// compares these outputs against the committed expected hashes, so the agent's
// Solution never sees the answer key.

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
    for byte in b { s.append(String(format: "%02x", byte)) }
    return s
}

struct Fixture: Decodable {
    let algorithm: String
    let name: String?
    let inputName: String?
    let inputHex: String?
    let expectedHash: String?  // absent in the inputs-only view; never read here
}

struct FixtureFile: Decodable {
    let version: Int
    let cases: [Fixture]
}

struct Result: Encodable {
    let algorithm: String
    let name: String
    let output_hex: String
}

struct OutputFile: Encodable {
    let results: [Result]
}

func resolveInput(_ fixture: Fixture) -> [UInt8]? {
    if let hex = fixture.inputHex {
        return hexToBytes(hex)
    }
    switch fixture.inputName {
    case "xmrig76":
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
    FileHandle.standardError.write(Data("usage: MetabenchHarness <inputs.json> <out.json> [algorithmId=cn/1]\n".utf8))
    exit(2)
}
let inputsPath = args[1]
let outPath = args[2]
let algorithmId = args.count >= 4 ? args[3] : "cn/1"

let raw = try Data(contentsOf: URL(fileURLWithPath: inputsPath))
let file = try JSONDecoder().decode(FixtureFile.self, from: raw)

var results = [Result]()
let start = Date()
for fixture in file.cases where fixture.algorithm == algorithmId {
    guard let input = resolveInput(fixture) else { continue }
    let actual = CryptoNightV1.hash(input)
    let label = fixture.name ?? fixture.inputName ?? "<unnamed>"
    results.append(Result(algorithm: fixture.algorithm, name: label, output_hex: bytesToHex(actual)))
}
let duration = Date().timeIntervalSince(start)

let out = OutputFile(results: results)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(out).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(Data("[respond] algorithm=\(algorithmId) produced \(results.count) outputs in \(String(format: "%.2f", duration))s\n".utf8))
