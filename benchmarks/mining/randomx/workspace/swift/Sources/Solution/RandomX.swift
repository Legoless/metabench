// RandomX — agent implementation target.
//
// This is a STUB. Replace `hash` with a real RandomX (light-mode) implementation
// per prompt.md. The harness builds one `Cache` per key and reuses it across
// many `hash` calls, so do expensive key-derived work (Argon2d cache + the
// SuperscalarHash programs) in `Cache.init`, not in `hash`.

import Foundation

public enum RandomX {
    /// Pre-computed, reusable state derived from a key. Construct once per key.
    public final class Cache {
        public let key: [UInt8]
        public init(key: [UInt8]) {
            self.key = key
        }
    }

    /// Compute the RandomX hash of `input` using `cache`. Returns 32 bytes.
    public static func hash(input: [UInt8], cache: Cache) -> [UInt8] {
        // TODO: implement RandomX. Stub returns zeros (fails all parity vectors).
        return [UInt8](repeating: 0, count: 32)
    }
}
