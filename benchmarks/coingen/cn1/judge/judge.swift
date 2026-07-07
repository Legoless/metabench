import Foundation

struct FixtureFile: Decodable {
    let cases: [Fixture]

    enum CodingKeys: String, CodingKey { case cases }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        cases = try container.decodeIfPresent([Fixture].self, forKey: .cases) ?? []
    }
}

struct Fixture: Decodable {
    let algorithm: String?
    let name: String?
    let inputName: String?
    let expectedHash: String?
}

struct ResponseFile: Decodable {
    let results: [Response]

    enum CodingKeys: String, CodingKey { case results }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        results = try container.decodeIfPresent([Response].self, forKey: .results) ?? []
    }
}

struct Response: Decodable {
    let algorithm: String?
    let name: String?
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

func normalized(_ value: String?) -> String {
    guard let value else { return "<missing>" }
    return value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

func expectedHash(_ value: String?) -> String {
    guard let value, !value.isEmpty else { return "<missing expected>" }
    return normalized(value)
}

func label(_ fixture: Fixture) -> String {
    fixture.name ?? fixture.inputName ?? "<unnamed>"
}

func usage() -> Never {
    FileHandle.standardError.write(Data("usage: judge.swift <fixtures.json> <responses.json>\n".utf8))
    exit(2)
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

var responseByKey = [String: String]()
for response in responses.results {
    let key = "\(response.algorithm ?? "")\u{0}\(response.name ?? "")"
    responseByKey[key] = normalized(response.output_hex)
}

var failures = [Failure]()
var passed = 0
for fixture in fixtures.cases {
    let algorithm = fixture.algorithm ?? ""
    let name = label(fixture)
    let expected = expectedHash(fixture.expectedHash)
    let actual = responseByKey["\(algorithm)\u{0}\(name)"] ?? "<missing>"
    if actual == expected {
        passed += 1
    } else {
        failures.append(Failure(name: "\(algorithm) - \(name)", expected: expected, actual: actual))
    }
}

let total = fixtures.cases.count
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
