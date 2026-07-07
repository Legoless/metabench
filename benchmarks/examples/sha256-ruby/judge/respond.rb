#!/usr/bin/env ruby
require "json"
require "open3"
require "timeout"

GROUP_TIMEOUT_SECONDS = 300

inputs_path = ENV.fetch("METABENCH_INPUTS")
out_path = ENV.fetch("METABENCH_OUT")
solve = ARGV.fetch(0) { abort "usage: respond.rb <solve_executable>" }
data = JSON.parse(File.read(inputs_path, encoding: "UTF-8"))

out_groups = []
(data["groups"] || []).each do |group|
  vectors = group["vectors"] || []
  stdin = vectors.map { |vector| "#{vector["input_hex"].to_s.strip}\n" }.join
  outlines = []
  err = nil

  begin
    stdout, _stderr, status = Timeout.timeout(GROUP_TIMEOUT_SECONDS) do
      Open3.capture3(solve, "hash", group["key_hex"].to_s, stdin_data: stdin)
    end
    outlines = stdout.lines.map(&:strip).reject(&:empty?)
    err = "solve exited #{status.exitstatus}" unless status.success?
  rescue Timeout::Error
    err = "solve timed out"
  rescue StandardError => e
    err = "solve failed: #{e.message}"
  end

  warn "[respond] group '#{group["name"]}': #{err}" if err
  out_groups << {
    "name" => group["name"],
    "vectors" => vectors.each_with_index.map do |vector, index|
      { "name" => vector["name"], "output_hex" => index < outlines.length ? outlines[index].downcase : "" }
    end,
  }
end

File.write(out_path, JSON.pretty_generate({ "groups" => out_groups }) + "\n", encoding: "UTF-8")
warn "[respond] wrote #{out_groups.sum { |group| group["vectors"].length }} outputs"
