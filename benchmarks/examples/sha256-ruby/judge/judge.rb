#!/usr/bin/env ruby
require "json"

def load_json(path)
  JSON.parse(File.read(path, encoding: "UTF-8"))
end

def normalized(value)
  value.is_a?(String) ? value.strip.downcase : "<missing>"
end

def expected_hex(value)
  value.is_a?(String) && !value.empty? ? normalized(value) : "<missing expected>"
end

abort "usage: judge.rb <fixtures.json> <responses.json>" unless ARGV.length == 2
out_path = ENV.fetch("METABENCH_OUT")
start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
fixtures = load_json(ARGV[0])
responses = load_json(ARGV[1])

failures = []
passed = 0
total = 0
response_groups = responses["groups"] || []
(fixtures["groups"] || []).each_with_index do |fixture_group, group_index|
  response_vectors = response_groups.dig(group_index, "vectors") || []
  (fixture_group["vectors"] || []).each_with_index do |vector, vector_index|
    expected = expected_hex(vector["expected_hex"])
    actual = vector_index < response_vectors.length ? normalized(response_vectors[vector_index]["output_hex"]) : "<missing>"
    if actual == expected
      passed += 1
    else
      failures << {
        "name" => "#{fixture_group["name"] || group_index} / #{vector["name"] || vector_index}",
        "expected" => expected,
        "actual" => actual,
      }
    end
    total += 1
  end
end

failed = total - passed
completion = total.zero? ? 0.0 : (passed.to_f / total) * 100.0
payload = {
  "passed" => passed,
  "failed" => failed,
  "total" => total,
  "completion" => completion,
  "score" => completion.round,
  "score_label" => "correctness",
  "failures" => failures,
  "duration_seconds" => Process.clock_gettime(Process::CLOCK_MONOTONIC) - start,
}
File.write(out_path, JSON.pretty_generate(payload) + "\n", encoding: "UTF-8")
warn "[judge] passed=#{passed}/#{total} (#{failed} failed)"
