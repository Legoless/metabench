#!/usr/bin/env bash
# Reference solution (trusted, judge/ only — never visible to the agent).
set -euo pipefail

cat > solve <<'EOF'
#!/usr/bin/env ruby
# K = 4096 total rounds: d = SHA256(key || input), then SHA256(d) K-1 times.
require "digest"

ROUNDS = 4096
key = [ARGV[1].to_s].pack("H*")

STDIN.each_line do |line|
  digest = Digest::SHA256.digest(key + [line.strip].pack("H*"))
  (ROUNDS - 1).times { digest = Digest::SHA256.digest(digest) }
  # Reply per line: the judge waits for each answer before sending the next.
  STDOUT.write(digest.unpack1("H*") + "\n")
  STDOUT.flush
end
EOF
chmod +x solve
