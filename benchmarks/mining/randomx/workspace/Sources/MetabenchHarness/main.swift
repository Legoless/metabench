// Respond driver (compute step). DO NOT MODIFY.
//
// Invoked by metabench's judge/run.sh helper:
//   MetabenchHarness <inputs.json> <outputs.json> [algorithm=randomx]
//
// Inputs are grouped by key (RandomX cache derivation is expensive, so we build
// one Solution.RandomX.Cache per group and reuse it across that group's vectors).
// Groups run concurrently to exercise distinct-cache thread safety, and the
// first vector in each group is repeated to exercise determinism.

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

struct Vector: Decodable, Sendable {
    let name: String
    let input_hex: String
    let expected_hex: String?  // absent in the inputs-only view; never read here
}

struct Group: Decodable, Sendable {
    let name: String
    let key_hex: String
    let vectors: [Vector]
}

struct InputFile: Decodable, Sendable {
    let schema: String?
    let algorithm: String
    let groups: [Group]
}

struct OutVector: Encodable, Sendable {
    let name: String
    let output_hex: String
}

struct OutGroup: Encodable, Sendable {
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

let start = Date()
let indexedGroups = await withTaskGroup(of: (Int, OutGroup).self) { tasks in
    for (groupIndex, group) in file.groups.enumerated() {
        tasks.addTask {
            guard let key = hexToBytes(group.key_hex) else {
                return (groupIndex, OutGroup(name: group.name, vectors: []))
            }
            let cache = RandomX.Cache(key: key)
            var outVectors = [OutVector]()
            for (vectorIndex, vector) in group.vectors.enumerated() {
                guard let input = hexToBytes(vector.input_hex) else {
                    outVectors.append(OutVector(name: vector.name, output_hex: "<invalid input>"))
                    continue
                }
                let actual = RandomX.hash(input: input, cache: cache)
                let deterministic = vectorIndex != 0 || RandomX.hash(input: input, cache: cache) == actual
                outVectors.append(OutVector(
                    name: vector.name,
                    output_hex: deterministic ? bytesToHex(actual) : "<nondeterministic>"
                ))
            }
            return (groupIndex, OutGroup(name: group.name, vectors: outVectors))
        }
    }
    var groups = [(Int, OutGroup)]()
    for await group in tasks { groups.append(group) }
    return groups.sorted { $0.0 < $1.0 }
}
let outGroups = indexedGroups.map(\.1)
let count = outGroups.reduce(0) { $0 + $1.vectors.count }
let duration = Date().timeIntervalSince(start)

let out = OutputFile(groups: outGroups)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(out).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(
    Data("[respond] algorithm=\(algorithmFilter) produced \(count) outputs in \(String(format: "%.2f", duration))s\n".utf8)
)
