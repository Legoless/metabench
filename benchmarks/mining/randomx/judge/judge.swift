import Foundation

struct FixtureFile: Decodable {
    let groups: [FixtureGroup]

    enum CodingKeys: String, CodingKey {
        case groups
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        groups = try container.decodeIfPresent([FixtureGroup].self, forKey: .groups) ?? []
    }
}

struct FixtureGroup: Decodable {
    let name: String?
    let vectors: [FixtureVector]

    enum CodingKeys: String, CodingKey {
        case name
        case vectors
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(String.self, forKey: .name)
        vectors = try container.decodeIfPresent([FixtureVector].self, forKey: .vectors) ?? []
    }
}

struct FixtureVector: Decodable {
    let name: String?
    let expected_hex: String?
}

struct ResponseFile: Decodable {
    let groups: [ResponseGroup]

    enum CodingKeys: String, CodingKey {
        case groups
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        groups = try container.decodeIfPresent([ResponseGroup].self, forKey: .groups) ?? []
    }
}

struct ResponseGroup: Decodable {
    let vectors: [ResponseVector]

    enum CodingKeys: String, CodingKey {
        case vectors
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        vectors = try container.decodeIfPresent([ResponseVector].self, forKey: .vectors) ?? []
    }
}

struct ResponseVector: Decodable {
    let output_hex: String?
}

struct Failure: Encodable {
    let name: String
    let expected: String
    let actual: String
}

struct Payload: Encodable {
    let passed: Int
    let failed: Int
    let total: Int
    let completion: Double
    let score: Int
    let score_label: String
    let failures: [Failure]
    let duration_seconds: Double
}

func usage() -> Never {
    FileHandle.standardError.write(Data("usage: judge.swift <fixtures.json> <responses.json>\n".utf8))
    exit(2)
}

func normalized(_ value: String?) -> String {
    guard let value else { return "<missing>" }
    return value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

func expectedHex(_ value: String?) -> String {
    guard let value, !value.isEmpty else { return "<missing expected>" }
    return normalized(value)
}

let args = CommandLine.arguments
guard args.count == 3 else { usage() }
guard let outPath = ProcessInfo.processInfo.environment["METABENCH_OUT"] else {
    FileHandle.standardError.write(Data("METABENCH_OUT env var required\n".utf8))
    exit(2)
}

let start = Date()
let decoder = JSONDecoder()
let fixtures = try decoder.decode(FixtureFile.self, from: Data(contentsOf: URL(fileURLWithPath: args[1])))
let responses = try decoder.decode(ResponseFile.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))

var passed = 0
var failures = [Failure]()
var total = 0

for (groupIndex, fixtureGroup) in fixtures.groups.enumerated() {
    let responseVectors = groupIndex < responses.groups.count ? responses.groups[groupIndex].vectors : []
    for (vectorIndex, vector) in fixtureGroup.vectors.enumerated() {
        let expected = expectedHex(vector.expected_hex)
        let actual = vectorIndex < responseVectors.count ? normalized(responseVectors[vectorIndex].output_hex) : "<missing>"
        if actual == expected {
            passed += 1
        } else {
            let groupName = fixtureGroup.name ?? String(groupIndex)
            let vectorName = vector.name ?? String(vectorIndex)
            failures.append(Failure(name: "\(groupName) / \(vectorName)", expected: expected, actual: actual))
        }
        total += 1
    }
}

let failed = total - passed
let completion = total == 0 ? 0.0 : (Double(passed) / Double(total)) * 100.0
let payload = Payload(
    passed: passed,
    failed: failed,
    total: total,
    completion: completion,
    score: Int(completion.rounded()),
    score_label: "correctness",
    failures: failures,
    duration_seconds: Date().timeIntervalSince(start)
)

let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
try encoder.encode(payload).write(to: URL(fileURLWithPath: outPath))

FileHandle.standardError.write(Data("[judge] passed=\(passed)/\(total) (\(failed) failed)\n".utf8))
