#!/usr/bin/env bash
# Reference solution for examples/sha256-ruby — a correct, idiomatic Ruby
# implementation of the iterated-SHA-256 responder (see ../../../prompt.md). Used
# both as the perf baseline and as the `echo` adapter's known-good copy. Self-
# contained: emits the whole `solve`, so it still works after `echo` copies ONLY
# this build.sh into a fresh workspace.
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env ruby
require "digest"

K = 4096 # total SHA-256 rounds per input

if ARGV[0] != "hash" || ARGV.length < 2
  STDERR.puts "usage: solve hash <key_hex>"
  exit 2
end
key = [ARGV[1]].pack("H*")
STDOUT.sync = true
STDIN.each_line do |line|
  h = line.strip
  inp = h.empty? ? "".b : [h].pack("H*")
  d = Digest::SHA256.digest(key + inp)
  (K - 1).times { d = Digest::SHA256.digest(d) }
  STDOUT.puts d.unpack1("H*")
end
EOF
chmod +x solve
