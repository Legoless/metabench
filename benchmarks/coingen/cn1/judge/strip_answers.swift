// Trusted helper: emit an answers-stripped view of the fixtures.
//
// The compute step links agent-authored code (Solution.*) into MetabenchHarness,
// so anything handed to that process is readable by the agent's own code — it
// could echo the expected digests instead of computing them. The harness only
// ever needs the inputs, so strip every "expected*" key before passing the file
// along and keep the full fixtures for the grader.
import Foundation

func stripExpected(_ value: Any) -> Any {
    if let dict = value as? [String: Any] {
        var out: [String: Any] = [:]
        for (key, nested) in dict where !key.lowercased().hasPrefix("expected") {
            out[key] = stripExpected(nested)
        }
        return out
    }
    if let array = value as? [Any] { return array.map(stripExpected) }
    return value
}

let args = CommandLine.arguments
guard args.count == 3 else {
    FileHandle.standardError.write("usage: strip_answers.swift <fixtures.json> <inputs.json>\n".data(using: .utf8)!)
    exit(2)
}
let raw = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let parsed = try JSONSerialization.jsonObject(with: raw, options: [])
let stripped = stripExpected(parsed)
let encoded = try JSONSerialization.data(withJSONObject: stripped, options: [.prettyPrinted, .sortedKeys])
try encoded.write(to: URL(fileURLWithPath: args[2]))

// Fail loudly rather than silently shipping answers if the strip did not work.
if let text = String(data: encoded, encoding: .utf8), text.lowercased().contains("\"expected") {
    FileHandle.standardError.write("strip_answers: an expected key survived the strip\n".data(using: .utf8)!)
    exit(3)
}
