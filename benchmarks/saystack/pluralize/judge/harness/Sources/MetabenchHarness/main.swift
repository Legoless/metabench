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
default:
    die("unknown mode \"\(args[1])\" (expected respond)")
}
