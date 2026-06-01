// Respond driver (compute step). DO NOT MODIFY.
//
// Invoked by metabench's tests/respond.sh INSIDE the isolated container (no
// reference, no expected outputs present):
//   MetabenchHarness <inputs.json> <outputs.json> [algorithm=randomx]
//
// Inputs are grouped by key (RandomX cache derivation is expensive, so we build
// one Solution.RandomX.Cache per group and reuse it across that group's vectors).
// Each vector is run through Solution.RandomX.hash and the raw digest is written
// to <outputs.json>. NO comparison happens here — a separate trusted judge step
// compares these outputs against the fixtures' expected values, so the agent's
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
    let expected_hex: String?  // absent in the inputs-only view; never read here
}

struct Group: Decodable {
    let name: String
    let key_hex: String
    let vectors: [Vector]
}

struct InputFile: Decodable {
    let schema: String?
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

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write(Data("usage: MetabenchHarness <inputs.json> <outputs.json> [algorithm=randomx]\n".utf8))
    exit(2)
}
let inputsPath = args[1]
let outPath = args[2]
let algorithmFilter = args.count >= 4 ? args[3] : "randomx"

let raw = try Data(contentsOf: URL(fileURLWithPath: inputsPath))
let file = try JSONDecoder().decode(InputFile.self, from: raw)

guard file.algorithm == algorithmFilter else {
    FileHandle.standardError.write(Data("input algorithm \"\(file.algorithm)\" != expected \"\(algorithmFilter)\"\n".utf8))
    exit(2)
}

var outGroups = [OutGroup]()
var count = 0
let start = Date()
for group in file.groups {
    guard let key = hexToBytes(group.key_hex) else {
        FileHandle.standardError.write(Data("bad key_hex in group \(group.name)\n".utf8))
        exit(2)
    }
    // One cache per key — reused across the group's vectors.
    let cache = RandomX.Cache(key: key)
    var outVectors = [OutVector]()
    for v in group.vectors {
        guard let input = hexToBytes(v.input_hex) else {
            FileHandle.standardError.write(Data("bad input_hex in vector \(group.name)/\(v.name)\n".utf8))
            exit(2)
        }
        let actual = RandomX.hash(input: input, cache: cache)
        outVectors.append(OutVector(name: v.name, output_hex: bytesToHex(actual)))
        count += 1
    }
    outGroups.append(OutGroup(name: group.name, vectors: outVectors))
}
let duration = Date().timeIntervalSince(start)

let out = OutputFile(groups: outGroups)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(out).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(
    Data("[respond] algorithm=\(algorithmFilter) produced \(count) outputs in \(String(format: "%.2f", duration))s\n".utf8)
)
